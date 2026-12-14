監査基準: 3a9f6928b（v0.29.2 相当）。出典: 親チケットの docs/security/audit-2026-12.md §4、SEC-01。行番号は調査時点のもの。

### SEC-01 認証なしの Binding Request 1 個で、選択中の通信経路が第三者のアドレスへ切り替わる

- **攻撃者と条件**: N。被害側の host candidate の IP とポートだけを知っていればよい（ufrag もパスワードも要らない）。送信元の偽装も要らない。被害側が ICE の controlling 側（offer を出した側）であること。
- **影響**: 接続済みのセッションで、選択中のペアが攻撃者のソケットに切り替わる。以後の DTLS / SRTP は攻撃者を経由する。中身は暗号化されたままだが、攻撃者は通信量や時刻を観測でき、選んで捨てたり遅らせたりできる。STUN だけを中継してそれ以外を捨てると、consent が切れないので ICE は `connected` のまま、データだけが届かなくなる（40 秒間で 40 通中 0 通）。すべて捨てた場合は failover で元のペアへ戻る。
- **原因**:
  - `packages/ice/src/ice.ts:1495-1520`: SPED を使わないとき、受信した Binding Request の MESSAGE-INTEGRITY を検証しない（コメントに「別途扱う」とある）。USERNAME がどの世代にも一致しなくても `this.localPassword` を使うので、ufrag も要らない。
  - `ice.ts:3628-3675`（`ensureIncomingPair`）: 攻撃者が指定した PRIORITY で peer-reflexive candidate を作り、リモートのパスワードで署名した triggered check を送る。
  - 攻撃者がその check を相手へ転送し、応答を戻すと、ペアが成功する。優先度が最大なので `checkComplete`（`ice.ts:2818-2858`）で選択が入れ替わる。
- **再現**: 接続済みの offer 側のポートへ、第三者のソケットから `USERNAME="x"`、`PRIORITY=0xffffffff`、MESSAGE-INTEGRITY なしの Binding Request を 1 個送る。届いた STUN を answer 側へ、その応答を offer 側へ転送する。

  ```
  before: offerer selected remote 127.0.0.1:50802 (host)
  after 3s: offerer selected remote 127.0.0.1:60694 (prflx)   ← 攻撃者のソケット
  application data: answerer received 20/20 messages; attacker relayed 40 non-STUN (DTLS) datagrams
  （STUN 以外を捨てた場合）t=40s sent=40 delivered=0 ice=connected/connected conn=connected
  ```
- **修正の方向**: Binding Request に応答する前、peer-reflexive candidate を作る前、役割の衝突を処理する前、ペアを更新する前に、MESSAGE-INTEGRITY と USERNAME（`localUfrag:remoteUfrag`）を検証する（RFC 8445 §7.3）。`packages/ice/AGENTS.md` の Do 3 にすでにこの規則がある。古い実装との相互接続（USERNAME に `:` がない相手）の確認が要る。
- **未確認**: 被害側が controlled 側の場合。コードを読む限り、相手（controlling 側）の順位付けに依存する。


## 完了条件
- 原因を修正し、攻撃の回帰テストと正常な接続の確認を追加する。
- 関連パッケージの検証と相互接続・互換性を確認する。
- SEC-10 との修正の重複を確認する。

---

# 詳細化（2026-12-02）

- 調査基準: `ticket/3f34cb7f-...` @ `56c58c53d`（`3a9f6928b` / v0.29.2 とソースは同じ）。行番号は調査時点のもの。
- 監査の全文は親チケットのブランチ（`8c1e3c23b:docs/security/audit-2026-12.md`）にある。このブランチには `docs/security/` がまだない。
- 関連する監査項目: SEC-01（本件）、SEC-10（P1、同じ原因）、SEC-19（P2、同じ原因）。

## 1. 目的と背景

- ICE の接続確認（Binding Request）は、ICE の短期認証情報（ufrag / password）で MESSAGE-INTEGRITY を付けて送る決まりになっている（RFC 8445 §7.3、RFC 8489 §9.1.3）。受け取った側は、応答する前やペアの状態を変える前に、これを検証しなければならない。
- werift は SPED を使うときだけ検証していて、既定の設定（SPED なし）では検証していない。そのため、ICE のポートを知っているだけの第三者（N）が、認証なしの Binding Request 1 個で次のことをできる。
  - 選択中のペアを自分のソケットへ切り替える（SEC-01、P0）
  - DTLS の「認証済みペア」扱いを得て、平文の DTLS alert で確立中の接続を失敗させる（SEC-10、P1）
  - 役割（controlling / controlled）を切り替える、署名付きの応答で増幅させる、peer-reflexive candidate やペアを無制限に作らせる（SEC-19、P2）
