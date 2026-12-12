# [TURN] nonce cookie を伴わない PASSWORD-ALGORITHMS 属性による認証失敗の相互運用性を改善する

> **2026-12-12 追加要件で方針変更**: §2〜§7 の「cookie なし + MD5 のみに限って PASSWORD-ALGORITHMS を無視し、RFC 5389 形式で再試行する」方針は、§9 の RFC 8489 準拠の実装に置き換えた。§2〜§8 は経緯として残す。現在の要件・完了条件は §9 を正とする。

## 1. 目的と背景

### 下流報告
- https://github.com/dsh-plugins/dsh-mesh-node/issues/2
- 下流が使う TURN サーバーは、401/438 challenge に **nonce cookie (`obMatJos2`) を伴わない `PASSWORD-ALGORITHMS`（MD5 のみ）** を含める。
- werift は `PASSWORD-ALGORITHMS` があるだけで再試行を打ち切るため、Allocate の 401 で止まり、TURN relay を取得できない。
- 下流は `src/turn-challenge.ts` の `compatibleTurnChallenge()` でワイヤを書き換えて回避している。書き換えの条件は「署名なし、401/438、cookie のない NONCE が 1 つ、`PASSWORD-ALGORITHMS` が 1 つで中身が `{alg=0x0001(MD5), len=0}` の 1 エントリだけ」。この属性を取り除き FINGERPRINT を再計算すると、werift は RFC 5389 のやり方（USERNAME + MD5 MESSAGE-INTEGRITY）で再試行し、サーバーもそれを受け付ける。つまり**サーバーは再試行に PASSWORD-ALGORITHM を要求しない**。

### 位置付け
- サーバー側に RFC 8489 §9.2 の不適合がある（cookie と bit なしで `PASSWORD-ALGORITHMS` を出している）。**werift の仕様違反とは断定せず、相互運用性の改善として扱う**。
- ただし、`PASSWORD-ALGORITHMS` (0x8002) は comprehension-optional 属性である。RFC 5389 §7.3.1 と RFC 8489 §6.3 は、理解できない comprehension-optional 属性を無視するよう定めている。cookie がなければ werift はサーバーを RFC 5389 サーバーとして扱うので、この属性で処理を止めるのは厳しすぎる可能性がある。

### 現行 develop の挙動
- `packages/ice/src/turn/credential.ts` の `credentialRetryOf()` は、次の 3 条件のどれかに当たると `undefined`（再試行しない）を返す。
  ```ts
  features?.passwordAlgorithms ||
  features?.usernameAnonymity ||
  response.getAttributeValue("PASSWORD-ALGORITHMS") !== undefined
  ```
  3 つ目の条件が cookie の有無を見ていないのが今回の原因。
- この挙動は 467e82c1a / 195d394cb（#775 系「unsigned 401/438 を MESSAGE-INTEGRITY 検証前に処理」）で入った。`changelog.md` 358 行目にも「PASSWORD-ALGORITHMS is present なら retry しない」と明記されている。
- 既存テスト:
  - `packages/ice/tests/turn/credential.test.ts` の「cookie のない NONCE と PASSWORD-ALGORITHMS を含む 401」。値は `[0,2,0,0]` = **SHA-256 のみ**。
  - `packages/ice/tests/ice/turn-long-term-credential.test.ts:420-` の「PASSWORD-ALGORITHMS 付きの nonce cookie」ほか。
- 再試行の経路: 初回 Allocate、Refresh、CreatePermission、ChannelBind はすべて `TurnProtocol.requestWithRetry()`（`protocol.ts:832`）→ `credentialRetryOf()` を通る。UDP/TCP/TLS で共通。署名なしの challenge は `isUnauthenticatedChallenge()`（`stun/transaction.ts:96`）が振り分ける。

## 2. 仕様照合と安全性の分析（実装前に原文で再確認すること）

