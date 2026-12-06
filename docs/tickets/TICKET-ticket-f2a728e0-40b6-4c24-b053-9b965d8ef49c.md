# [DTLS 1.2] ChaCha20-Poly1305 の cipher suite（PR #617）を最新のコードベースに合わせて実装する

> **調査基準リビジョン**: `8f9706b94`（このチケットブランチの HEAD。親チケット 78bd32d4 の DTLS 1.3 の変更をすべて含む）。以下の行番号はこのリビジョンの値。
> **対象 PR**: https://github.com/shinyoshiaki/werift-webrtc/pull/617 （`feat/dtls-chacha20-poly1305`、作成者 `seidnerj`、OPEN、head `4e809f2c2`、ベース `7a5227824`（2026-11-26））。
> PR をそのまま取り込むのではなく、PR の意図（DTLS 1.2 で `0xCCA8` / `0xCCA9` を交渉できるようにする）を、現在の develop の構造と規約に合わせて実装し直す。PR の作成者を `Co-authored-by` に入れるかは、コミット時に利用者に確認する。

---

## 1. 目的と背景

### 目的
- `werift-dtls` の DTLS 1.2 で、AEAD_CHACHA20_POLY1305（RFC 7905）の 2 つの cipher suite を交渉できるようにする。
  - `TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256`（`0xCCA8`）
  - `TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256`（`0xCCA9`）
- ChaCha20-Poly1305 しか受け付けない DTLS 1.2 の相手（PR の動機: mbedTLS ベースで相互認証を使う市販カメラが `0xCCA8` を要求する）と接続できるようにする。
- 既定の交渉結果（AES-128-GCM）は変えない。ChaCha は AES-GCM の後ろに置き、相手が AES-GCM を選べる限り今までどおり AES-GCM になる。

### 背景
- PR #617 は 2026-11-26 の develop（`7a5227824`）をベースに作られた。その後 develop に次の変更が入り、**PR は現在の HEAD に当たらない**（`git apply --check`: `client.ts` と `engine/v1_3/flight/client/flight1.ts` が失敗）。また、当たったとしても**機能しない**。
  - DTLS 1.2 のピア認証（#910、changelog の「DTLS 1.2 peers are authenticated」）で `src/cipher/signature12.ts` が追加された。client は ServerKeyExchange の署名を検証するとき `signatureAlgorithmForSuite(cipherSuite)` で suite から鍵種別を引くが、この関数は AES-GCM の 2 suite しか知らない（`signature12.ts:163-171`）。ChaCha を server が選ぶと `ServerKeyExchange: unsupported cipher suite` の `illegal_parameter` でハンドシェイクが失敗する。PR の「OpenSSL `s_server` と相互運用を確認」は、この検証が入る前の結果。
  - DTLS 1.2 のレコード分割（`src/record/builder.ts:16-20`）で `DTLS12_RECORD_EXPANSION`（suite ごとの AEAD の増分）が追加され、`tests/record/builder.test.ts:33`「every DTLS 1.2 cipher suite has a record expansion equal to its real AEAD overhead」が `CipherSuiteList` の全 suite について表の値と実測を比べる。ChaCha を `CipherSuiteList` に足すだけだと、表に項目がなくこのテストが落ちる（ChaCha の増分は 16、AES-GCM は 8 + 16）。
- 利用者（メンテナ）は PR に「PQC 対応を優先し、その後にレビューする」と返答し、作成者は具体的な需要（上記のカメラ）を説明した。PQC（親チケット）の作業はこのブランチで完了している。
- ルート `README.md:313` と `packages/webrtc/README.md:573` のロードマップに「Additional cipher suites」がある。

---

## 2. 現状（コードで確認済み）

### 2.1 AES-GCM の suite 値を直書きしている箇所（すべて ChaCha の対応が必要）

