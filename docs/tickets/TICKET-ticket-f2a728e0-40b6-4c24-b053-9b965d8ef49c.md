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
| `src/flight/server/commitClientHello.ts:138-150` | 1.2 server の suite 選択。証明書の署名アルゴリズムで AES-GCM の 1 つを決め、client が提示していなければ `dtls cipher suite negotiation failed` | 3.2（確定）: 鍵種別ごとに AES-GCM → ChaCha の順で、client が提示した最初の suite を選ぶ |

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
- **server（`commitClientHello.ts`）→ 確定: server の優先順位で選ぶ。AES-GCM を優先し、client が AES-GCM を提示していないときだけ ChaCha を選ぶ。**（下の「server の方針の検討」を参照）
  - 選び方（`validateAndNegotiateClientHello`、`commitClientHello.ts:138-150` の置き換え）:
    1. 証明書の署名アルゴリズム（`cipher.signatureHashAlgorithm.signature`）から、その鍵種別の suite を優先順に並べる。ECDSA → `[0xC02B, 0xCCA9]`、RSA → `[0xC02F, 0xCCA8]`。
    2. その順で、client の `cipherSuites` にある最初の suite を選ぶ。**client の提示順は見ない**（現在の動作と同じ。server の優先順位で決める）。
    3. どれもなければ従来どおり `dtls cipher suite negotiation failed`（ICE の認証済み経路では `handshake_failure`、`server.ts:441-465`）。鍵種別の合わない suite（ECDSA 証明書に対する `0xCCA8` など）は選ばない。
  - 鍵種別ごとの表は `const.ts` か `commitClientHello.ts` に読み取り専用の定数（`Object.freeze` / `as const`）として置き、`signatureAlgorithmForSuite`（client の検証）と同じ対応を使う。可能なら「suite → 鍵種別」の表を 1 つにして、server の選択と client の検証の両方から引く（対応がずれないように）。
  - 動作の変化: **今まで接続できていた組み合わせの交渉結果は変わらない**。AES-GCM を提示する client には、今までどおり同じ AES-GCM を選ぶ。変わるのは、今まで `negotiation failed` で失敗していた「鍵種別に合う ChaCha は提示し、AES-GCM は提示しない client」だけで、それが接続できるようになる。
  - 呼び出し経路: DTLS 1.2 の server（1.2 専用、および dual server が 1.2 を選んだ場合）はどちらも `server.ts:441` の `commitClientHelloToAssociation` → `validateAndNegotiateClientHello` を通るので、変更はこの 1 か所で済む。DTLS 1.3 の engine の suite 検査（`engine/v1_3/flight/server/flight4.ts:143`、`0x1301` の有無）は変えない。
  - server が ChaCha を選んだ後の処理は suite に依存しない: ServerKeyExchange の署名は証明書の鍵で作り、鍵は `flight6.ts:357` の `createCipher(cipher.cipherSuite)` で作る。`createCipher` に ChaCha の case があれば足りる。
- ~~公開オプション（suite の順序・制限）は**足さない**。必要が出たら別チケットにする。~~ → **追加要件（11 章）で足した**: ブラウザと ChaCha20-Poly1305 で通信するには werift 側で suite を絞るしかないため、`Options.cipherSuites`（`werift-dtls`）と `PeerConfig.dtls.cipherSuites`（`werift`）を追加した。省略時の動作（上記の提示順と server の優先順位）は変えていない。

#### server の方針の検討（未確定事項 1 の解消）

| 案 | 内容 | 既存の交渉結果 | ChaCha だけを提示する client | テスト | 判断 |
| --- | --- | --- | --- | --- | --- |
| A | server は AES-GCM だけを選ぶ（PR の範囲） | 不変 | 接続できない | client 側だけ | 採らない |
| **B** | **server の優先順位: AES-GCM → ChaCha（鍵種別ごと）** | **不変** | **接続できる** | **両ロールを OpenSSL で自動テスト** | **採用** |
| C | client の提示順に従う（BoringSSL の既定と同じ） | **変わりうる** | 接続できる | 両ロール | 採らない |

- **B を採る理由**
  1. 案 A に比べて、今まで成功していた交渉の結果を変えずに、失敗していたケースだけを救う。werift 同士・ブラウザとの接続は AES-GCM のまま。
  2. werift は client として ChaCha を提示するようになる。server だけ ChaCha を受け付けないと、werift の 2 つのロールで対応する suite が食い違う。README に「client は提示するが server は選ばない」と例外を書くことになる。
  3. PR の動機（mbedTLS 系の組み込み機器）は werift が client の場合だが、同じ種類の機器が DTLS client になる構成（機器から werift の server へつなぐ）もある。
  4. `validateAndNegotiateClientHello` は association を書き換えない純粋な関数（`commitClientHello.ts:37-41` の JSDoc）なので、ClientHello を組み立てるだけの表駆動のユニットテストで選択を固定できる。両ロールの実際の ChaCha の経路は OpenSSL `s_client -cipher` で自動テストできる。werift 同士では ChaCha だけの ClientHello を作れない（Finished の transcript が壊れる）ので、案 A では server 側の ChaCha の経路を werift でテストする手段がない。