| 観点 | 内容 | 結論 |
| --- | --- | --- |
| comprehension-optional | 0x8000–0xFFFF の未知属性は無視してよい（RFC 5389 §7.3.1 / RFC 8489 §6.3） | MD5 しか実装しない RFC 5389 クライアントは、cookie なしの `PASSWORD-ALGORITHMS` を無視するのが自然 |
| RFC 8489 §9.2.5 の MUST NOT retry | 「NONCE が nonce cookie で始まるか確かめ、**始まる場合に**（bit=1 で PASSWORD-ALGORITHMS なし / bit=0 で PASSWORD-ALGORITHMS あり）再試行しない」という規定。条件は cookie があること | cookie なしのケースには §9.2.5 の禁止規定が直接当たらない（原文の該当段落を引用して確認する） |
| bid-down 防止 (§9.2.1 / §9.2.5) | 防止の仕組みは、cookie の bit と、クライアントが `PASSWORD-ALGORITHMS` と `PASSWORD-ALGORITHM` を署名付き request で返すこと | werift は long-term credential で SHA-256 を使わない（`protocol.ts:713` のコメント）。下げる先のアルゴリズムがないので、ダウングレードの余地はない。攻撃者が属性を剥がせる立場なら、今でも素の RFC 5389 challenge を偽造できる。今回の緩和で攻撃者が新たにできることは増えない |
| 再試行 request の形 | cookie がない = RFC 5389 モード | `PASSWORD-ALGORITHM` (0x001D、comprehension-**required**) と `PASSWORD-ALGORITHMS` を**返さない**。返すと RFC 5389 サーバーから 420 を受けるおそれがある。下流の回避策でも返さずに成功している |
| SHA-256 だけ、または混在の場合 | cookie なしで SHA-256 しか挙げていないサーバーは、MD5 の再試行を受け付けない見込みが高い | 互換の対象外にして fail-closed を保つ。既存テスト（SHA-256 のみ）の意図を尊重する |

**推奨方針**: 安全性の分析から、**opt-in なしの既定動作として、条件を厳密に絞った互換処理**を入れる。opt-in にすると下流が設定を変えないと直らないうえ、セキュリティ上の利点もない。ただし、将来 #676（ICE2 / MESSAGE-INTEGRITY-SHA256）で long-term credential に SHA-256 を実装するときは、この互換経路を見直す必要がある。その旨をコードコメントと changelog に残す。分析が覆る事実が見つかった場合は実装を止め、エラー診断と相互運用テストの改善だけにとどめる（§3-4）。

## 3. 実装する変更

### 3-1. `credentialRetryOf()` の判定を絞る（`packages/ice/src/turn/credential.ts`）
既存の判定順を保ったまま、`PASSWORD-ALGORITHMS` の扱いだけを次の表のように分ける。

| NONCE | PASSWORD-ALGORITHMS | 判定 |
| --- | --- | --- |
| cookie あり（bit の値、不正 feature set を問わず） | 有無を問わず | **従来どおり拒否**（bit=1 → 拒否、usernameAnonymity → 拒否、不正 cookie → 全 bit 扱いで拒否、bit=0 + PASSWORD-ALGORITHMS → 拒否） |
| cookie なし | なし | 従来どおり（RFC 5389 challenge） |
| cookie なし | **正しい形式の 1 属性で、全エントリが MD5（alg=0x0001, param len=0）、エントリ 1 個以上** | **新規: 無視して従来の 401/438 判定へ進む** |
| cookie なし | SHA-256 を含む / 未知アルゴリズム / 空リスト / 長さ不正 / パラメータ付き MD5 / 属性の重複 | 従来どおり拒否 |

- 純関数 `parsePasswordAlgorithms(value: Buffer)` を追加する（同ファイル内。エクスポートは test 用のみ）。
  - 形式: `[alg u16][len u16][params (4 バイト境界まで padding)]` の繰り返し。
  - 途中で切れている、または余りがある場合は `undefined`（不正）を返す。
- **属性の重複検出**: `parseMessage` の `AttributeRepository` は同名の属性を**最後の値で上書き**する（`ice-server/src/stun/message.ts:187`）。そのため「SHA-256 の属性 + MD5 の属性」を並べられると、`getAttributeValue()` だけでは見抜けない。ワイヤ上の出現回数で判定すること。`attributesKeys` に重複が残るか、`wireAttributesOf` 相当の内部 API が必要かを確認する。内部 API は `src/index.ts` から export しない（ice の AGENTS.md）。
- 401/438 の challenge に `PASSWORD-ALGORITHM` / `USERHASH` が含まれるなど、互いに矛盾する属性があれば拒否する（保守的な扱い）。
- REALM と 438 の規則（同一 REALM の 401 を認証済み request への応答として受けたら拒否、438 は現在の REALM を維持、など）は変更しない。
- コメントには、RFC 8489 §9.2.5 の禁止規定が cookie ありの場合に限られること、comprehension-optional の扱い、SHA-256 を実装したら見直すことを記す。

### 3-2. 再試行 request（`packages/ice/src/turn/protocol.ts`）
- 署名経路（`request()` 内の USERNAME / REALM / NONCE / MD5 MESSAGE-INTEGRITY / FINGERPRINT）は変更しない。`PASSWORD-ALGORITHM(S)` を付けないことをテストで固定する。
- transaction ID、送信元アドレス、メソッドの照合、`handleResponse` の MESSAGE-INTEGRITY 検証（署名付き 401/438 が不正なら UDP では破棄、TCP/TLS では `TransactionIntegrityViolation`）は変更しない。