| 箇所 | 内容 | 必要な変更 |
| --- | --- | --- |
| `packages/dtls/src/cipher/const.ts:18-29` | `CipherSuite`、`CipherSuiteList`（DTLS 1.2 の既定の提示リスト。AES-GCM の 2 suite） | 2 つの ChaCha の定数を足し、`CipherSuiteList` の末尾に足す |
| `src/cipher/create.ts` `createCipher` | 内部の `cipherSuites` 表には `0xcca8` / `0xcca9` / `0xccab` / `0xccac` の値がすでにあるが、`switch` に case がなく `null` を返す | ECDHE_RSA / ECDHE_ECDSA の ChaCha の case を足す（PSK の ChaCha は werift が交渉しないので足さない） |
| `src/cipher/suites/aead.ts` | AES-GCM 専用。RFC 5288 の nonce（暗黙 4 B + 明示 8 B を wire に載せる）。`blockAlgorithm` は `CipherGCMTypes` | ChaCha の nonce 方式（RFC 7905: 12 B の write_IV と 64 bit の epoch‖seq の XOR、wire に明示 nonce なし）を扱えるようにする（3.1） |
| `src/cipher/signature12.ts:163-171` `signatureAlgorithmForSuite` | suite → 署名アルゴリズム（ECDSA / RSA）。AES-GCM の 2 suite だけ | `0xCCA9` → `ecdsa_3`、`0xCCA8` → `rsa_1` を足す |
| `src/record/builder.ts:16-20` `DTLS12_RECORD_EXPANSION` | suite ごとのレコードの増分。`DTLS12_AEAD_OVERHEAD` はその最大値で、断片の長さと `DTLS12_MIN_DATAGRAM_SIZE` に使う | ChaCha の 2 suite を `16` で足す（最大値 24 は変わらないので、断片の長さと最小 mtu は変わらない） |
| `src/flight/client/flight1.ts:34` | 1.2 専用 client の ClientHello は `CipherSuiteList` を使う | 変更不要（`CipherSuiteList` に足せば提示される） |
| `src/client.ts:935-944` `sendDualNegotiationClientHello` | dual-stack（`[1.3, 1.2]`）の ClientHello の 1.2 suite を直書き | `CipherSuiteList` を使う |
| `src/client.ts:1076-1093` `classifyProbingServerHello` | dual の ServerHello の判定で、既知の 1.2 suite を直書き（ほかは `drop`） | `CipherSuiteList.includes(sh.cipherSuite)` にする |
| `src/engine/v1_3/flight/client/flight1.ts:47-52` | 1.3 engine が送る dual の CH-A の 1.2 suite を直書き | `CipherSuiteList` を使う |
| `src/flight/server/commitClientHello.ts:138-150` | 1.2 server の suite 選択。証明書の署名アルゴリズムで AES-GCM の 1 つを決め、client が提示していなければ `dtls cipher suite negotiation failed` | 3.2 の方針で ChaCha へのフォールバックを足す |

- 1.2 client は ServerHello の `cipherSuite` をそのまま `cipher.cipherSuite` に入れ（`src/flight/client/flight5.ts:536-542`）、Flight5 の前に `createCipher` する（`flight5.ts:429`）。server 側は `flight6.ts:357`。
- PRF の鍵導出（`prfEncryptionKeys`）は `keyLength` / `ivLength` / `nonceLength` を引数に取るので、ChaCha の値（key 32、fixed IV 12）をそのまま使える（RFC 7905 §2: `SecurityParameters.fixed_iv_length = 12`、`record_iv_length = 0`）。
- `werift` の `getStats()` の `dtlsCipher`（`packages/webrtc/src/transport/dtls-stats.ts:35-43`）は DTLS 1.2 では `socket.cipher.cipher.name` を返すので、ChaCha が選ばれれば `"TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256"` などの IANA 名になる（変更不要。テストで固定する）。
- `Options` に cipher suite を選ぶ公開オプションはない。DTLS 1.3 の suite（`TLS_AES_128_GCM_SHA256` だけ）はこのチケットの対象外。
- 実行環境: `node:crypto` の `"chacha20-poly1305"`（OpenSSL 由来。Node.js 22.18+ で利用可）。型は `@types/node` 22.20.5 に `CipherChaCha20Poly1305Types` がある（PR の `as CipherCCMTypes` のキャストは不要）。ホストの `openssl` は 3.5.5（`s_server` / `s_client` の `-cipher ECDHE-RSA-CHACHA20-POLY1305` が使える）。

### 2.2 PR #617 の内容と、そのまま取り込めない点