- **C を採らない理由**: 現在の werift server は client の提示順を見ずに、証明書の鍵種別で suite を決めている。client の提示順に従うと、ChaCha を先に提示する client との交渉結果が AES-GCM から ChaCha に変わる。例えば BoringSSL の client は、AES のハードウェア支援がない環境（一部の ARM 端末）で ChaCha を先に並べる（BoringSSL の既定の cipher の並べ方からの推論。実機では未確認）。これは「既定の交渉結果を変えない」（6）に反し、動作がハードウェアに依存する。client の提示順に従う動作が必要になれば、公開オプションと合わせて別チケットで扱う。
- **影響を受ける既存テスト（確認済み）**: `tests/e2e/self12_peer_auth_signature.test.ts`「a cookie-validated ClientHello without a common parameter fails with handshake_failure on an authenticated path」は SRTP プロファイルの不一致を使うので、B の影響を受けない。`self13_cipher_and_legacy.test.ts` の「0x1301 を含まない 1.3 ClientHello」は DTLS 1.3 の engine の検査なので影響を受けない。suite の不一致で失敗することを前提にした DTLS 1.2 の既存テストがあれば、実装時に `tests/` を `negotiation failed` / `_49195` / `_49199` で検索して確かめる。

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
- server の suite 選択（3.2 の確定方針。新規 `tests/handshake/server_cipher_suite.test.ts` など）: `validateAndNegotiateClientHello` に ClientHello を渡し、選ばれた suite（または `negotiation failed`）を、証明書（RSA / ECDSA）× 提示リストの表で固定する。共通の Arrange（ClientHello の組み立て）は既存の `tests/utils.ts:740` の `createTestDtls12ClientHello` に、提示する suite を渡せる省略可能な引数（既定は今の `[0xc02f]`）を足して使う。証明書の鍵種別は `CipherContext` の `signatureHashAlgorithm` で切り替える。

  | 提示リスト（client の順） | ECDSA 証明書 | RSA 証明書 |
  | --- | --- | --- |
  | werift の既定 `[C02B, C02F, CCA9, CCA8]` | `C02B` | `C02F` |
  | ChaCha が先 `[CCA9, CCA8, C02B, C02F]` | `C02B`（client の順は見ない） | `C02F` |
  | ChaCha だけ `[CCA9, CCA8]` | `CCA9` | `CCA8` |
  | 鍵種別の合わない ChaCha だけ（ECDSA に `[CCA8]`、RSA に `[CCA9]`） | 失敗 | 失敗 |
  | 鍵種別の合わない AES-GCM と合う ChaCha（ECDSA に `[C02F, CCA9]`） | `CCA9` | — |
  | 未知の suite だけ | 失敗 | 失敗 |

  - 変更前の HEAD では「ChaCha だけ」の行が失敗する（ほかの行は同じ結果）ことを一時 worktree で確かめ、既存の交渉結果が変わらないことの根拠としてチケットに記録する。

### 4.2 werift 同士の E2E
- werift 同士では AES-GCM のままであることを、RSA / ECDSA の両方の証明書で固定する（`cipher.cipher.name`）。werift の client は ChaCha だけの ClientHello を作れず、テスト用に ClientHello を書き換えると Finished の transcript が壊れるので、werift 同士の ChaCha の経路は作らない。server が ChaCha を選ぶ経路は 4.1 の表と 4.3 の OpenSSL `s_client` で確かめる。
- dual（`self13_dual_fallback_ch_wire.test.ts`）: CH-A と HVR の cookie 付き CH の両方が ChaCha の 2 suite を提示する。`classifyProbingServerHello` が ChaCha の 1.2 ServerHello を `dtls12`、未知の suite を `drop` にする（PR の 2 件）。
- ChaCha を交渉した接続（4.3 の OpenSSL 経路）で、不正な短いレコード・改ざんしたレコードを送っても接続が切れない（既存の AES-GCM のテストがあれば同じ形で）。

### 4.3 OpenSSL との相互運用（自動テストにする）
`tests/e2e/client_dual_openssl.test.ts` / `self12_openssl_record_recovery.test.ts` の書き方（`spawnOpensslDtls12Server(extraArgs)`、PID で停止）を流用する。新規ファイル例: `tests/e2e/openssl12_chacha.test.ts`。
- werift 1.2 client × `openssl s_server -dtls1_2 -cipher ECDHE-RSA-CHACHA20-POLY1305`（RSA 証明書）: 接続し、`0xCCA8` を交渉し、アプリデータが往復する。
- 同じく ECDSA 証明書 × `-cipher ECDHE-ECDSA-CHACHA20-POLY1305`（`0xCCA9`）。fixture に ECDSA の PEM ファイルがなければ `tests/fixture.ts` の `ecdsaP256CertPem` を一時ファイルに書くヘルパを足す。
- 相互認証（PR の動機と同じ条件）: `s_server -Verify 1`（client 証明書を要求）で、werift client の CertificateVerify が通る。
- dual client（`[1.3, 1.2]`）× ChaCha 限定の `s_server -dtls1_2`: 1.2 にフォールバックして `0xCCA8` で接続する。
- extended master secret の有無（`-no_ems` 相当が OpenSSL 3.5 で使えるか確認）。
- `openssl s_client -dtls1_2 -cipher ECDHE-RSA-CHACHA20-POLY1305` × werift 1.2 server（RSA 証明書）で接続し `0xCCA8`、`-cipher ECDHE-ECDSA-CHACHA20-POLY1305` × ECDSA 証明書で `0xCCA9` を交渉する（既存の `spawnOpensslDtls12Client(port, extraArgs)` を使う）。werift server の `certificateRequest: true` で `s_client -cert/-key` を渡し、相互認証も確かめる。
- `s_client -cipher 'ECDHE-RSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256'`（ChaCha を先に並べる）× werift server では、server の優先順位で `0xC02F` が選ばれる（client の提示順に従わないことの固定）。
- dual server（`[V1_3, V1_2]`）× ChaCha 限定の `s_client -dtls1_2`: 1.2 で `0xCCA8` を交渉する（`client_dual_openssl.test.ts` の「openssl -dtls1_2 client connects to werift [1.3,1.2] server」の ChaCha 版）。
- OpenSSL の `-cipher` 名は実装時に `openssl ciphers -v` で確かめる。