### 3-3. エラー診断の改善
- 再試行しない理由を debug ログに出す。例: `nonce cookie announces password algorithms`、`PASSWORD-ALGORITHMS without nonce cookie lists non-MD5 algorithm (0x0002)`、`duplicate PASSWORD-ALGORITHMS`。
- 実装案: `credentialRetryOf` の戻り値を判別共用体 `{ retry } | { reason }` に変えるか、理由を返す内部ヘルパーを分ける。`TransactionChallenge` など公開の例外型やメッセージ互換は変えない。
- 最終的に投げる例外から理由を辿れるかを検討する（任意）。

### 3-4. 互換処理が成立しないと判断した場合（代替）
- `credentialRetryOf` は変更せず、3-3 の診断だけを実装する。
- changelog と README に「cookie なしの `PASSWORD-ALGORITHMS` で止まる場合はサーバー側の修正が必要」と書き、下流 issue にもその判断を返す。

### 3-5. ドキュメント
- `changelog.md`: 358 行目の記述（"or PASSWORD-ALGORITHMS is present"）と食い違う。新しいエントリで条件（cookie なし + MD5 のみ）を正確に書く。claim は必ずテストで裏付ける（過去に、changelog の記述と実装の乖離でレビューが差し戻されている）。
- `credential.ts` / `protocol.ts` の JSDoc とコメント（`requestWithRetry` の説明、`protocol.ts:713`）を更新する。
- `credentialRetryOf` は `src/index.ts` から export されていないので Typedoc は変わらない見込み。念のため `npm run doc:check` で確認する。

## 4. 技術調査メモ
- STUN 属性の定義（`packages/ice-server/src/stun/attributes.ts`）: `PASSWORD-ALGORITHM`=0x001D、`USERHASH`=0x001E、`PASSWORD-ALGORITHMS`=0x8002。いずれも `packBytes`/`unpackBytes` で、生の Buffer として取得できる。
- `parseNonceSecurityFeatures()` は bit 番号の 2 通りの解釈（§9.2 の MSB 起点、erratum 6290 の LSB 起点）を両方受け付け、不正な feature set は全 bit 扱いにする。これは変更しない。
- 既存のテスト基盤（`packages/ice/tests/utils.ts`）:
  - `createTurnErrorResponse(request, code, { realm, nonce, attributes, signWith, transactionId })` で任意の属性を持つ 401/438 を作れる（cookie なし MD5 のみは `["PASSWORD-ALGORITHMS", Buffer.from([0,1,0,0])]`）。
  - `harnessFor({ transport: "udp" | "tcp" })`: ネットワークを使わずに応答を差し込める TurnProtocol。
  - `turnCredentialState()`: 認証状態が変わっていないことの確認に使う。
  - `createRelayPairOnLocalTurnServer(transport)`: werift 自身の TURN サーバーで UDP/TCP/TLS の E2E（`turn-credential-e2e.test.ts`）。
- 重複属性を作るには `Message.setAttribute` では足りない（上書きされる）。テストではワイヤのバイト列を直接組む。下流 `compatibleTurnChallenge` の走査コードが参考になる。

## 5. テスト計画（Arrange / Act / Assert、Act/Assert に日本語コメント）

### 単体（`packages/ice/tests/turn/credential.test.ts`）
- `parsePasswordAlgorithms`:
  - 正常: MD5、MD5×2、SHA-256、MD5+SHA-256、パラメータ付き。
  - 異常: 空、長さ 2、len が余りを超える、padding 不足。
- `credentialRetryOf`:
  - **再試行する**: cookie なし + MD5 のみ（401 未認証、401 で REALM 変更、438 同一 REALM）。
  - **再試行しない**:
    - cookie なし + SHA-256 のみ（既存テストを維持）
    - cookie なし + MD5+SHA-256
    - cookie なし + 未知アルゴリズム
    - cookie なし + 空または不正な値
    - cookie なし + パラメータ付き MD5
    - cookie あり bit=0 + MD5 のみ（§9.2.5 の禁止規定に当たる）
    - cookie あり bit=1（PASSWORD-ALGORITHMS の有無を問わず）
    - usernameAnonymity bit
    - 不正 cookie（`obMatJos2AA`、`obMatJos2A*AA…`）+ MD5 のみ
    - cookie なし + MD5 のみ + `PASSWORD-ALGORITHM` / `USERHASH`
    - 同一 REALM の 401 を認証済み request への応答として受けた場合（MD5 のみでも従来どおり拒否）
  - 正しい RFC 5389 challenge（cookie なし、PASSWORD-ALGORITHMS なし）の既存テストはそのまま通ること。