| PR の変更 | 評価 |
| --- | --- |
| `const.ts`: 2 suite を `CipherSuite` と `CipherSuiteList` に追加 | 採用。並び（AES-GCM の後ろ）も採用 |
| `create.ts`: `createChaCha20Poly1305Cipher`、`createCipher` の case | 採用（引数は 3.1 の形に合わせる） |
| `suites/chacha.ts`: `AEADChaCha20Poly1305Cipher extends AEADCipher` | **作り直す**。`init` は親と同じ内容の重複、`Cipher → AEADCipher → AEADChaCha` の 2 段継承、`as CipherCCMTypes` の不正なキャスト、短いレコードの扱いが未定義（`data.length < 16` で `setAuthTag` が例外）。3.1 の方針にする |
| `client.ts` / `engine/v1_3/.../flight1.ts`: 直書きを `CipherSuiteList` に | 採用（現 HEAD の行に合わせて当て直す） |
| `signature12.ts` / `builder.ts` / `commitClientHello.ts` | **PR にない**（PR のベースに存在しない / 変更していない）。追加が必要 |
| `tests/cipher/chacha.test.ts` | 方針は採用。AAA 形式・日本語コメント、既知解（KAT）、短いレコードを足す |
| `tests/e2e/self13_dual_fallback_ch_wire.test.ts` の 2 件 | 採用。`classifyProbingServerHello` の `as any` 呼び出しは、既存の同ファイルのテストの書き方に合わせる。送信の差し替え（`clientTransport.send = ...`）はテスト側なので AGENTS.md の monkey-patch 規則には触れないが、既存の tap ヘルパがあればそれを使う |
| 相互運用の確認 | PR は手動で OpenSSL と確認しただけ。自動テストにする（4） |

---

## 3. 実装方針

### 3.1 暗号の実装（`src/cipher`）

**推奨: `AEADCipher` に nonce の方式を持たせ、ChaCha を同じクラスで扱う**（サブクラスを作らない）。

- `AEADCipher` に nonce の組み立て方を表すフィールドを足す。例: `nonceScheme: "explicit" | "xor"`（`"explicit"` = RFC 5288 の AES-GCM、`"xor"` = RFC 7905）。erasable syntax の規約に従い、`as const` オブジェクト + 同名の union 型（`@enum`）にする。
- `"xor"` の nonce: `write_IV XOR (0x00000000 ‖ epoch(16 bit) ‖ sequence_number(48 bit))`（12 B）。**共有の IV バッファを書き換えない**（現在の AES-GCM 経路は `clientNonce` / `serverNonce` を直接書き換えているが、ChaCha は毎回新しいバッファを作る）。
- 出力: `"xor"` は `ciphertext ‖ tag`（明示 nonce なし）。入力は `nonceExplicitLength + authTagLength` 未満なら復号せずに例外（または既存の AES-GCM と同じ扱い）にし、呼び出し側（`CipherContext.decryptPacket` の利用元）が既存の不正レコードと同じく捨てることを確認する。
- `blockAlgorithm` の型を `CipherGCMTypes | CipherChaCha20Poly1305Types` にする（キャストしない）。
- AAD は既存の `encodeAdditionalBuffer`（`epoch ‖ seq ‖ type ‖ version ‖ length`、13 B）をそのまま使う（RFC 7905 §2 は RFC 5246 の AEAD の additional_data と同じ）。
- `createCipher` に case を足す。ChaCha の生成関数は `createAEADCipher` と同じ形（`keyLength = 32`、`nonceLength = 12`、`nonceImplicitLength = 12`、`nonceExplicitLength = 0`、`ivLength = 12`、`authTagLength = 16`、hash `sha256`）。
- 代替: 別クラスにするなら `Cipher` を直接継承し（多段にしない）、`init` は共通関数にする。どちらにするかは実装時に決めてチケットに記録する。

### 3.2 suite の提示と選択