### 4.4 webrtc / ブラウザ
- `packages/webrtc`: 既存の DTLS 1.2 の `getStats()` のテスト（`tests/transport/dtls.test.ts` など）に、werift 同士の DTLS 1.2 で `dtlsCipher` が `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256` のままであることを足す（未固定なら）。
- ブラウザ E2E: `npm run e2e`（Chrome、DTLS 1.2 が既定）と `cd e2e && npm run firefox:record` で、DTLS 1.2 の接続が変わらず通ることを確かめる。werift が DTLS client の方向でブラウザが選んだ suite を記録する（3.4 の要確認）。期待値を `dtlsCipher` で固定するかは、結果を見て決める（ハードウェア依存なら固定しない）。

- **追加要件（11 章）**: Chrome / Firefox で、werift の `dtls.cipherSuites` を ChaCha20-Poly1305 だけにしたとき、werift の両ロールで ChaCha20-Poly1305 になり、DataChannel とメディア（SRTP）が通信できることを確かめる E2E（`e2e/tests/datachannel/dtls12Cipher.test.ts`、`e2e/tests/mediachannel/dtls12ChaCha.test.ts`）。

### 4.5 property test
- DTLS 1.2 の `tests/pbt/handshake` / `tests/pbt/recordPacking` / `tests/pbt/tamper` が suite の一覧や増分を引いていないか確認し、引いていれば ChaCha が coverage に入るようにする。werift 同士では AES-GCM しか選ばれないので、レコードの暗号化・改ざんの PBT に ChaCha の cipher を直接使うバリアントを足すかを検討する（足すなら `packages/pbt/README.md` の規約と `tests/pbt/suites.ts` に従う）。
- `npm run pbt:deep --workspace packages/dtls`（DTLS 1.2 の handshake / record の変更に当たるため、`packages/dtls/AGENTS.md` の Validation）。develop で既に失敗する seed は `--baseline <develop の worktree>` で切り分ける。

---

## 5. ドキュメント

- `packages/dtls/README.md`: DTLS 1.2 で交渉する cipher suite の一覧（client の提示順、ChaCha の RFC 7905）と server の選び方（証明書の鍵種別ごとに AES-128-GCM → ChaCha20-Poly1305 の順で、client が提示した最初の suite。client の提示順は見ない。どれもなければ `handshake_failure` など、既存の `:218` の記述）を足す。`:72` の表（`[V1_3]` の suite）の近く、または DTLS 1.2 の節。
- `packages/webrtc/README.md:49`（`getStats()` の `dtlsCipher`）: DTLS 1.2 では交渉した suite の IANA 名（ChaCha を含む）が入ることを書く。`:573` のロードマップ「additional cipher suites」を更新する（ChaCha20-Poly1305 は対応済み、ほかは未対応など）。
- ルート `README.md:313` のロードマップも同様に更新する。
- `changelog.md`: Features に「DTLS 1.2 で ChaCha20-Poly1305（`0xCCA8` / `0xCCA9`）を交渉できる」を足す。PR 番号 `#617` と作成者のクレジットを書く。`werift` の利用者に見える変化（DTLS 1.2 client の ClientHello に 2 suite が増える。DTLS 1.2 server は AES-GCM を提示しない client に ChaCha を選ぶ。AES-GCM を提示する相手との交渉結果は変わらず、ブラウザ・werift 同士は AES-GCM のまま）も書く。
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
- 公開 API は `CipherSuite` の定数が増えるだけ。`npm run test:types --workspace import-test` を通す。（追加要件で `Options.cipherSuites` / `PeerConfig.dtls.cipherSuites` が増えた。11 章）

---

## 7. 完了条件

- [x] `0xCCA8` / `0xCCA9` が `CipherSuite` / `CipherSuiteList` にあり、DTLS 1.2 専用 client、dual client（`client.ts`）、1.3 engine の CH-A が同じ `CipherSuiteList` から提示する。AES-GCM が先頭のまま。
- [x] ChaCha の AEAD が RFC 7905 どおり（12 B の fixed IV と epoch‖seq の XOR、明示 nonce なし、16 B の tag、RFC 5246 の AAD）に実装され、共有の IV を書き換えず、多段継承や型のキャストを使っていない。
- [x] `signatureAlgorithmForSuite`、`DTLS12_RECORD_EXPANSION`、`classifyProbingServerHello` が ChaCha に対応し、`tests/record/builder.test.ts` が通る。
- [x] DTLS 1.2 server が、証明書の鍵種別ごとに AES-GCM → ChaCha の順（server の優先順位）で suite を選ぶ。4.1 の表のユニットテストで固定し、変更前は「ChaCha だけ」の行だけが失敗する（ほかの行は結果が同じ）ことを一時 worktree で確かめて記録している。（9.2: 失敗は「ChaCha だけ」2 行と「鍵種別の合わない AES-GCM と合う ChaCha」2 行の計 4 行。どちらも変更前は `negotiation failed` のケース）
- [x] OpenSSL との自動テストで、werift client × `s_server`、werift server × `s_client` の両ロールで、RSA / ECDSA、相互認証、dual、SRTP の鍵の一致を含めて ChaCha で接続できる。ChaCha を先に並べる `s_client` に対して werift server が AES-GCM を選ぶ。**PR をそのまま当てた状態（またはこのチケットの変更から `signature12.ts` の対応を除いた状態）では、署名検証で失敗すること**を一時 worktree で確認し、チケットに記録している。
- [x] werift 同士と、Chrome / Firefox の DTLS 1.2 の E2E が通り、ブラウザが選んだ suite を記録している。
- [x] README（dtls / webrtc / ルートのロードマップ）、changelog（`#617` と作成者のクレジット）、JSDoc、生成 doc を更新している。
- [x] 検証:
  - [x] `cd packages/dtls && npm run type && npm test`
  - [x] `npm run pbt:deep --workspace packages/dtls`（必要なら `--baseline`）
  - [x] `npm run type` / `npm run test:small`（`test:small` は `packages/webrtc` の `sped.test.ts` 1 件が変更前の HEAD でも 3/3 で失敗する既存の失敗。9.5）
  - [x] `npm run doc:check`（コミット後の HEAD `b55933808` で exit 0）、`npm run build` の後に `npm run test:types --workspace import-test`
  - [x] `npm run e2e`、`cd e2e && npm run firefox:record`（記録を `e2e/firefox-runs/` にコミット。9.7 / 9.8）
  - [x] `npm run format`