- `packages/ice/AGENTS.md` の Do 3「役割の衝突、フィルター、SPED の注入、ペアの更新より前に Binding Request を認証する」に、既定の経路が違反している。このチケットで既定の経路をこの規則に合わせる。

## 2. 実装する変更

### 2.1 Binding Request の認証（本体）

`packages/ice/src/ice.ts` の `handleBindingRequest`（1477 行付近）で、SPED の有無にかかわらず次の順に処理する。

1. メソッドが Binding でなければ、署名しないで破棄する（または MESSAGE-INTEGRITY を付けない 400）。現状は `respondError`（4264 行）が**ローカルのパスワードで署名した** 400 を返している（SEC-19 の増幅）。
2. USERNAME がない、または `:` を含まないものは破棄する（現状は SPED のときだけ破棄）。
3. USERNAME の前半（`localUfrag`）が、現在の世代・provisional の世代・`userHistory` にある世代のどれとも一致しなければ破棄する。現状は一致しなくても `this.localPassword` で処理を続けている（1511 行の `?? this.localPassword`）。
4. その世代のパスワードで `parseMessage(data, password)` を呼び、MESSAGE-INTEGRITY / MESSAGE-INTEGRITY-SHA256 を検証する。失敗したら破棄する（1514-1520 行の SPED 用の処理を全経路に広げる）。
5. 検証済みの `verified` だけを、役割の衝突（`resolveRoleConflict`）、`filterStunResponse`、`isRetiredRemoteCheck`、`ensureIncomingPair` / `checkIncoming`、`earlyChecks` への保存に渡す。

- 検証に要るのはローカルのパスワードだけなので、answer を適用する前（`earlyChecks` に溜める段階）でも検証できる。
- 1495-1503 行のコメント（「既定では検証しない、別途扱う」）を削除し、新しい動作に合わせて書き直す。
- `decodeTxUsername`（`internal/checkMessages.ts:28`）は `split(":")` の結果をそのまま返すので、`:` がないと `localUsername` が `undefined` になる。呼び出し元（`ice.ts:1080`、`1951`、`3634`、`provisional.ts:631`、`743`）が、検証済みのメッセージだけを受け取る前提に変わることを確認する。
- 認証に失敗した要求へ応答するかどうか: RFC 8489 §9.1.3 は MESSAGE-INTEGRITY がないとき 400、検証に失敗したとき 401（どちらも署名なし）を返すとしている。一方、SPED の経路はすでに黙って破棄しており、応答すると第三者への反射に使える（SEC-19）。**黙って破棄する（SPED と揃える）ことを推奨**し、どちらを選んだかを `changelog.md` とコードのコメントに書く。

### 2.2 「認証済み」の数え方（SEC-10）

- `packages/ice/src/internal/datagram.ts:47-54`（`isAuthenticatedHandshakePair`）は `pair.requestsReceived > 0` を認証済みとして扱う。`requestsReceived` は `checkIncoming`（`ice.ts:3686` 付近）で増える。
- 2.1 の後は `checkIncoming` に検証済みの要求しか届かないので、この条件はそのまま正しくなる。監査の「MESSAGE-INTEGRITY を検証できた要求 / 応答だけを認証として数える」を満たすことを、`requestsReceived` を増やす箇所がすべて検証済みの経路にあるか確認して確かめる（必要なら、増やす箇所にその前提をコメントで書く）。

### 2.3 状態の蓄積（SEC-19 の残り、範囲の判断が要る）

- 2.1 で、パスワードを知らない第三者は peer-reflexive candidate、ペア、`earlyChecks` を増やせなくなる。正規の相手（P）による蓄積は残るので、`earlyChecks`（`ice.ts:321`）、peer-reflexive candidate、checklist の上限は**このチケットでは扱わず、SEC-19 の残りとして別チケットに分ける**ことを推奨する（変更が大きく、P 起点で優先度も下がるため）。完了時に SEC-19 のどこまでが解消したかを記録する。