- **client（1.2 専用 / dual / 1.3 engine の CH-A）**: 提示順は `[ECDSA-AES128GCM, RSA-AES128GCM, ECDSA-ChaCha, RSA-ChaCha]`（PR と同じ）。3 か所の直書きを `CipherSuiteList` に統一し、dual の判定（`classifyProbingServerHello`）も同じリストで行う。
  - dual-stack + hybrid の cookie ClientHello が mtu 内の 1 datagram に収まること（親チケット 7.5、実測 185 B）は、suite が 4 B 増えても保たれる。`self13_hybrid.test.ts` の該当テストで確認する。
  - 1.3 server の CH1 / CH2 の一致検査（`engine/v1_3/flight/server/flight2.ts:208-209`、cipherSuites の配列比較）は、CH1 と CH2 が同じリストを使う限り影響しない。
- **server（`commitClientHello.ts`）**: **推奨: AES-GCM を優先し、client が AES-GCM（証明書の鍵種別に合うもの）を提示していないときだけ、同じ鍵種別の ChaCha を選ぶ。**
  - 理由: (1) 既定の交渉結果を変えない（werift 同士・ブラウザとは AES-GCM のまま）。(2) ChaCha しか提示しない client（PR の動機と同じ種類の組み込み機器が client になる場合）とも接続できる。(3) werift server で ChaCha を通す経路ができ、OpenSSL `s_client -cipher ...` で両ロールの相互運用を自動テストできる。
  - どちらもなければ従来どおり `dtls cipher suite negotiation failed`（ICE の認証済み経路では `handshake_failure`）。
  - server を変えない選択肢（PR の範囲）もある。その場合は README に「server は AES-GCM だけを選ぶ」と書く。実装時にどちらにするかを決めて記録する。
- 公開オプション（suite の順序・制限）は**足さない**。必要が出たら別チケットにする。

### 3.3 署名とレコード

- `signatureAlgorithmForSuite` に ChaCha の 2 suite を足す。鍵種別と suite の不一致（RSA 証明書で `0xCCA9` など）は従来どおり `unsupported_certificate`。
- `DTLS12_RECORD_EXPANSION` に `16` で足す。`builder.ts:15` のコメント（「AES-128-GCM: explicit nonce (8) + tag (16)」）を suite ごとの増分の説明に直す。`DTLS12_AEAD_OVERHEAD`（最大値 24）が変わらないこと、つまり断片の長さ・`DTLS12_MIN_DATAGRAM_SIZE`（60）・`tests/pbt/recordPacking` の前提が変わらないことを確認する。

### 3.4 webrtc（`werift`）

- コードの変更は不要の見込み（`RTCPeerConnection` は `werift-dtls` の既定リストを使う）。ただし DTLS 1.2 の client として ChaCha を提示するようになるので、ブラウザが DTLS 1.2 server のときに AES-GCM を選び続けるかを E2E で確認する（4.4）。
  - BoringSSL（Chromium）は既定で client の順序に従う。NSS（Firefox）は server の順序で選ぶので、Firefox が AES-GCM より ChaCha を優先する設定・ハードウェアでは `dtlsCipher` が ChaCha になりうる（**要確認**）。ChaCha になっても SRTP（`use_srtp` のプロファイル）と接続は変わらないので不具合ではないが、E2E の期待値と changelog の記述をそれに合わせる。

---

## 4. テスト

共通の Arrange は既存の `tests/fixture.ts`（`spawnOpensslDtls12Server` / `spawnOpensslDtls12Client`、`certPem` / `ecdsaP256CertPem` など）と `tests/utils.ts` に置く。AAA 形式で Act / Assert に日本語コメントを付け、テストを根拠にするコード箇所には既存の `// Test: <file> "<title>"` の形でリンクする。

### 4.1 ユニット
- `tests/cipher/chacha.test.ts`（新規。PR の内容を基に）
  - `createCipher(0xCCA8 / 0xCCA9)` のパラメータ（key 32 / fixed IV 12 / 明示 nonce 0 / tag 16 / 鍵交換の種別 / `name`）。
  - client → server、server → client の往復。暗号文の長さが `平文 + 16`。
  - nonce の構成: 既知の write_IV・epoch・seq から作った nonce で `node:crypto` を直接呼んだ結果と一致する（RFC 7905 の式の固定）。可能なら RFC 8439 §2.8.2 の AEAD の既知解で primitive を確かめる。
  - epoch が違う・seq が違う同じ平文は異なる暗号文になる。
  - tag・暗号文・AAD（type / version / epoch / seq）の改ざんで復号が失敗する。
  - 16 B 未満のレコードで例外の種類が決まっていて、呼び出し側で捨てられる（4.2 で接続が切れないことも見る）。
  - 同じ cipher で encrypt と decrypt を交互に呼んでも IV が壊れない（共有バッファを書き換えないこと）。