- [x] **追加要件（11 章）**: ブラウザ E2E で、werift と Chrome / Firefox が DTLS 1.2 の ChaCha20-Poly1305 で DataChannel / メディアを通信できることを、werift の両ロールについて確認するテストを実装し、通過を確認している。
  - [x] ブラウザと ChaCha を交渉させる手段（`Options.cipherSuites` / `PeerConfig.dtls.cipherSuites`）を追加し、dtls / webrtc のテスト、README、changelog、生成 doc を更新している。
  - [x] `npm run e2e`（Chrome）と Firefox の全 suite（`firefox:ci`、記録はリポジトリ外）が通る。
  - [x] Firefox の記録（`npm run firefox:record`）を、この変更をコミットしたクリーンな HEAD で作り直してコミットする（11.5: `69d7d2226` で 78 passed / 9 skipped、`e2e/firefox-runs/20261212T010838Z-69d7d2226.json`）
- [x] PR #617 への返答（取り込み方針と、作り直した理由: develop の DTLS 1.2 ピア認証とレコード分割への対応）を利用者が確認できるよう、要点をチケットに残している。PR へのコメントやクローズは利用者の確認後に行う。（9.6。PR への投稿・クローズと `Co-authored-by` は未実施で、利用者の判断待ち）

---

## 8. 未確定事項（実装時に決めて記録する）

1. ~~server が ChaCha を選ぶか~~ → **解消**（3.2）: 選ぶ。server の優先順位（鍵種別ごとに AES-GCM → ChaCha）で決め、client の提示順は見ない。今まで成功していた交渉の結果は変わらず、ChaCha だけを提示する client が接続できるようになる。案 A（AES-GCM のみ）と案 C（client の提示順に従う）は採らない。
2. ~~ChaCha を `AEADCipher` の nonce 方式で扱うか、別クラスにするか~~ → **解消**（9.1）: `AEADCipher` に `nonceScheme`（`AeadNonceScheme`: `explicit` / `xor`）を持たせ、同じクラスで扱う。サブクラスは作らない。
3. ~~Firefox（NSS）・Chrome（BoringSSL）が DTLS 1.2 server のとき ChaCha を選ぶ条件があるか~~ → **Chromium は解消**（9.5）: Chromium 158 は werift client（AES-GCM を先に提示）に対して AES-128-GCM を選ぶ。`e2e/tests/dtls/fixture.ts` の DTLS 1.2 で両端の `dtlsCipher` が一致し AES-128-GCM であることを固定した（Chromium は client の提示順で選ぶので、ハードウェアに依存しない）。**Firefox も解消**（9.7）: Firefox 159（NSS、server の優先順位）は werift client（ChaCha も提示）に `0xC02B`（`TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256`）を選ぶ。`e2e/tests/datachannel/dtls12Cipher.test.ts` で Chrome / Firefox の両方、werift の両ロールについて AES-128-GCM を固定した。
4. ~~ChaCha の PBT バリアントを足すか~~ → **解消**（9.4）: 足した。`tests/pbt/recordAead`（`CipherSuiteList` の全 suite のレコード保護の property）を `tests/pbt/suites.ts` に登録。
5. PR #617 の扱い（このブランチの PR で置き換えてクローズする / 作成者に rebase を依頼する）と、作成者を `Co-authored-by` に入れるか。利用者が決める。

---

## 9. 実装記録（2026-12-07、基準 `49ae6a01c`）

### 9.1 変更の要点
- `src/cipher/const.ts`: `CipherSuite` に `TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392`（`0xCCA8`）と `TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393`（`0xCCA9`）。`CipherSuiteList` = `[C02B, C02F, CCA9, CCA8]`。
- `src/cipher/dtls12Suites.ts`（新規、`index.ts` からは公開しない）: suite → 署名アルゴリズムの表 `Dtls12CipherSuiteSignature`（読み取り専用）と、server の優先順位 `dtls12ServerCipherSuitePreference(signature)`（`CipherSuiteList` を鍵種別で絞る = AES-GCM → ChaCha）。client の SKE 検証（`signature12.ts` の `signatureAlgorithmForSuite`）と server の選択（`commitClientHello.ts`）が同じ表を引く。
- `src/cipher/suites/aead.ts`: `AeadNonceScheme`（`as const` + 同名 union、`@enum`）と `nonceScheme`。`xor` は `xorNonce()` で毎回新しいバッファを作る（`write_IV` を書き換えない）。復号は `nonceExplicitLength + authTagLength` 未満の record を復号前に `AEAD record too short` で拒否（AES-GCM も同じ。従来も例外だったので呼び出し側の扱いは同じ）。`blockAlgorithm` は `CipherGCMTypes | CipherChaCha20Poly1305Types`（`abstract.ts`）、`node:crypto` のオーバーロードは小さな関数で分岐し、キャストしない。
- `src/cipher/create.ts`: `createChaCha20Poly1305Cipher`（key 32 / fixed IV 12 / 明示 nonce 0 / tag 16 / sha256）と `createCipher` の 2 case。PSK の ChaCha は足さない。
- `src/record/builder.ts`: `DTLS12_RECORD_EXPANSION` に ChaCha = 16。最大値 24 は不変（断片長・最小 mtu 不変）。
- `src/client.ts`（dual の CH と `classifyProbingServerHello`）、`src/engine/v1_3/flight/client/flight1.ts`（CH-A）: `CipherSuiteList` に統一。