### プロトコル層（`packages/ice/tests/ice/turn-long-term-credential.test.ts`、UDP と TCP で `describe.each`）
- cookie なし + MD5 のみの challenge: 初回 Allocate への署名なし 401（cookie なし + MD5 のみ）→ 1 回再試行 → 署名付き成功。
  - 再試行 request は `parseMessage(bytes, turnTestIntegrityKey())` で検証でき、`PASSWORD-ALGORITHM(S)` を含まない。
- Refresh / ChannelBind への 438（cookie なし + MD5 のみ）→ 1 回だけ再試行し、2 回目の 438 では失敗する。
- 重複した `PASSWORD-ALGORITHMS`（SHA-256 の後に MD5）をワイヤで直接組んで送る → 再試行せず、認証状態も変わらない。
- 改ざん: 署名付き 401/438 で MESSAGE-INTEGRITY が不正 → UDP では破棄、TCP では `TransactionIntegrityViolation`（既存の挙動を回帰確認）。transaction ID や送信元が違う challenge は無視される。
- 修正後のサーバー相当（PASSWORD-ALGORITHMS なしの RFC 5389 challenge）でも Allocate/Refresh が成功する（既存テストで担保されているか確認し、なければ追加）。

### E2E / 相互運用
- `turn-credential-e2e.test.ts` の UDP/TCP/TLS が回帰しない。
- 実機で再現できなかった場合は、その旨と理由をチケットに記録する。

## 6. 制約・注意点
- 既定の fail-closed を**無条件に**緩めない。緩めるのは「cookie なし、かつ MD5 だけの PASSWORD-ALGORITHMS」に限る。cookie があれば、属性の内容に関係なく従来どおり拒否する。
- 正規の feature bit、SHA-256 要求、username anonymity、壊れた cookie、矛盾する属性を無視しない。
- transaction ID、送信元、メソッドの照合と MESSAGE-INTEGRITY 検証、「再試行は 1 回だけ」「新 REALM は成功してから採用」の不変条件を維持する。
- module scope に状態を置かない。monkey-patch をしない。TS は erasable syntax のみ（root AGENTS.md）。
- STUN の wire-order 内部 API（`WireAttribute`、`getRawAttributeValue`）を `src/index.ts` から export しない（ice の AGENTS.md）。
- 既存テスト（SHA-256 のみを拒否するもの）の意図は残す。テスト名を「cookie なし SHA-256」と分かる名前にし、MD5 のみの正常系テストを新しく足す。テストケース自体は消さない。
- 重複の切り分け: #775 は unsigned 401/438 の処理、#676 は ICE2 / MESSAGE-INTEGRITY-SHA256 の広い対応。本件は非準拠サーバー向けの限定的な互換処理で、どちらとも別物。#676 の作業者に向けて「SHA-256 を実装したらこの互換経路を見直す」と残す。
- このホストでは HEAD でも落ちるテストがある（tcp active-only の数、setConfiguration、modern_sdp など）。結果を develop と比べるときは一時 worktree で同じテストを流し、既存の失敗と区別する。

## 7. 完了条件
- [x] RFC 5389 §7.3.1、RFC 8489 §6.3、§9.2.1、§9.2.5 の該当箇所を原文で確認し、§2 の結論（または覆った場合はその理由）をコードコメントとこのチケットに記録した。
- [x] cookie なし + MD5 のみの 401/438 で、Allocate / Refresh / CreatePermission / ChannelBind が 1 回の再試行で成功する（UDP/TCP の harness テスト）。
- [x] §5 の「再試行しない」ケースがすべてテストで固定され、認証状態も変わらない。
- [x] 再試行 request が RFC 5389 形式（USERNAME + MD5 MESSAGE-INTEGRITY、PASSWORD-ALGORITHM(S) なし）であることをテストで確認した。
- [x] 再試行しない理由が debug ログで分かる。公開の例外型は変えていない。
- [x] `changelog.md` と関係するコメントを更新し、記述がテストと一致している。
- [x] `cd packages/ice && npm run type && npm test` が通る（ホスト依存の既知失敗は develop と比べて区別）。`npm run doc:check` に差分がない。`npm run format` 済み。
- [x] 下流 issue に返せる要約（werift 側の対応範囲）を用意した。

## 8. 実施記録