- `tests/record/builder.test.ts`「every DTLS 1.2 cipher suite has a record expansion …」が ChaCha を含めて通る（変更不要。表の追加だけ）。
- `tests/cipher/signature12.test.ts`: ChaCha の 2 suite で署名検証が通る / 鍵種別の不一致で `unsupported_certificate`。
- server の suite 選択（3.2 を採る場合）: `commitClientHello` の選択を、提示リスト（AES のみ / ChaCha のみ / 両方 / 鍵種別の合わないものだけ）× 証明書（RSA / ECDSA）の表で固定する。

### 4.2 werift 同士の E2E
- 3.2 を採る場合: ChaCha だけを提示する client を作れないので、werift 同士では AES-GCM のままであることを固定する（`dtlsCipher` 相当の `cipher.cipher.name`）。ChaCha の werift 同士の経路は、テスト用の ClientHello の差し替えでは Finished の transcript が壊れるので作らない。両ロールの ChaCha は OpenSSL で確かめる（4.3）。
- dual（`self13_dual_fallback_ch_wire.test.ts`）: CH-A と HVR の cookie 付き CH の両方が ChaCha の 2 suite を提示する。`classifyProbingServerHello` が ChaCha の 1.2 ServerHello を `dtls12`、未知の suite を `drop` にする（PR の 2 件）。
- ChaCha を交渉した接続（4.3 の OpenSSL 経路）で、不正な短いレコード・改ざんしたレコードを送っても接続が切れない（既存の AES-GCM のテストがあれば同じ形で）。

### 4.3 OpenSSL との相互運用（自動テストにする）
`tests/e2e/client_dual_openssl.test.ts` / `self12_openssl_record_recovery.test.ts` の書き方（`spawnOpensslDtls12Server(extraArgs)`、PID で停止）を流用する。新規ファイル例: `tests/e2e/openssl12_chacha.test.ts`。
- werift 1.2 client × `openssl s_server -dtls1_2 -cipher ECDHE-RSA-CHACHA20-POLY1305`（RSA 証明書）: 接続し、`0xCCA8` を交渉し、アプリデータが往復する。
- 同じく ECDSA 証明書 × `-cipher ECDHE-ECDSA-CHACHA20-POLY1305`（`0xCCA9`）。fixture に ECDSA の PEM ファイルがなければ `tests/fixture.ts` の `ecdsaP256CertPem` を一時ファイルに書くヘルパを足す。
- 相互認証（PR の動機と同じ条件）: `s_server -Verify 1`（client 証明書を要求）で、werift client の CertificateVerify が通る。
- dual client（`[1.3, 1.2]`）× ChaCha 限定の `s_server -dtls1_2`: 1.2 にフォールバックして `0xCCA8` で接続する。
- extended master secret の有無（`-no_ems` 相当が OpenSSL 3.5 で使えるか確認）。
- 3.2 を採る場合: `openssl s_client -dtls1_2 -cipher ECDHE-RSA-CHACHA20-POLY1305` × werift server（RSA / ECDSA）で接続し、`0xCCA8` / `0xCCA9` を交渉する。`-cipher` に AES-GCM と ChaCha を両方入れた場合は AES-GCM が選ばれる。
- OpenSSL の `-cipher` 名は実装時に `openssl ciphers -v` で確かめる。

### 4.4 webrtc / ブラウザ
- `packages/webrtc`: 既存の DTLS 1.2 の `getStats()` のテスト（`tests/transport/dtls.test.ts` など）に、werift 同士の DTLS 1.2 で `dtlsCipher` が `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256` のままであることを足す（未固定なら）。
- ブラウザ E2E: `npm run e2e`（Chrome、DTLS 1.2 が既定）と `cd e2e && npm run firefox:record` で、DTLS 1.2 の接続が変わらず通ることを確かめる。werift が DTLS client の方向でブラウザが選んだ suite を記録する（3.4 の要確認）。期待値を `dtlsCipher` で固定するかは、結果を見て決める（ハードウェア依存なら固定しない）。