### 9.2 変更前との比較（一時 worktree）
- 変更前の HEAD（`49ae6a01c`）に `tests/handshake/server_cipher_suite.test.ts`（suite 値は数値の直書きに置換）と `tests/utils.ts` だけを入れて実行: **14 件中 4 件が失敗、10 件は同じ結果**。失敗したのは「ChaCha だけ」（ECDSA `[CCA9, CCA8]`→CCA9、RSA→CCA8）と「鍵種別の合わない AES-GCM と合う ChaCha」（ECDSA `[C02F, CCA9]`→CCA9、RSA `[C02B, CCA8]`→CCA8）。どちらも「鍵種別に合う AES-GCM を提示しない client」で、変更前は `dtls cipher suite negotiation failed`。既定リスト・ChaCha が先のリスト（→ AES-GCM）と、失敗の 6 行は変更前と同じ。
- このチケットの変更から `signature12.ts` の対応だけを戻した worktree で `tests/e2e/openssl12_chacha.test.ts` を実行: **werift client 側の 5 件がすべて失敗**（`HandshakeVerificationError: ServerKeyExchange: unsupported cipher suite 52392`、`illegal_parameter`）。werift server 側の 5 件は通る（server は SKE を検証しない）。PR #617 をそのまま当てた状態と同じ失敗で、PR の手動の相互運用確認が #910 以前の結果であることの根拠。

### 9.3 OpenSSL（コンテナ内は OpenSSL 3.0.13）
- `tests/e2e/openssl12_chacha.test.ts`（10 件、すべて通過）: werift client × `s_server -cipher ECDHE-RSA/ECDSA-CHACHA20-POLY1305`（両方向のアプリデータ、`EXTRACTOR-dtls_srtp` 60 B の一致）、`-Verify 1` の相互認証、dual client の 1.2 fallback、短い record と改ざん record の破棄（`decrypt` が 2 回例外、次の正しい record は届き、`onError` なし）、`s_client` × werift server（RSA→CCA8 / ECDSA→CCA9、SRTP 鍵の一致、`certificateRequest: true` + `-cert/-key`、ChaCha を先に並べた `s_client` には `C02F`、dual server）。
- EMS なし（`-no_ems`）は OpenSSL 3.0.13 の `s_server` / `s_client` にオプションがないため未確認。

### 9.4 その他のテスト
- `tests/cipher/chacha.test.ts`: RFC 8439 §2.8.2 の AEAD 既知解、`createCipher` のパラメータ、RFC 7905 の nonce 式（`node:crypto` 直呼びと一致、seq 2^48−1 を含む）、往復、epoch/seq で暗号文が変わる、tag・暗号文・AAD（type/version/epoch/seq）の改ざん、16 B 未満、空の平文、送受信を交互にしても `write_IV` 不変。
- `tests/handshake/server_cipher_suite.test.ts`: 4.1 の表（14 行）。
- `tests/cipher/signature12.test.ts`: ChaCha の 2 suite の SKE 検証と鍵種別不一致（`unsupported_certificate`）。
- `tests/e2e/self13_dual_fallback_ch_wire.test.ts`: CH-A / cookie 付き CH の suite が `[0x1301, ...CipherSuiteList]`、`classifyProbingServerHello` が 4 suite を `dtls12`、`0x009c` / `0xccab` を `drop`。
- `tests/e2e/self12_cipher_suite.test.ts`: werift 同士（RSA / ECDSA、dual server × 1.2 client）は AES-128-GCM。
- `tests/pbt/recordAead`: 全 suite のレコード保護（往復・増分・改ざん・切り詰め・ChaCha の `write_IV` 不変）。2000 seeds で通過。
- `packages/webrtc/tests/transport/dtls.test.ts`: werift 同士の DTLS 1.2 の `dtlsCipher` が両端 `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256`。

### 9.5 検証結果
- `cd packages/dtls && npm run type && npm test`: 157 files / 2024 tests 通過。
- `npm run pbt:deep --workspace packages/dtls`: 全 8 suite（`recordAead` を含む）0 failed。
- `npm run type`: エラーなし。`npm run format`: 無関係な差分なし。
- `npm run test:small`: `packages/webrtc` の `tests/integrate/sped.test.ts`「large certificate の multi-record flight を B→A に並べ替えても handshake が完了する」1 件だけ失敗。**変更前の HEAD（一時 worktree、webrtc は dtls を相対パスで import するので変更前の dtls）でも 3/3 回失敗**するため、このチケットとは無関係の既存の失敗。ほかの workspace（`import-test` の tarball の型検査 `[types:*] 0 errors` を含む）は通過。
- `npm run e2e`（Chrome、`PLAYWRIGHT_BROWSERS_PATH` を専用ディレクトリに）: Chrome suite 81 件、DTLS suite 41 件すべて通過。DTLS 1.2 の `dtlsCipher` の検査を足した後に DTLS suite（`node run-dtls-ci.js silent`）を再実行し 41 件通過（「DTLS 1.2 baseline」の Chromium offerer / werift offerer の両方向）。
- Firefox: 作業ツリーが未コミットのため、リポジトリに記録を残さない `npm run firefox:ci`（`FIREFOX_RECORDS_DIR=/tmp/...`）で実行し、72 passed / 9 skipped（既存の tagged skip）。`e2e/firefox-runs/` への記録のコミットは、コミット後のクリーンな HEAD で `npm run firefox:record` を実行して行う（未実施）。
- `npm run doc`: `doc/variables/CipherSuite.md` / `CipherSuiteList.md`、README 由来の `doc/README.md` / `doc/_media/README.md` を再生成。2 回生成して同じ内容であることを確認（`doc:check` はコミット前の差分で失敗するため）。