### 2.4 ドキュメント

- `changelog.md`: 「認証なしの Binding Request を破棄する（RFC 8445 §7.3）」と、互換性への影響（MESSAGE-INTEGRITY のない相手、USERNAME に `:` のない相手とは接続できなくなる）を書く。
- `packages/ice/AGENTS.md` の Do 3 は既存の規則のままでよい。SPED の説明（`docs/sped-draft00.md` など）で「SPED のときだけ認証する」と読める箇所があれば直す。
- 公開 API は変わらない見込み。変わる場合は `npm run doc:check`。

## 3. 技術的な調査結果

### 3.1 攻撃の流れ（コード上）

| 段階 | 場所 | 現状 |
| --- | --- | --- |
| 受信 | `ice.ts:1407-1415`（`ensureProtocol` → `onRequestReceived`） | UDP / TCP / TURN の全プロトコルが `handleBindingRequest` に来る |
| 認証 | `ice.ts:1495-1520` | SPED のときだけ `parseMessage(data, password)` で検証。既定では `verified = msg`（未検証） |
| パスワード選択 | `ice.ts:1510-1511` | USERNAME の世代が見つからなくても `this.localPassword` |
| 役割の衝突 | `ice.ts:1614-1658`（`resolveRoleConflict`） | 未検証の ICE-CONTROLLING / ICE-CONTROLLED で `switchRole` する |
| prflx の作成 | `ice.ts:3628-3675`（`ensureIncomingPair`） | 攻撃者の PRIORITY で candidate とペアを作る |
| triggered check | `checkIncoming`（`ice.ts:3680` 付近） | リモートのパスワードで署名した check を攻撃者のアドレスへ送る |
| 応答の検証 | `stun/protocol.ts:125-128`、`stun/transaction.ts:171-177` | 応答の MESSAGE-INTEGRITY は検証している。攻撃者は本物の相手の応答を中継するだけなので通る |
| 選択の入れ替え | `checkComplete`（`ice.ts:2818-2858`） | 優先度最大のペアが成功し、選択が入れ替わる |

- 応答側の検証は既にあるので、穴は要求側だけ。要求を認証すれば、攻撃者は triggered check を引き出せず、連鎖全体が止まる。

### 3.2 既存の部品

- `parseMessage(data, integrityKey)`（`packages/ice-server/src/stun/message.ts:112`）は、鍵を渡すと MESSAGE-INTEGRITY か MESSAGE-INTEGRITY-SHA256 の存在と正しさを要求し、両方あるときは SHA-256 側で判定する（RFC 8489 §9.1.4）。そのまま使える。
- 応答の署名アルゴリズムは `responseIntegrityMode(verified)` で要求に合わせている。検証済みの `verified` を使えば変更は要らない。
- テスト用の `sendSignedCheck`（`packages/ice/tests/utils.ts:2884`）と `createConnectedPair` で、署名付き / 署名なしの check を送る回帰テストを作れる。SPED 側の `tests/sped/auth.test.ts` に、未認証の要求を破棄する既存テストの形がある。

### 3.3 互換性

- RFC 5245 / 8445、libwebrtc（Chrome）、Firefox、Pion、ICE-lite の実装は、すべて USERNAME を `remoteUfrag:localUfrag` の形で送り、MESSAGE-INTEGRITY を付ける。libwebrtc も同じ条件で要求を拒否している。
- `:` のない USERNAME は RFC 5245 より前の Google ICE（gtalk）由来で、ブラウザはもう使っていない。werift の過去の版も `encodeTxUsername` で `:` 付きを送っているので、werift 同士で問題になる見込みはない。
- 既存のテストに、署名しない Binding Request を送って成功を期待しているものがあるかもしれない（`classes.REQUEST` を使うテスト: `tests/ice/consent.test.ts`、`consent-wire.test.ts`、`restart-generation.test.ts`、`turn-failure-propagation.test.ts`、`turn-server-endpoint.test.ts`、`tests/stun/*` など）。落ちたテストは、テストが仕様違反のメッセージを送っていないか確認したうえで署名付きに直す（挙動を緩めて通さない）。

### 3.4 SEC-10 / SEC-19 との重複