### RFC 原文の確認（`docs/rfc/rfc8489.txt` と rfc-editor.org の原文）
- RFC 5389 の comprehension-optional の規定は **§7.3**（§7.3.1 ではない）にある: "Unknown comprehension-optional attributes MUST be ignored by the agent." RFC 8489 §6.3 も同じ文言。0x8002 (PASSWORD-ALGORITHMS) は comprehension-optional、0x001D (PASSWORD-ALGORITHM) と 0x001E (USERHASH) は comprehension-required（RFC 8489 §18.3.2）。
- §2 の前提の一部が原文と違っていた: RFC 8489 §9.2.5 の cookie 条件付きの MUST NOT retry は「cookie あり、Password algorithms bit=1、**PASSWORD-ALGORITHMS なし**」の 1 つだけ。「bit=0 で PASSWORD-ALGORITHMS あり → 再試行しない」という規定は原文にない。このため、cookie あり bit=0 + PASSWORD-ALGORITHMS の拒否は「cookie と矛盾する challenge への werift の保守的な判断」としてコメントに書いた（挙動は従来どおり拒否）。
- §9.2.5 の PASSWORD-ALGORITHMS に関する段落（同じ内容を返す、PASSWORD-ALGORITHM を付ける、以降は MESSAGE-INTEGRITY-SHA256 のみ）は、文言上は cookie を条件にしていない。ただし、§9.2 冒頭で nonce cookie を「サーバーがこの仕様をサポートすることを示す」ものと定めている。cookie がないサーバーは RFC 5389 サーバーとして扱うことになり、その場合 0x8002 は未知の comprehension-optional 属性なので無視する、という整理で §2 の結論（cookie なし + MD5 のみに限って無視する）を維持した。RFC 8489 の文言だけを根拠にした緩和ではない。この点をコードコメント（`securityFeaturesBlockRetry`）に記録した。
- bid-down（§9.2.1）: werift の long-term credential が使うのは MD5 だけで、SHA-256 を実装していないので、引き下げる先のアルゴリズムがない。#676 で SHA-256 を実装するときに見直す旨を TODO として残した。

### 実装
- `credential.ts`: `parsePasswordAlgorithms`、理由を返す `credentialRetryDecisionOf`、従来互換の `credentialRetryOf` を用意した。属性の重複は `Message.wireStateOf(...).wire`（@internal、`src/index.ts` からは export しない）で、ワイヤ上の出現回数として数える。NONCE の重複も拒否する。
- `protocol.ts`: 再試行しないときに `no credential retry <エラー> <理由>` を debug ログに出す。署名の経路と例外の型は変えていない。

### 検証（HEAD c37d2d1f6 + 未コミット変更）
- `cd packages/ice && npm run type`: 成功。`npm test`: 96 files / 3399 passed（10 skipped）。`npm run doc` を 2 回生成した結果が同一で、コミット予定の `TurnProtocol.md`（`requestWithRetry` の JSDoc の変更）と一致する。
- ミューテーション: 「cookie なしの PASSWORD-ALGORITHMS は常に拒否」に戻すと新規テストが 22 件、重複検出を外すと 6 件失敗する。

### 下流 issue に返す要約（案）
> werift-ice は次のリリースから、nonce cookie (`obMatJos2`) のない NONCE とともに **MD5 だけ**を挙げる `PASSWORD-ALGORITHMS` が付いた 401/438 を、RFC 5389 のサーバーからの challenge として扱います（comprehension-optional 属性は無視するため）。再試行は従来どおり USERNAME + MD5 の MESSAGE-INTEGRITY で、PASSWORD-ALGORITHM(S) は付けません。`compatibleTurnChallenge()` による書き換えは、この版以降は不要になる見込みです。cookie がある場合、SHA-256 や未知のアルゴリズムを挙げている場合、属性が重複している場合などは、従来どおり再試行しません。PASSWORD-ALGORITHMS を付けない RFC 5389 challenge は従来どおり動きます（既存テストで担保済み）。

## 9. 追加要件（2026-12-12）: werift-ice-server と werift-ice を RFC 8489 §9.2 に準拠させる

### 要件
- ユーザー指示: 「両者（`werift-ice-server` と `werift-ice` の TURN クライアント）を RFC 仕様に基づいて適切な挙動に修正する。ice 側は coturn / pion-turn との互換性を重視し、Docker コンテナでこれらを起動して相互接続試験をする」。
- 根拠は RFC 8489 原文（rfc-editor.org、§9.2 / §9.2.1 / §9.2.3.2 / §9.2.4 / §9.2.5 / §18.1 / §18.5.1）。