### 9.6 PR #617 への返答の要点（利用者の確認後に投稿）
- 意図（DTLS 1.2 で `0xCCA8` / `0xCCA9` を交渉）は取り込む。ただし PR のベース以降に develop に入った DTLS 1.2 のピア認証（#910: ServerKeyExchange の署名検証が suite から鍵種別を引く）とレコード分割（suite ごとの増分の表）に対応が必要で、PR をそのまま当てると ChaCha を選んだ server との接続が `ServerKeyExchange: unsupported cipher suite`（illegal_parameter）で失敗するため、現在の構造に合わせて作り直した。
- 作り直した点: ChaCha を `AEADCipher` の nonce 方式として実装（多段継承・`as CipherCCMTypes` のキャストをなくし、短い record を復号前に拒否）、server も ChaCha を選べるようにした（AES-GCM 優先、client の提示順は見ない）、OpenSSL との相互運用を両ロールで自動テスト化。
- 未決: PR #617 をこのブランチの PR で置き換えてクローズするか、作成者を `Co-authored-by` に入れるか（コミット時に利用者に確認）。changelog には `#617, contributed by seidnerj` と記載済み。

### 9.7 レビュー指摘への対応（1 回目）
- **Firefox が選ぶ suite**: `e2e/tests/datachannel/dtls12Cipher.test.ts`（新規、Chrome suite と Firefox job の両方で実行）で、werift を DTLS 1.2 だけにした DataChannel を両方向に開き、werift の `getStats()` の `dtlsCipher` を検査する。
  - werift が DTLS client（ブラウザが server）: Chromium（client の提示順）、Firefox 159（NSS、server の優先順位）とも `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256`（`0xC02B`）。ブラウザの証明書は ECDSA。
  - werift が DTLS server: werift の優先順位で AES-128-GCM。e2e server の証明書は `DtlsKeysContext` が RSA / ECDSA をランダムに選ぶので、`TLS_ECDHE_(ECDSA|RSA)_WITH_AES_128_GCM_SHA256` で検査する（初回の Chrome 実行では RSA の `0xC02F` だった）。
  - どちらの期待値も AES のハードウェア支援に依存しない（Chromium は werift の提示順、NSS は自身の順で AES-128-GCM が先）。
  - 共通の Arrange（DataChannel を開いて werift の stats を返す）は `e2e/tests/fixture.ts` の `openWeriftDtlsDataChannel` に置いた。
  - 実行: Firefox は `firefox:ci -- <file>`（記録はリポジトリ外）で 2 件通過、Chrome は対象ファイルだけ 2 回実行して 2 件通過。
- **Firefox の記録**: 変更をコミットしたクリーンな HEAD で `cd e2e && npm run firefox:record`（全 suite、引数なし）を実行し、`e2e/firefox-runs/` の記録をコミットする（結果は 9.8）。
- **共通の Arrange（nit）**: `openssl12_chacha.test.ts` の Arrange ヘルパを `tests/utils.ts` に移した（`TestCleanups` / `runTestCleanups`、`opensslPemFiles`、`arrangeOpensslDtls12Server`、`arrangeDtls12KeyClient`、`arrangeDtls12KeyServer`、`waitForDtlsConnect`、`nextDtlsAppData`、`opensslKeyingMaterial`）。`certificateOptions` を使うので、循環 import を避けて `fixture.ts` ではなく `utils.ts` に置いた。ChaCha の unit test と `recordAead` の PBT は `initializedDtls12Cipher`（`tests/utils.ts`）で cipher を組み立てる。
- **小さい mtu と ClientHello（既存の問題）**: `packages/dtls/README.md` の mtu の節が、DTLS 1.2 の ClientHello は分割せず、`mtu` が ClientHello より小さいと 1 datagram が `mtu` を超えることをすでに説明している。最小 mtu の検査に ClientHello を含めるかは別チケットで扱う（このチケットでは 4 B 増えるだけで、既定の 1200 では影響なし）。

### 9.8 Firefox の記録（全 suite）
- クリーンな HEAD `fa646ce91`（9.7 の変更をコミット済み）で `cd e2e && npm run firefox:record`（引数なし）: **74 passed / 0 failed / 9 skipped（29 files）**、Firefox 159.0 / Playwright 1.65.2。記録 `e2e/firefox-runs/20261207T013355Z-fa646ce91.json` をコミットした（`dtls12Cipher.test.ts` の 2 件を含む。古い記録 1 件はランナーの prune で削除）。
- 同じ変更での Chrome: `npm run e2e` で Chrome suite 83 件（新しい 2 件を含む）、DTLS suite 41 件すべて通過。`packages/dtls` の `npm test` は 2030 件通過。

---

## 10. 受け入れテスト

`packages/dtls/tests/cipher/acceptance.test.ts`（149 行、5 件、1 回あたり約 0.3 秒）。レビュアーはこのファイルと実行結果だけで目的の達成を確認できる。