| 項目 | 本チケットで解消するか |
| --- | --- |
| SEC-10（未検証の要求で `requestsReceived` が増え、DTLS が攻撃者のレコードを受け付ける） | 解消する。2.1 で未検証の要求は `checkIncoming` に届かない。DTLS 1.2 が epoch 0 の alert を受け入れる点（SEC-24）は別件として残る |
| SEC-19 役割の切り替え | 解消する（`resolveRoleConflict` は検証後だけ） |
| SEC-19 増幅（署名付き 400 / 応答） | 解消する（未認証の要求には応答しない） |
| SEC-19 状態の蓄積 | 第三者による分は解消する。相手（P）による上限なしの蓄積は残る（2.3） |

- SEC-10 / SEC-19 のチケットがある場合は、このチケットの修正で閉じる範囲と残る範囲をそれぞれに記録する。

## 4. 制約・注意点

- 修正は `packages/ice` の受信処理に閉じ、`packages/webrtc` の公開 API は変えない。設定で検証を無効にするオプションは追加しない（既定で安全にする。必要が出たら別途判断する）。
- SPED の経路の現在の挙動（`spedBoundary` のときの世代の扱い、`provisionalChecklist.allows` など）を変えない。既定の経路と SPED の経路の条件分岐（`isProvisional || !spedBoundary` など）は、認証を共通化した後に意味が変わらないか 1 つずつ確認する。
- ICE restart 中は複数の世代のパスワード（`userHistory`、provisional、retired）が並ぶ。古い世代宛ての consent（`isRetiredRemoteCheck`）は、その世代のパスワードで検証して応答を続けること（restart 中に元の経路の consent が切れないこと）。
- ICE-lite（`iceLite`）、ICE-TCP（受動 / 能動）、TURN 経由の要求も同じ関数を通る。どの経路でも検証されることをテストで確かめる。
- モジュールのスコープに状態を置かない、モンキーパッチしない（ルートの AGENTS.md）。テストは Arrange / Act / Assert、Act / Assert に日本語のコメント。
- この環境では一部の ICE テストが HEAD でも落ちる（マルチインターフェースのホスト）。修正前後の比較は `git worktree add --detach` で develop と並べて行う。

## 5. テスト

`packages/ice/tests/ice/` に追加する（例: `binding-request-auth.test.ts`。共有の準備は `tests/utils.ts` に置く）。

1. **SEC-01 の回帰**: 接続済みの controlling 側へ、第三者のソケットから `USERNAME="x"`、`PRIORITY=0xffffffff`、MESSAGE-INTEGRITY なしの要求を送り、STUN を相手へ中継する。選択中のペアが変わらず、prflx candidate が増えず、第三者のソケットに triggered check が届かないこと。
2. 正しい ufrag で、MESSAGE-INTEGRITY がない / 間違ったパスワードで署名した / USERNAME に `:` がない / 未知の ufrag の要求: いずれも応答がなく、ペア・candidate・`earlyChecks` が増えないこと。
3. **SEC-19 の役割**: 未検証の `ICE-CONTROLLING = 2^64-1` / `ICE-CONTROLLED` で役割が変わらないこと。署名付きなら従来どおり 487 または役割の切り替えになること（`message-integrity.test.ts` の既存テストが通り続ける）。
4. **SEC-10**: 未検証の要求の後でも、そのアドレスからの DTLS レコードが `authenticated=false` のままであること（`datagram.ts` の判定）。
5. **Binding 以外のメソッド**: 署名付きの応答を返さないこと。
6. 正常系: 署名付き（SHA-1 / SHA-256 / 両方）の check で接続が成立する。answer を適用する前の early check、ICE restart 中の旧世代の consent、ICE-TCP、TURN、ICE-lite で接続と consent が続くこと。
7. `packages/webrtc` 経由: 2 つの `RTCPeerConnection` を接続し、offer 側へ 1 と同じ攻撃をして、選択中のペアが変わらず、DataChannel のメッセージがすべて届くこと（`packages/webrtc/tests` に追加）。

## 6. 検証

- `cd packages/ice && npm run type && npm test`、続けて `npm run pbt:deep`（選択 / 指名に関わるため）。
- `npm run type` と `npm run test:small`（`packages/webrtc` が `isAuthenticatedHandshakePair` に依存するため）。
- 相互接続: `npm run e2e`（Chromium）、`cd e2e && npm run firefox:record`（Firefox、記録をコミット）、`npm run test:pion-ice-agent --workspace packages/webrtc`（Pion ICE agent、`WERIFT_PION_ICE_AGENT_AUTO_BUILD=1`）。SPED を触った場合は `npm run test:pion-sped`。
- 修正前の develop で回帰テスト 1 が失敗し、修正後に通ることを確かめる。