### 判断（RFC 原文の照合結果）
- §9.2: RFC 8489 に対応するサーバーは NONCE の先頭に nonce cookie を付けなければならない（MUST）。従来の werift-ice-server は cookie を付けておらず、RFC 8489 STUN を名乗りながら不適合だった。§1 の下流のサーバーも cookie なしで PASSWORD-ALGORITHMS を出しており、§9.2.4「PASSWORD-ALGORITHMS を付けるなら Password algorithms bit を 1 にする（MUST）」に反する（本リポジトリの外なので直さない）。
- §18.1: bit 0 は最上位ビット（左端）。erratum 6290 の LSB 解釈は採らず、サーバーは原文どおり `0x800000` → cookie `obMatJos2gAAA` を使う。クライアントは従来どおり両方の読み方を受け付ける。
- §9.2.5（クライアント）は PASSWORD-ALGORITHMS の扱いを cookie の有無で分けていない。応答に PASSWORD-ALGORITHMS があれば、同じ内容を返し、対応する最初の algorithm を PASSWORD-ALGORITHM に入れ、以降は MESSAGE-INTEGRITY-SHA256 だけで認証する。対応 algorithm がなければ再試行しない（MUST NOT）。§8 で採った「cookie なしなら無視」の解釈はやめ、原文どおりにした。
- 互換性: coturn 4.19.2 と pion/turn は PASSWORD-ALGORITHMS も cookie も付けない RFC 5389 形式の challenge を返す（Docker で実測）。この場合は従来どおり MESSAGE-INTEGRITY + MD5 鍵で署名する。
- §1 の下流の問題（cookie なし + MD5 のみの challenge で Allocate が止まる）は、RFC どおりに PASSWORD-ALGORITHMS を交渉する実装で解決する（単体・プロトコル層テストで確認）。
- USERHASH（username anonymity）は実装しない。§9.2.5 の再試行は SHOULD なので、username anonymity bit 付きの cookie では再試行しない。
- 401/438 に含まれる PASSWORD-ALGORITHM / USERHASH には RFC 上の意味がないので無視する（§3-1 の「矛盾属性として拒否」は撤回）。
- werift-ice-server の既定は SHA-256, MD5 の順で提供する（§18.5.1.1: MD5 は legacy 互換のみ）。werift-ice 0.29.3 以前は Password algorithms bit 付きの cookie を拒否するので、`passwordAlgorithms: []` で機能を無効にできる（cookie は全 bit 0、PASSWORD-ALGORITHMS なし）。

### 実装
- `packages/ice-server/src/turn/auth.ts`: password algorithm の番号、鍵導出（MD5 / SHA-256）、PASSWORD-ALGORITHM(S) の encode / parse、nonce cookie の encode。
- `packages/ice-server/src/turn/protocol.ts`: §9.2.4 の順序で検証する。署名なし → 401（REALM、cookie 付き NONCE、PASSWORD-ALGORITHMS）。署名付きで USERNAME / REALM / NONCE が欠ける → 署名なし 400。PASSWORD-ALGORITHM(S) の片方だけ、送った値と違う PASSWORD-ALGORITHMS、一覧にない PASSWORD-ALGORITHM → 400。不明なユーザー / 署名不一致 → 401。期限切れ NONCE → 438（署名検証の後）。PASSWORD-ALGORITHM(S) のない request は MD5 として処理し MESSAGE-INTEGRITY で応答、ある request は MESSAGE-INTEGRITY-SHA256 で応答する。
- `packages/ice/src/turn/credential.ts` / `protocol.ts`: 上の §9.2.5 の判定と、交渉した algorithm での署名（再試行と後続の Allocate / Refresh / CreatePermission / ChannelBind）。PASSWORD-ALGORITHMS のない 438 では交渉済みの algorithm を保つ。
- Docker 相互接続: `packages/ice/scripts/run-coturn.sh` と `npm run test:coturn`（`tests/ice/coturn.integration.test.ts`）を追加。既存の `npm run test:pion-turn` に Refresh / CreatePermission / ChannelBind と署名形式の確認を追加。
- `packages/webrtc/tests/interop/develop`: develop 側（0.29.3 相当のクライアント）が加わる組み合わせでは、warp の TURN サーバーを `passwordAlgorithms: []` で起動する。

### 完了条件
- [x] werift-ice-server が §9.2.4 の各規定（cookie、PASSWORD-ALGORITHMS、400 / 401 / 438、応答の integrity 属性）を満たすことを単体テストで確認した。
- [x] werift-ice が §9.2.5 に従い、PASSWORD-ALGORITHMS ありの challenge で PASSWORD-ALGORITHM(S) + MESSAGE-INTEGRITY-SHA256、なしの challenge で MESSAGE-INTEGRITY の形で署名することを UDP / TCP のテストで確認した。
- [x] coturn と pion/turn を Docker で起動し、UDP / TCP の Allocate / Refresh / CreatePermission / ChannelBind / ChannelData と relay-only ICE が通ることを確認した。
- [x] ミューテーションで新しい規則がテストに守られていることを確認した。
- [x] `packages/ice` と `packages/ice-server` の `npm test`、`npm run type`、`npm run test:types --workspace import-test`、docs の再生成で差分がない（README の文言変更を除く）。
- [x] changelog / README / AGENTS.md を更新した。