- **Before → After**: ChaCha20-Poly1305 だけを受け付ける DTLS 1.2 の相手は、werift のどちらのロールとも接続できなかった。今は `0xCCA8`（RSA）/ `0xCCA9`（ECDSA）で接続し、データが両方向に届き、SRTP の鍵（`EXTRACTOR-dtls_srtp`）が一致する。AES-128-GCM を提示する相手は今までどおり AES-128-GCM。
- **実部品**: ローカルの `openssl s_server` / `s_client`（`-cipher` で ChaCha に限定、相互認証つき）と実 UDP ソケット。外部ネットワークは使わない。共通の準備処理は既存の `tests/utils.ts` / `tests/fixture.ts` のヘルパだけで足り、追加していない。

| テスト | 確認すること |
| --- | --- |
| `(rsa\|ec) 1章: werift client が ChaCha だけの server（相互認証）と … で接続しデータが往復する` | werift client × `s_server -cipher <ChaCha> -Verify 1`: suite、両方向のデータ、SRTP 鍵の一致 |
| `(rsa\|ec) 1章 / 3.2: ChaCha だけを提示する client が werift server と … で接続しデータが往復する` | `s_client -cipher <ChaCha> -cert/-key` × werift server（`certificateRequest: true`）: 同上 |
| `1章 / 6章: AES-128-GCM を提示する相手とは今までどおり AES-128-GCM` | werift 同士、ChaCha を先に並べた `s_client` × werift server が `0xC02F` |

### 10.1 安定性と検出力
- 10 回連続で 5/5 通過（`--retry=0`）。
- 1 か所ずつ `src` を壊して実行（スクリプトで書き換え、`finally` で復元。実行後 `git status` で `src` に差分なし）:

| 壊した箇所 | 落ちた件 |
| --- | --- |
| M1 `CipherSuiteList` から ChaCha を外す（client が提示しない） | client 2 件、server 2 件 |
| M2 `signatureAlgorithmForSuite` が ChaCha を知らない（PR #617 をそのまま当てた状態） | client 2 件 |
| M3 server が AES-GCM しか選ばない（3.2 の案 A） | server 2 件 |
| M4 server が client の提示順で選ぶ（3.2 の案 C） | 「今までどおり AES-128-GCM」1 件 |
| M5 nonce に sequence_number を XOR しない | client 2 件、server 2 件 |
| M6 ChaCha に RFC 5288 の明示 nonce 方式を使う | client 2 件、server 2 件 |

- 変更前のリビジョン `49ae6a01c`（一時 worktree、テストと `tests/utils.ts` / `tests/fixture.ts` だけをコピー）: ChaCha の 4 件が `handshake_failure` で失敗し、「今までどおり AES-128-GCM」の 1 件は通過する（既定の交渉結果が変わっていないことの裏付け）。
- 仕様との食い違いはなく、Assert は緩めていない。`cd packages/dtls && npm run type && npm test`: 162 files / 2474 tests 通過。

---

## 11. 追加要件: ブラウザ E2E で ChaCha20-Poly1305 の DataChannel / メディアを確認する（2026-12-11）

> 要件（利用者）: 「ブラウザ E2E テストで ChaCha20 で datachannel / mediachannel で通信できることを確認するテストを実装して動作確認して問題があれば修正してください」
> 基準: HEAD `ba053d97c`（親ブランチ `ticket/78bd32d4…` のマージ後）。変更は未コミット。

### 11.1 見つかった問題と原因
- 既存の実装では、**ブラウザと werift が ChaCha20-Poly1305 を交渉することがなかった**。ブラウザは必ず AES-128-GCM も提示・受理し、9.7 のとおり:
  - werift が DTLS server: werift は自分の優先順位（AES-GCM が先）で選ぶので AES-128-GCM。
  - werift が DTLS client: werift の提示順は AES-GCM が先。Chromium は client の提示順に従い、Firefox（NSS）は自分の優先順位（AES-GCM が先）で選ぶので、どちらも AES-128-GCM。
  - ブラウザ側で AES-GCM を外す設定もない（Chromium にフラグはなく、Firefox の WebRTC の DTLS は自分の suite のリストを明示的に設定する）。
- そのため、要件のテストを書くには werift 側で DTLS 1.2 の suite を指定できる必要があった。3.2 の「公開オプションは足さない」は、この要件で見直した。

### 11.2 修正（公開 API の追加）
- **`werift-dtls` `Options.cipherSuites?: readonly CipherSuites[]`**（`src/socket.ts`）: DTLS 1.2 の suite と優先順位。省略時は `CipherSuiteList`（従来どおり）。
  - 検査（`assertDtls12CipherSuitesOption`、`src/cipher/dtls12Suites.ts`）: 空の配列、`CipherSuiteList` にない値（TLS 1.3 の `0x1301` を含む）、重複は constructor で `TypeError`。
  - client: 1.2 専用の ClientHello（`flight/client/flight1.ts`）、dual の ClientHello（`client.ts`）、DTLS 1.3 engine の dual の最初の ClientHello（`engine/v1_3/flight/client/flight1.ts`、`Dtls13Options.dtls12CipherSuites` で受け渡す）が、このリストをこの順で提示する。dual の ServerHello 判定もこのリストで行う。
  - client: **ServerHello が提示していない suite を選んだら `illegal_parameter` で止める**（RFC 5246 §7.4.1.3、`flight5.ts` の `verifyServerFlight`）。既定のリストでは、従来も提示外の suite は後段で失敗していたので、既定の動作は変わらない。リストを絞ったときに、絞った suite 以外で接続しないための検査。
  - server: このリストのうち証明書の鍵種別に合う suite を、この順で、client が提示した最初のものを選ぶ（`dtls12ServerCipherSuitePreference` に `configured` を追加）。
  - DTLS 1.3 には影響しない。
