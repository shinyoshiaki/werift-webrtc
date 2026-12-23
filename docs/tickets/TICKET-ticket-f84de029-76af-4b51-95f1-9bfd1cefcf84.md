# [DTLS/SCTP] SDP 再交渉で fingerprint が変わった場合に新しい接続を確立する（#927）

## 1. 目的と背景

### 元報告
#927。別ピアへ引き継ぐ (handover) とき、新しい証明書の fingerprint を含む answer を受け取ると、ICE は成立するのに新しい DTLS/SCTP が確立しない。

### 仕様
- [RFC 8842 §3.1](https://www.rfc-editor.org/rfc/rfc8842.html#section-3.1)（ローカル: `docs/rfc/rfc8842.txt`）: offer/answer 交換が成功し、次のどれかに当たれば新しい DTLS association を確立しなければならない。
  - setup role が変わった
  - fingerprint を変更・追加・削除した
  - `tls-id` を変えた
- §5.4: answer が新 association を要求した場合、offerer は client 側なら自分から handshake を始め、server 側なら相手を待つ。
- §5.1 / §6: UDP のように順序のない transport では、新旧 association のパケットを 5-tuple で分けられる必要がある。そのため少なくとも一方が新しい ICE 候補集合を使う。answerer は、offerer が ICE restart しない限り新 association を始められない。
- §5.3: offer に `tls-id` が無ければ answer にも入れない。werift は `tls-id` を生成も解釈もしない（`packages/*/src` に該当なし）。JSEP/Chrome も出さない。このため判定材料は fingerprint 集合、setup role、ICE 世代になる。

### 現状（`a83a5d4e2` で動的に確認済み）
再現スクリプト: `/tmp/f84-repro/handover.ts`。WPT `handover-datachannel.html` と同じ手順で、3 つの werift PC を `compatibility: "standard"`（PC ごとに別証明書）で動かした。

| 手順 | 結果 |
| --- | --- |
| PC1 と接続して DataChannel を往復 | 成功 |
| offerPc の 2 回目の offer に PC2 が answer（fingerprint と ice-ufrag が両方変わる） | `offerPc.setRemoteDescription(answer2)` が **`InvalidModificationError: Changing the fingerprint of a connected DTLS association is unsupported`** で拒否される |
| その後 | offerPc は `have-local-offer` のまま。PC2 の candidate は `No media section matched the ICE usernameFragment` で拒否され、DataChannel は開かない |

既定の `certificateScope: "process"` で同じ手順を実行した場合（同一プロセスの werift PC は同じ fingerprint を共有する）:
- SRD(answer2) は成功し、ICE は remote restart（`resetRemoteGeneration`）で新ピアにつながる。
- DTLS は旧 association のまま `connected` と報告され、PC2 の DTLS は `connecting` のまま止まる。DataChannel は開かない。
- これは「同一 fingerprint の別ピア」で、`tls-id` が無いと区別できない（§4 の制約を参照）。

### 静的に確認した関連箇所
- `packages/webrtc/src/negotiation/descriptionValidation.ts:210-233`: remote description の m-line が `currentRemoteDescription` と違う fingerprint を持ち、transport が `connected` なら一律に `InvalidModificationError`。offer にも answer にも適用される。
- `descriptionValidation.ts:270-297`: pranswer の provisional association で fingerprint が変わった場合も拒否する。
- `descriptionValidation.ts:234-` / `:100-`: live association に対する remote/local answer の setup role 変更を拒否する（RFC 8842 §5.5 準拠の既存ルール）。
- `descriptionValidation.ts:184-191`: 既存 SCTP association の `sctp-port` 変更を拒否する。
- `packages/webrtc/src/transport/dtls.ts:440-458` `setRemoteParams()`: 認証済み transport に新しい fingerprint が来ると、**現 association の証明書で再検証**し、不一致なら `failAuthenticatedTransport()` で失敗させる。新 association は作らない。
- `dtls.ts:480-` `start()`: `connected` なら何もしない。`state !== "new"` では開始できない。
- `dtls.ts:1426-` `stop()`: close_notify を送ったあと **ICE も止める**。旧 association を閉じる用途には使えない（ICE を共有したまま切り替えられない）。
- `dtls.ts` の `TransportAttempts`（`dtls-attempt.ts`）、`rebindConnectedAttempt()`: ICE restart で association を保ったまま carrier 世代を切り替える仕組み。新 association では使わない。
- `packages/webrtc/src/transport/ice.ts:774-` `setRemoteParams(..., { keepLocalCredentials })`: answer の ufrag 変更は `resetRemoteGeneration()`（remote だけの restart）として扱う。handover-at-caller の ICE 部分は既に動く。
- `packages/webrtc/src/transport/sctp.ts:214` `resetAssociation(dtls)`: 旧 association を ABORT し、attached channel を閉じる。未告知 channel は残し、新 association に再バインドする。`sctpManager.ts` の rollback と application reject で使われている。
- `packages/webrtc/src/negotiationTransaction.ts`: prepare / commit（最終 answer だけ）/ rollback の枠組み。`transportByMid` は BUNDLE split で使う、proposal 用に準備した transport。
- `packages/webrtc/src/peerConnection.ts:2370` 付近: 「ICE restart は DTLS association を保つ」として、remote offer の ufrag 変更を既存 ICE transport の restart として stage する。
- WPT:
  - `third_party/wpt/webrtc/protocol/handover-datachannel.html` は runner が自動発見して実行するが、`packages/webrtc/wpt/baseline.json` に入っていない（現在 FAIL）。
  - `handover.html` の 2 subtest は PASS で baseline 入り。この 2 つは ICE candidate を交換しないため DTLS が connected にならず、拒否条件に当たらない。

### 既存テストが固定している契約（維持するもの）
- `tests/integrate/peerConnection.test.ts:220-` / `:1720-`: ICE 資格情報を変えずに fingerprint だけ改ざんした re-offer は `InvalidModificationError`。transport 単体の事後再検証で不一致なら `failed`。
- `tests/pbt/scenario/negotiationScenarioProperty.test.ts:181,192`: `edit=fingerprint`（ufrag は同じ）は `reject=InvalidModificationError`。
- `tests/transport/dtls.test.ts:151,287`: 不一致 fingerprint では handshake が失敗する。

## 2. 実装すべき機能・変更内容

1. **新 association の判定（BUNDLE の transport 単位）**
   - remote description を適用するときに、各 transport（BUNDLE group の tag m-line、または非 BUNDLE の m-line）ごとに `reuse` / `newAssociation` / `reject` を決める。
   - 比較の基準はその transport が今使っている remote DTLS パラメータ（`RTCDtlsTransport` の `remoteParameters`）。m-line index ごとの `currentRemoteDescription` 比較ではない。
   - fingerprint 集合は正規化して比較する: algorithm は小文字、value は大文字、重複は除く、集合として比べる。
   - 推奨する判定:

     | fingerprint 集合 | remote ICE 資格情報 (ufrag/pwd) | 判定 |
     | --- | --- | --- |
     | 同じ | 同じ／変わった | `reuse`（従来の ICE restart。association を保つ） |
     | 変わった | 変わった（remote 世代が新しい = 5-tuple を区別できる） | `newAssociation` |
     | 変わった | 同じ | `reject`（従来どおり `InvalidModificationError`。§5.1/§6 の多重分離条件を満たさず、改ざんとも区別できない） |

   - `newAssociation` のときだけ、同じ answer での setup role 変更（§3.1）と `sctp-port` 変更を許す。live association での role 単独変更の拒否は維持する。
2. **staging と commit**
   - remote answer（caller 側から handover）: 最終 answer の commit で切り替える。
   - remote offer（callee 側から handover、新ピアが offer）: SRD(offer) では判定と stage だけを行い、SLD(answer) の commit で切り替える。それまでの rollback や置き換え offer では何も変えない。
   - pranswer で新 association にすることは今回の範囲外とし、既存の provisional 拒否（`descriptionValidation.ts:270-`）を維持する。
3. **createAnswer / local answer**
   - 新 association を要求する offer への answer は、新規 association の role 規則で setup を決める（actpass への既定 `active`）。
   - local answer の role 維持チェック（`descriptionValidation.ts:100-` 付近）は、新 association と判定した transport では適用しない。
4. **DTLS の切替（`RTCDtlsTransport` を作り直さず、内部で付け替える）**
   - `@internal` のメソッドを追加する（例: `beginNewAssociation(remoteParameters)`）。処理内容:
     - 現在の attempt を無効化する。
     - 旧 DTLS socket を ICE を止めずに破棄する（close_notify は旧経路に best-effort で送るか送らないかを決め、ICE の停止は待たない）。
     - SRTP 鍵を revoke し、peer 認証を revoke し、pre-auth バッファを破棄する。
     - 新しい remote params と role を設定し、state を `connecting` にする（statechange を発火）。
     - `start()` が connected 以外の非終端状態から新しい handshake を始められるようにする。
   - 新 handshake の証明書検証は、新しい SDP の fingerprint に対して従来と同じ経路で行う（DTLS 1.2/1.3、SPED、`helloRetryRequest`、WARP の early data gate を含む）。
   - 新 association の認証に失敗した場合は、`failed` と `RTCError`（`fingerprint-failure` / `dtls-failure`）にし、旧 association へは戻らない。
   - `setRemoteParams()` の事後再検証（同じ association での不一致を `failed` にする防御）は残す。新 association の経路では `setRemoteParams()` を経由しないか、切替後に呼ぶ。
   - `getRemoteCertificates()` と getStats の certificate は新しい証明書を返す。
5. **SCTP**
   - 新 association の commit 時に `SctpTransportManager` から `resetAssociation(dtls)` を呼ぶ。旧ピアの attached channel は `closed`（close イベント）になる。未告知の channel は新 role の parity で ID を取り直す。
   - 新しい `sctp-port` と `max-message-size` を適用し、DTLS が connected になったら `connectSctp()` を呼ぶ。
   - ABORT は旧 DTLS を破棄する前に送るか、送らずに破棄するかを決める。新 DTLS には流さない。
6. **RTP/SRTP**
   - 新しい鍵で SRTP/SRTCP コンテキストを作り直す。旧鍵で暗号化したパケットや旧 context の受信を新 association に混ぜない。
   - transceiver、track、sender、receiver はそのまま維持する。新ピアの SSRC と PT は通常の再交渉経路で反映する。
7. **接続状態の集約**
   - `connectionState` は `connected` → `connecting` → `connected`（または `failed`）と遷移する。
   - `transportActivation.connect()` が新 association の transport を「開始が必要」と認識するようにする。現在は ICE が checks 済みで DTLS が connected なら何もしない。
8. **ドキュメント・WPT**
   - 新 association の判定、ICE 変更が必須であること、既定の `certificateScope: "process"` での制約を以下に記載する:
     - `changelog.md`
     - `docs/browser-api-compatibility.md`（必要なら新しい節を立てる）
     - `NegotiationTransaction` の TSDoc（mutation timing 表）
   - `wpt/baseline.json` に `webrtc/protocol/handover-datachannel.html` の `Handover with datachannel reinitiated from new callee completes` を PASS として追加する（10 回のフル実行で安定を確認してから）。

## 3. 技術的アプローチ（調査結果の要約）

- **`RTCDtlsTransport` を作り直さない理由**
  - `stop()` は ICE を巻き込んで止める。
  - `createTransport()` で新しい ICE transport を作ると、送信済み offer の local ufrag や candidate と合わなくなる。
  - Chrome（libwebrtc `DtlsTransport::SetRemoteParameters`）も fingerprint が変わると内部の DTLS を作り直し、同じ transport オブジェクトの state を戻すと記憶しているが、実装時に確認が必要。
  - 以上から、同じ `RTCDtlsTransport` / `RTCIceTransport` の中で association だけ差し替える（attempt を新しく発行する）方式を推奨する。BUNDLE split で使う `transportByMid` による transport 置き換えは使わない。
- **判定を置く場所**
  - remote 側は `descriptionValidation.ts` の fingerprint チェックを、transport 単位の判定ヘルパに置き換える（例: `src/negotiation/dtlsAssociationPlan.ts`）。
  - 適用は `remoteMediaApplication.ts` の `transportUpdates` と `transportActivation.activatePendingRemote()` の commit 経路で行う。
  - 判定結果は `NegotiationTransaction` の resources に保持する。そうすれば rollback / replace で自動的に破棄され、checkpoint でコピーされる。
- **ICE 側**
  - answer の ufrag 変更は既存の `resetRemoteGeneration()` が扱う。
  - offer の ufrag 変更は `createAnswerNow()` の `stageIceRestart` が扱う。
  - 新 association の DTLS handshake は新しい ICE 世代の pair でだけ始める（既存の `checksGeneration` / attempt の世代チェックを使う）。
- **同一 fingerprint の ICE restart**
  - 判定が `reuse` になるので、従来の `rebindConnectedAttempt()` の経路を変えない。

## 4. 制約・注意点

- **区別できないケース**
  - `tls-id` が無い状況で同じ fingerprint の別ピアに handover すると、通常の ICE restart と区別できない（既定の `certificateScope: "process"` の werift 同士で起きる）。
  - 今回は旧 association を維持するだけ（現状と同じ）とし、新しい認証情報を旧 association に当てはめない。
  - 制約としてドキュメントに書く。テストは `certificateScope: "peerConnection"` か `compatibility: "standard"` で行う。
  - `tls-id` への対応（生成と解釈）は別チケットにする。
- **既存の拒否契約**
  - ICE 資格情報を変えずに fingerprint だけ変える改ざんは、引き続き `InvalidModificationError`（既存の integrate テストと pbt `edit=fingerprint` を維持する）。
  - pranswer での変更も拒否のまま。
- **rollback / 失敗時の安全性**
  - 未確定の offer/answer（SRD(offer) から SLD(answer) の前、rollback、validation 失敗）で、旧 association、SCTP、SRTP を一切変えない。
  - 「保留中の description は現行セッションのキーを変えない」（`packages/webrtc/AGENTS.md` Do 6）に従う。
- **commit 後の非同期処理**
  - 切替は commit の中で同期的に完了させる。handshake などの非同期処理は commit の後に始める（`NegotiationTransaction` TSDoc の「Nothing fallible runs after the switch」）。
- **競合**
  - 次の処理が新 association の切替中に割り込んでも、古い attempt の完了で `connected` や認証済みに戻らないようにする: ICE restart、`close()`、次の再交渉、旧 handshake の遅延完了、旧ピアからの遅延 DTLS/SRTP パケット。
  - 過去のレビュー傾向（lifecycle 系の変更ではケースごとに差し戻される）を踏まえ、マトリクステストを最初から用意する: 切替方向（caller/callee）× DTLS role（client/server）× bundlePolicy × 割り込み（restart/close/rollback）。
- **monkey-patch とモジュール状態の禁止**
  - 新しい状態は transport / manager のフィールド（`@internal`）に置く（ルート `AGENTS.md` の Don't）。
- **公開 API**
  - 公開 API は増やさない想定（`@internal` のみ）。型の公開範囲が変わる場合は `npm run test:types --workspace import-test` と `npm run doc:check` を実行する。
- **テスト規約**
  - 説明は werift 自身が生成した description と candidate だけを使う。他実装の SDP を捏造しない。
  - Arrange / Act / Assert の日本語コメントを付け、共有 Arrange は 1 ファイルにまとめる。

## 5. 完了条件

### 機能
- [ ] WPT と同じ手順で、caller 側から別ピアへ切り替えたあと、新ピアの DataChannel が `ondatachannel` → `open` に進み、データが往復する。
- [ ] callee 側から切り替えた場合（新ピアが fingerprint と ufrag を変えた offer を出し、既存 PC が answer する）も同様に往復する。
- [ ] 切替後、旧ピアの DataChannel は `closed` になり、旧ピアのデータは新側に届かない。
- [ ] audio/video の transceiver がある場合も、切替後に新しい SRTP 鍵で RTP が新ピアに届く。
- [ ] `RTCDtlsTransport` は同じオブジェクトのまま `connecting` → `connected` に遷移し、`getRemoteCertificates()` は新しい証明書を返す。

### 維持すべき挙動
- [ ] 同一 fingerprint の ICE restart では DTLS association が維持される: 再 handshake なし、channel は open のまま、`connectionState` は `connecting` に落ちない。
- [ ] 次の構成でも判定が transport 単位で正しく動く:
  - BUNDLE（`max-bundle` / `balanced`）。非 tag m-line は判定しない。
  - `bundlePolicy: "disable"`（複数 transport を個別に判定する）。
- [ ] SRD(新ピアの offer) のあと rollback すると、旧 association、SCTP、SRTP は無傷で通信が続く。
- [ ] 切替先で認証に失敗した場合（SDP の fingerprint が新ピアの証明書と合わない、ufrag も変わる）は、DTLS が `failed`、`RTCError` が `fingerprint-failure`、`connectionState` が `failed` になり、旧 association へ戻らない。
- [ ] ICE を変えない fingerprint 変更と pranswer での変更は、従来どおり `InvalidModificationError` で拒否され、状態は変わらない。

### テスト・検証
- [ ] 回帰テストを追加する:
  - 3 PC の handover マトリクス（`tests/negotiation/cases/`、または `tests/issue/927.test.ts`）
  - 必要に応じて pbt scenario の固定シーン（rollback、拒否時に状態が変わらないこと）
- [ ] `cd packages/webrtc && npm test` と `npm run type` が通る。
- [ ] `npm run pbt:deep -- --baseline <develop worktree>` の summary が `0 confirmed`。
- [ ] `npm run wpt` で `webrtc/protocol/handover-datachannel.html` が PASS し、既存 baseline（`handover.html`、`dtls-fingerprint-validation.html`、`dtls-close.html`、`RTCDtlsTransport-state.html` など）が退行しない。10 回のフル実行のあと `wpt/baseline.json` に追加する。
- [ ] ドキュメントを更新する: `changelog.md`、`docs/browser-api-compatibility.md`、`NegotiationTransaction` の TSDoc。同一 fingerprint の別ピアを区別できないという制約も記載する。
- [ ] （推奨）Chrome から werift への handover を E2E で確認する（`npm run e2e` の関連ケース、または手動）。

## 6. 受け入れテスト

`packages/webrtc/tests/handover/acceptance.test.ts`（`cd packages/webrtc && npx vitest run tests/handover/acceptance.test.ts`、約 1 秒）。

- Before → After: 接続中の a に、別の証明書と別の ICE 資格情報を持つ b の description を渡すと、以前は `InvalidModificationError` で拒否されていた。今は同じ `RTCDtlsTransport` が b の証明書で `connected` になり、b と DataChannel・RTP が通り、old の DataChannel は a と old の両方で `closed` になる。
- caller（a が offer、b が answer）と callee（b が offer、a が answer）の 2 件。3 台の werift をローカルの ICE で接続し、old は閉じない。
- 10 回連続で実行し、すべて成功した。

壊して確かめた箇所（1 か所ずつ書き換えて対象ファイルだけ実行し、元に戻した。終了後 `src` に差分なし）:

| 壊した箇所 | 結果 |
| --- | --- |
| `dtlsAssociationPlan.ts`: 新しい association と判定しない（従来どおり拒否） | 2 件とも失敗（`InvalidModificationError: Changing the fingerprint of a connected DTLS association is unsupported`） |
| `sctpManager.ts`: 旧 SCTP association を終えず作り直さない | 2 件とも失敗（`DataChannel initial did not become closed`） |
| `dtls.ts`: 旧 carrier を retire しない（旧経路で ABORT を送らない） | 2 件とも失敗（`DataChannel initial did not become closed`） |
| `dtls.ts`: SRTP 鍵を作り直さない | 2 件とも失敗（`RTP was not received: rtp a to b`） |
| `dtls.ts`: 新しい association の `start()` を許さない | 2 件とも失敗（`the new association did not connect`） |

修正前のリビジョンでの実行はしていない。受け入れテストが使う `getRemoteCertificates()` が develop に無く、目的とは別の理由で落ちるため。修正前の挙動は 1 行目の書き換え（判定を従来どおりにする）で代えた。

### PBT への移行

このタスクで追加した単体テスト（`tests/issue/927.carrier.test.ts` と `927.dtls.test.ts` の readiness / SRTP の 2 件）を `tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts`（suite `handoverCarrier`、既定の deep suite に登録）へ移した。元のテストは期待値をリテラルのまま固定シーンとして同じファイルに残している。

| 性質 | 内容 |
| --- | --- |
| C | carrier（`createIceTransport` / `IceSpedTransport`）にランダムな選択・pin・retire・close・送信・受信を与え、送信先（ICE / pin した pair / 破棄）と受信をモデルと照合する |
| F | 同じ証明書の集合は表記によらず `sameFingerprintSet` が true、1 か所違えば false。`hasSupportedFingerprint` は対応 algorithm かつ値ありの要素があるときだけ true |
| R | readiness と SRTP にランダムな操作と reset を与え、milestone・時刻・鍵・権限・waiter の解放をモデルと照合する |

`src` を 12 か所壊して確かめ、すべて該当する性質が失敗した（retire 後の ICE 送信・受信、pin の上書き、旧 pair の解禁、SPED の受信・メディア送信、fingerprint の重複・algorithm・空値、readiness の handshakeComplete・認証時刻、SRTP 鍵）。

`tests/issue/927.test.ts` の 3 台構成のテストは PBT にしていない。handover と fingerprint 欠落のマトリクスは有限の組み合わせをすべて列挙しており、乱択にすると網羅が弱くなる。残りは特定の割り込み順の回帰シーンで、description の乱択的な変異は既存の scenario PBT（`fingerprint`、`noFingerprint` など）が扱っている。