### 4.5 property test
- DTLS 1.2 の `tests/pbt/handshake` / `tests/pbt/recordPacking` / `tests/pbt/tamper` が suite の一覧や増分を引いていないか確認し、引いていれば ChaCha が coverage に入るようにする。werift 同士では AES-GCM しか選ばれないので、レコードの暗号化・改ざんの PBT に ChaCha の cipher を直接使うバリアントを足すかを検討する（足すなら `packages/pbt/README.md` の規約と `tests/pbt/suites.ts` に従う）。
- `npm run pbt:deep --workspace packages/dtls`（DTLS 1.2 の handshake / record の変更に当たるため、`packages/dtls/AGENTS.md` の Validation）。develop で既に失敗する seed は `--baseline <develop の worktree>` で切り分ける。

---

## 5. ドキュメント

- `packages/dtls/README.md`: DTLS 1.2 で交渉する cipher suite の一覧（提示順、server の選び方、ChaCha の RFC 7905）を足す。`:72` の表（`[V1_3]` の suite）の近く、または DTLS 1.2 の節。
- `packages/webrtc/README.md:49`（`getStats()` の `dtlsCipher`）: DTLS 1.2 では交渉した suite の IANA 名（ChaCha を含む）が入ることを書く。`:573` のロードマップ「additional cipher suites」を更新する（ChaCha20-Poly1305 は対応済み、ほかは未対応など）。
- ルート `README.md:313` のロードマップも同様に更新する。
- `changelog.md`: Features に「DTLS 1.2 で ChaCha20-Poly1305（`0xCCA8` / `0xCCA9`）を交渉できる」を足す。PR 番号 `#617` と作成者のクレジットを書く。`werift` の利用者に見える変化（DTLS 1.2 client の ClientHello に 2 suite が増える。ブラウザ・werift 同士の交渉結果は AES-GCM のまま）も書く。
  - 版: `packages/webrtc/package.json` は `0.29.4`、`v0.29.4` タグはまだない（npm は 0.29.3）。v0.29.4 が未リリースなら v0.29.4 の節に足し、リリース済みなら新しい節（AGENTS.md Do 13 によりパッチ版 `0.29.5`）にする。
- JSDoc: `CipherSuite` / `CipherSuiteList`（`const.ts`）。`CipherSuite` は公開されているので `npm run doc` で再生成し、`npm run doc:check` を通す。

---

## 6. 制約・注意点

- AGENTS.md の規約:
  - erasable syntax のみ（`enum` 禁止、parameter properties 禁止）。nonce の方式は `as const` オブジェクト + 同名 union 型（`@enum`）。
  - module scope に書き換える状態を持たない（`create.ts` の既存の鍵交換オブジェクトは読み取り専用）。`moduleState.test.ts` を通す。
  - monkey-patch 禁止（`src`）。テストでの送信の差し替えは許されるが、既存のヘルパがあればそれを使う。
  - テストは AAA 形式、Act / Assert に日本語コメント、共通の Arrange は既存の fixture / utils に集約する。
  - 旧リビジョンとの比較は一時 worktree（`git worktree add --detach <tmp> <rev>`）で行う。作業中の worktree を checkout / reset / stash しない。PR のブランチを確かめるときも一時 worktree か `git show` を使う。
  - テストサーバ（`openssl s_server`）は PID で止める（既存の `close()`）。`pkill -f` を使わない。