- **`werift` `PeerConfig.dtls.cipherSuites`**（`src/api/peerConfig.ts`）: 上の Options に渡す（`DtlsTransportConfig.cipherSuites` → `dtlsSocketOptions`。SPED 経路も同じ関数を通る）。
  - 不正な値は constructor と `setConfiguration()` が `TypeError`（`dtls.cipherSuites…` のメッセージ）。DTLS transport の作成後は変更できない（ほかの `dtls.*` と同じ）。`getConfiguration()` はコピーを返す。
- e2e の werift 側（`e2e/server/fixture.ts` の `peerConfigWithDtls`、`server/handler/dtls/datachannel.ts` / `media.ts`）が `init` の `cipherSuites` を受け取る。

### 11.3 テスト
| ファイル | 内容 |
| --- | --- |
| `e2e/tests/datachannel/dtls12Cipher.test.ts`（2 件追加） | werift を DTLS 1.2・ChaCha だけ（`0xCCA9`, `0xCCA8`）にして、werift の DTLS client / server の両方で DataChannel の ping → pong が届き、werift の `dtlsCipher` が ChaCha20-Poly1305、ブラウザが `dtlsCipher` を報告する場合（Chromium）はそれと一致 |
| `e2e/tests/mediachannel/dtls12ChaCha.test.ts`（新規 2 件） | 同じ設定で、ブラウザの映像を werift が折り返し、ブラウザで再生される（`waitVideoPlay`）。werift が RTP を受け取り（`rtpPacketsReceived > 0`）、suite が ChaCha20-Poly1305 |
| `e2e/tests/fixture.ts` | 共通の Arrange `openWeriftDtlsMedia`、`browserDtlsCipher`、`dtls12ChaChaOnly`（suite と、ロールごとの期待値） |
| `packages/dtls/tests/e2e/self12_cipher_suites.test.ts`（新規 7 件） | werift 同士で client / server / dual client の各設定の交渉結果とデータ往復、提示外の suite を選ぶ ServerHello（改ざん）が `illegal_parameter`、共通の suite がないと失敗 |
| `packages/dtls/tests/handshake/server_cipher_suite.test.ts`（9 件追加） | `cipherSuites` を設定した server の選択表、共通なしの失敗、constructor の検査（client / server） |
| `packages/webrtc/tests/integrate/dtlsCipherSuites.test.ts`（新規 8 件） | werift 同士の `RTCPeerConnection` で、offerer / answerer のどちらを ChaCha だけにしても ChaCha になり DataChannel と SRTP が往復、既定は AES-128-GCM、不正値の `TypeError`、作成後の変更不可 |

- 期待値: werift が DTLS client のときブラウザの証明書は ECDSA なので `TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256`。werift が server のときは e2e server の証明書（RSA / ECDSA をランダムに選ぶ）に合わせて `ECDSA|RSA` を許す。werift が ChaCha しか提示・選択しないので、ハードウェアや NSS の順位に依存しない。
- Firefox は `RTCTransportStats` の `dtlsCipher` を報告しないので、ブラウザ側の suite の一致は Chromium だけで検査する（werift 側の `dtlsCipher` は両ブラウザで検査）。
- 検出力: `flight5.ts` の提示外 suite の検査を無効にすると、`self12_cipher_suites.test.ts` の該当 1 件が落ちることを確かめた（復元済み）。ブラウザ E2E は、同じ実行で既定設定の 2 件が AES-128-GCM であることを示しており、`cipherSuites` が効かなければ ChaCha の期待値に一致しない。

### 11.4 検証結果（すべて `ticket queue-command` で実行）
- 対象ファイルだけ: Chrome 6/6、Firefox 159.0 6/6（`firefox:ci`、記録は `/tmp`）。
- `npm run e2e`: Chrome suite **87 件**（新しい 4 件を含む）、DTLS suite 43 件、すべて通過。
- Firefox の全 suite（`FIREFOX_RECORDS_DIR=/tmp/... npm run firefox:ci`）: **78 passed / 0 failed / 9 skipped**（9 件は既存の skip）。
- `cd packages/dtls && npm test`: 165 files / 2696 tests 通過。
- `cd packages/webrtc && npm test`: 190 files / 5918 tests 通過（`moduleState` / `monkeyPatch` / `sourceTestLinks` を含む）。
- `npm run type`、`npm run build`（webrtc）の後の `npm run test:types --workspace import-test`（全 profile 0 errors）。
- `npm run doc` で生成 doc を再生成（`doc/interfaces/Options.md`、`PeerConfig.md`、`DtlsTransportConfig.md`、`RTCPeerConnection.md`、`doc/README.md`）。biome: 変更したファイルに指摘なし（既存の `dependencygraph.svg` と `examples/` の指摘は対象外）。

### 11.5 未実施・残る事項
- ~~`npm run doc:check`~~ → コミット後のクリーンな HEAD `69d7d2226` で exit 0（2026-12-12）。
- ~~Firefox の記録~~ → クリーンな HEAD `69d7d2226` で `cd e2e && npm run firefox:record`（引数なし）: **78 passed / 0 failed / 9 skipped（30 files）**、Firefox 159.0。記録 `e2e/firefox-runs/20261212T010838Z-69d7d2226.json` をコミットした（ランナーの prune で古い記録 6 件を削除、最新 20 件を保持）。
- `npm run pbt:deep` は再実行していない（レコード保護・handshake の PBT が使う既定のリストは変えていない）。
- ドキュメント: `packages/dtls/README.md`「DTLS 1.2 cipher suites」に `cipherSuites` と例、`packages/webrtc/README.md` に `dtls.cipherSuites` の節、`changelog.md` v0.29.4 の #617 の項目にオプションとブラウザ E2E を追記した。