## 7. 完了条件

- [ ] 既定の設定（SPED なし）で、USERNAME（`localUfrag:remoteUfrag`、既知の世代）と MESSAGE-INTEGRITY を検証できない Binding Request を、応答・役割の衝突・フィルター・prflx 作成・ペア更新・`earlyChecks` 保存より前に破棄する。
- [ ] Binding 以外の要求に、署名付きの応答を返さない。
- [ ] 5 章のテストを追加し、SEC-01 の回帰テストが修正前に失敗し、修正後に通る。
- [ ] 既存の ICE / webrtc テスト、`pbt:deep`、Chromium / Firefox E2E、Pion ICE agent との接続が通る（この環境で HEAD でも落ちるテストは develop と比較して区別する）。
- [ ] SEC-10 は解消、SEC-19 は役割の切り替えと増幅が解消、相手による状態の蓄積が残ることを、このチケットと監査の一覧（または各チケット）に記録する。
- [ ] `changelog.md` に変更点と互換性への影響を書く。

---

# 実施結果（2026-12-07）

- 基準: `144191a34` に対する未コミットの変更として実装・検証した。
- 修正: `packages/ice/src/ice.ts` の `handleBindingRequest` で、SPED の有無にかかわらず、USERNAME（`localUfrag:remoteUfrag`。`localUfrag` は現在・provisional・restart で置き換えた世代のどれか）とその世代のパスワードによる MESSAGE-INTEGRITY / MESSAGE-INTEGRITY-SHA256 を検証してから、応答・役割の衝突・`filterStunResponse`・prflx 作成・ペア更新・`earlyChecks` 保存に進む。失敗した要求は黙って破棄する（SPED と同じ。400 / 401 は返さない）。Binding 以外のメソッドの要求も、署名付き 400 を返さずに破棄する。
- テスト: `packages/ice/tests/ice/binding-request-auth.test.ts`（SEC-01 の中継攻撃、MI なし / 誤パスワード / `:` なし / 未知の ufrag、未認証の役割衝突、Binding 以外のメソッド、SEC-10 の DTLS 認証判定、正常な署名付き要求）、`packages/webrtc/tests/transport/iceBindingAuth.test.ts`（2 つの `RTCPeerConnection` で攻撃しても選択中のペアが変わらず DataChannel 20 通が届く）。共有の準備は各 `tests/utils.ts`。修正前のソースでは SEC-01 / SEC-10 / SEC-19 の 8 件と webrtc の 1 件が失敗し（選択中のペアが攻撃者のポートへ移る）、修正後は通る。旧挙動（未認証の要求に応答する）を期待していた既存テスト 2 件を新しい挙動に直した。
- 検証: `npm run type`、`packages/ice` の `npm test`（2455 passed）と `npm run pbt:deep`、`packages/webrtc` の `npm test`（3561 passed）、Pion ICE agent（`test:pion-ice-agent`、2 passed）、Chromium E2E（`npm run e2e`、77 + DTLS 31 passed）、Firefox E2E（`firefox:record`、68 passed / 9 skipped / 0 failed、記録 `e2e/firefox-runs/20261207T235625Z-144191a34-dirty.json`）。
- SEC-10: 解消。未検証の要求は `checkIncoming` に届かず `requestsReceived` が増えないので、そのアドレスからの DTLS は認証済みにならない（DTLS 1.2 の epoch 0 alert の扱い SEC-24 は別件）。
- SEC-19: 役割の切り替えと増幅（署名付きの応答 / 400）は解消。第三者による prflx candidate・ペア・`earlyChecks` の蓄積も解消。正規の相手（P）による上限なしの蓄積は残る（別チケットで扱う）。
- 互換性: MESSAGE-INTEGRITY のない相手、USERNAME に `:` のない相手（RFC 5245 以前の Google ICE）は接続できなくなる。`changelog.md` の Unreleased に記載。
- レビュー対応: 上記 Firefox の実行は未コミット変更を含む参考結果であり、clean HEAD の証跡ではないため dirty な記録を除外し、以前の記録を復元した。clean HEAD の Firefox 実行記録は未取得。