### 実施記録（2026-12-12、HEAD `b7b6422d3` + 未コミット変更）
- **coturn 4.19.2（Docker、`npm run test:coturn`）**: 実際の 401 は REALM、cookie のない NONCE、SOFTWARE なし、PASSWORD-ALGORITHMS なしの RFC 5389 形式だった。UDP / TCP の Allocate / Refresh / CreatePermission / ChannelBind / ChannelData と relay-only ICE が 3/3 成功し、交渉結果は「なし」（MESSAGE-INTEGRITY + MD5 鍵）。クライアント側だけパスワードを誤らせると 3/3 失敗する（テストが実際に認証を通していることの確認）。
- **pion/turn（Docker、`npm run test:pion-turn`）**: 追加した Refresh / CreatePermission / ChannelBind の UDP / TCP テストを含め 5/5 成功し、交渉結果は「なし」。誤ったパスワードでは 5/5 失敗する。
- **werift-ice ↔ werift-ice-server**: `turn-credential-e2e.test.ts` で UDP / TCP / TLS とも SHA-256 を交渉し（PASSWORD-ALGORITHMS = SHA-256, MD5）、nonce 失効時の 438 からの回復も含めて成功する。
- **ブラウザ ↔ werift-ice-server**: `packages/ice-server` の Chrome E2E（chrome turn relay）は 4/4 成功した。`e2e/tests/datachannel/turnRelay.test.ts` は、Chrome で UDP / TCP / TLS の 3/3、Firefox で UDP / TCP の 2/2 が成功した（TLS は従来から skip）。Firefox の記録はリポジトリ外の一時ディレクトリに置き、コミットしていない。
- **ミューテーション**: サーバーで 6 規則を 1 つずつ外し、いずれもテストが失敗することを確認した。対象は PASSWORD-ALGORITHMS の一致、一覧にない PASSWORD-ALGORITHM、片方だけの PASSWORD-ALGORITHM(S)、応答の MESSAGE-INTEGRITY-SHA256、challenge の PASSWORD-ALGORITHMS、欠けた属性への 400。「一覧にない PASSWORD-ALGORITHM」は最初は生き残ったので、MD5 だけを提供するサーバーに SHA-256 を指定するケースを追加した。クライアントでも 6 規則を外し、いずれも失敗することを確認した。対象は bit=1 で PASSWORD-ALGORITHMS がない場合、最初の対応 algorithm の選択、438 での algorithm の維持、交渉後の署名、後続 request の署名、NONCE の重複。
- **キュー経由の最終確認**: `packages/ice` の `npm test` 3405 passed / 15 skipped、`packages/ice-server` の vitest 87 passed、`npm run type`、`npm run test:types --workspace import-test` がいずれも成功した。`npm run doc` の差分は `packages/ice/doc/README.md`（README の文言変更）だけ。
- **環境依存の失敗**: pion の最初のキュー実行（ice のテスト一式を含む）では、TURN を使わない 3 件が失敗した（`test_connect_ipv6`、`test_connect_with_stun_server_ipv6`、check list の猶予のテスト 1 件）。その後の一式実行 3 回（coturn ジョブ、suiteA、最終確認）では再現しなかった。develop との比較はしていない。
- **未実施**: `npm run test:interop-develop`（develop の worktree と組み合わせるスイート）は実行していない。develop 側が加わる組み合わせでは `passwordAlgorithms: []` を使う変更だけを入れた。werift-ice 0.29.3 以前が新しい cookie を拒否することは、旧コードの判定（`features?.passwordAlgorithms` で再試行しない）から読み取ったもので、実機では確かめていない。

- **第三者 npm TURN サーバーの記述削除（2026-12-12、ユーザー指示）**: 下流が使う第三者の npm TURN サーバーパッケージへの言及（実装・テスト名・ヘルパー名・changelog・レビュー文書・このチケット）と、そのパッケージを相手にした手動相互接続の記録を削除した。リポジトリの依存には元から含まれていない。当初の不具合（cookie なし + MD5 のみの challenge）は、パッケージ名に依存しないテスト（`credential.test.ts` / `turn-long-term-credential.test.ts` の「cookie のない NONCE と MD5 のみ」）で引き続き確認している。