- **既定の交渉結果を変えない**: 提示順で AES-GCM を先に置き、server は AES-GCM を優先する。werift 同士は AES-GCM のまま。
- DTLS 1.3 の cipher suite（`TLS_AES_128_GCM_SHA256` のみ）、`TLS_CHACHA20_POLY1305_SHA256`（1.3 の ChaCha）、PSK の ChaCha（`0xCCAB` / `0xCCAC`）、AES-256-GCM の 1.2 suite は**範囲外**。
- DTLS 1.2 の ChaCha のレコード番号の上限: nonce は epoch‖seq の XOR なので、既存の「seq は 2^48 − 1 を超えない」（changelog #910）がそのまま nonce の一意性を保証する。再送でレコード番号を再利用しないこと（DTLS 1.2 は再送ごとに新しい番号）を、既存のテストが ChaCha でも成り立つかで確認する。
- SRTP（`use_srtp`）の鍵の導出は cipher suite の PRF（SHA-256）を使い、ChaCha の 2 suite も SHA-256 なので変わらない。`EXTRACTOR-dtls_srtp` の値が OpenSSL と一致することを 4.3 で確かめる（`client_dual_openssl.test.ts` の SRTP のテストの ChaCha 版）。
- ブラウザが ChaCha を選ぶ可能性（3.4）は不具合ではないが、E2E の期待値をハードウェアに依存させないこと。
- 公開 API は `CipherSuite` の定数が増えるだけ。`npm run test:types --workspace import-test` を通す。

---

## 7. 完了条件

- [ ] `0xCCA8` / `0xCCA9` が `CipherSuite` / `CipherSuiteList` にあり、DTLS 1.2 専用 client、dual client（`client.ts`）、1.3 engine の CH-A が同じ `CipherSuiteList` から提示する。AES-GCM が先頭のまま。
- [ ] ChaCha の AEAD が RFC 7905 どおり（12 B の fixed IV と epoch‖seq の XOR、明示 nonce なし、16 B の tag、RFC 5246 の AAD）に実装され、共有の IV を書き換えず、多段継承や型のキャストを使っていない。
- [ ] `signatureAlgorithmForSuite`、`DTLS12_RECORD_EXPANSION`、`classifyProbingServerHello` が ChaCha に対応し、`tests/record/builder.test.ts` が通る。
- [ ] server の suite 選択の方針（3.2: AES-GCM 優先 + ChaCha へのフォールバック、または AES-GCM のみ）を決めてチケットに記録し、テストで固定している。
- [ ] OpenSSL（`s_server` / 3.2 を採るなら `s_client`）との自動テストで、RSA / ECDSA、相互認証、dual のフォールバック、SRTP の鍵の一致を含めて ChaCha で接続できる。**PR をそのまま当てた状態（またはこのチケットの変更から `signature12.ts` の対応を除いた状態）では、署名検証で失敗すること**を一時 worktree で確認し、チケットに記録している。
- [ ] werift 同士と、Chrome / Firefox の DTLS 1.2 の E2E が通り、ブラウザが選んだ suite を記録している。
- [ ] README（dtls / webrtc / ルートのロードマップ）、changelog（`#617` と作成者のクレジット）、JSDoc、生成 doc を更新している。
- [ ] 検証:
  - [ ] `cd packages/dtls && npm run type && npm test`
  - [ ] `npm run pbt:deep --workspace packages/dtls`（必要なら `--baseline`）
  - [ ] `npm run type` / `npm run test:small`
  - [ ] `npm run doc:check`、`npm run build` の後に `npm run test:types --workspace import-test`
  - [ ] `npm run e2e`、`cd e2e && npm run firefox:record`（記録を `e2e/firefox-runs/` にコミット）
  - [ ] `npm run format`
- [ ] PR #617 への返答（取り込み方針と、作り直した理由: develop の DTLS 1.2 ピア認証とレコード分割への対応）を利用者が確認できるよう、要点をチケットに残している。PR へのコメントやクローズは利用者の確認後に行う。

---

## 8. 未確定事項（実装時に決めて記録する）

1. server が ChaCha を選ぶか（3.2）。推奨は「AES-GCM 優先 + ChaCha へのフォールバック」。
2. ChaCha を `AEADCipher` の nonce 方式で扱うか、`Cipher` を直接継承する別クラスにするか（3.1）。推奨は前者。
3. Firefox（NSS）・Chrome（BoringSSL）が DTLS 1.2 server のとき、ChaCha を選ぶ条件があるか（3.4）。E2E の結果で判断する。
4. ChaCha の PBT バリアントを足すか（4.5）。
5. PR #617 の扱い（このブランチの PR で置き換えてクローズする / 作成者に rebase を依頼する）と、作成者を `Co-authored-by` に入れるか。利用者が決める。