### 下流 issue に返す要約（案、§8 の案を置き換える）
> werift-ice の次のリリースは、RFC 8489 §9.2.5 の PASSWORD-ALGORITHMS 交渉に対応します。challenge に PASSWORD-ALGORITHMS があれば、一覧で最初の MD5 / SHA-256 を選びます。そして PASSWORD-ALGORITHMS をそのまま返し、PASSWORD-ALGORITHM を付け、MESSAGE-INTEGRITY-SHA256 で署名します。MD5 だけを挙げる challenge では MD5 が選ばれます。そのため `compatibleTurnChallenge()` による書き換えは不要になる見込みです。PASSWORD-ALGORITHMS を付けないサーバーとは、従来の RFC 5389 形式でそのまま動きます。なお RFC 8489 §9.2 / §9.2.4 では、PASSWORD-ALGORITHMS を付けるなら NONCE の先頭に、Password algorithms bit を 1 にした nonce cookie を付ける必要があります。

## 10. 受け入れテスト

`packages/ice/tests/turn/acceptance.test.ts`（121 行、4 件、約 0.2 秒）。実行: `cd packages/ice && npx vitest run tests/turn/acceptance.test.ts`。

### 目的（Before → After）
- **9章（PASSWORD-ALGORITHMS を提供するサーバー）**: 修正前は、PASSWORD-ALGORITHMS 付きの 401 で Allocate が止まり、relay を得られなかった。修正後は、一覧で最初の algorithm を選んで allocation し、Refresh / CreatePermission / ChannelBind を経て relay 経由でデータが届く。request と応答は、その algorithm に合った MESSAGE-INTEGRITY-SHA256 で署名される。サーバーの NONCE は、Password algorithms bit 付きの nonce cookie で始まる。
- **9章（PASSWORD-ALGORITHMS のないサーバー。coturn / pion/turn と同じ RFC 5389 形式）**: 従来どおり MESSAGE-INTEGRITY で署名して通る。サーバーの nonce cookie は全 bit 0 になる。
- **1章（当初の不具合）**: cookie なしで MD5 だけを挙げる challenge でも、Allocate が 1 回の再試行で成功する。再試行は PASSWORD-ALGORITHM=MD5 + MESSAGE-INTEGRITY-SHA256 で行う。

### 使う部品
- 9章の 3 件: loopback 上の実際の werift-ice-server（`createLocalTurnServer` に `passwordAlgorithms` オプションを追加）と、実ソケットの TURN client 2 つ。
- 1章: この形の challenge を返すサーバーはリポジトリにないので、既存の scripted harness（`createTurnCredentialHarness`）で返す。
- coturn / pion/turn の実物は Docker が必要なので、受け入れテストには含めない。opt-in の `npm run test:coturn` / `npm run test:pion-turn` で確認する（§9 の実施記録）。

### 検出力（1 か所ずつ壊して受け入れテストだけを実行、`src` は毎回元に戻した）
| 壊した箇所 | 落ちた件 |
| --- | --- |
| M1 クライアント: PASSWORD-ALGORITHMS があれば再試行しない（修正前の判定） | 1章、SHA-256, MD5、MD5 だけ（3 件） |
| M2 クライアント: 一覧の最初ではなく最後の algorithm を選ぶ | SHA-256, MD5 |
| M3 クライアント: 交渉後も MESSAGE-INTEGRITY で署名する | 1章、SHA-256, MD5、MD5 だけ |
| M4 クライアント: 後続 request で交渉結果を使わない | 1章、SHA-256, MD5、MD5 だけ |
| M5 サーバー: NONCE に nonce cookie を付けない | SHA-256, MD5、MD5 だけ、なし |
| M6 サーバー: challenge に PASSWORD-ALGORITHMS を付けない | SHA-256, MD5、MD5 だけ |
| M7 サーバー: PASSWORD-ALGORITHM の鍵を使わず、常に MD5 鍵で検証する | SHA-256, MD5 |
| M8 サーバー: 応答を常に MESSAGE-INTEGRITY で署名する | SHA-256, MD5、MD5 だけ |

- M8 は、最初の版のテストでは落ちなかった。クライアントは応答の MESSAGE-INTEGRITY と MESSAGE-INTEGRITY-SHA256 のどちらでも受け付ける（§9.2.5）ので、request 側だけを見ていたためである。`requestWithRetry` が返す応答の integrity 属性も確かめるように Assert を足し、検出できるようにした。
- 修正前（develop `9d8214913`）の実装に、テストファイルと、テストが import する `ice-server/src/turn/auth.ts`（追加した関数だけで挙動は変えない）を持ち込んで実行すると、4 件すべて落ちた。
- 10 回続けて実行し、10 回とも 4/4 成功した。
- 期待と仕様の食い違いはなく、実装も変更していない。
