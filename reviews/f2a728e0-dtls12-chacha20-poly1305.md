---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.2 ChaCha20-Poly1305 (PR #617) レビュー解説"
  dock: right
  baseCommit: "4c43514b22423d5e463f0f5b7d75e905c1eb16b5"
---
# PR #617: DTLS 1.2 の ChaCha20-Poly1305 を現在のコードベースに合わせて実装

## 1. 概要

DTLS 1.2 で `0xCCA8`（ECDHE-RSA）と `0xCCA9`（ECDHE-ECDSA）の ChaCha20-Poly1305（RFC 7905）を交渉できるようにしました。PR #617 はそのまま当てると機能しないため、現在の構造（#910 のピア認証、suite ごとのレコード増分表）に合わせて作り直しています。

既定の交渉結果は変えていません。client は AES-GCM を先に、ChaCha を後ろに提示します。server は鍵種別ごとに AES-GCM、ChaCha の順で選び、client の提示順は見ません。変わるのは、これまで `negotiation failed` になっていた「ChaCha だけを提示する client」が接続できるようになる点だけです。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/dtls/tests/cipher/acceptance.test.ts:51](review-file:packages/dtls/tests/cipher/acceptance.test.ts:51) は、ChaCha20-Poly1305 だけを受け付ける相手（ローカルの `openssl`）と werift の両ロールで接続できることと、既定の交渉結果が変わらないことを確かめます。

| テスト | 確認すること |
| --- | --- |
| `(rsa\|ec) 1章: werift client が ChaCha だけの server（相互認証）と …` | `0xCCA8` / `0xCCA9` で接続、データ往復、SRTP 鍵の一致 |
| `(rsa\|ec) 1章 / 3.2: ChaCha だけを提示する client が werift server と …` | server も ChaCha を選び、同上 |
| `1章 / 6章: AES-128-GCM を提示する相手とは今までどおり AES-128-GCM` | werift 同士と ChaCha を先に並べた client は `0xC02F` |

実行: `cd packages/dtls && npx vitest run tests/cipher/acceptance.test.ts`（約 0.3 秒、10 回連続で通過）。`src` を 6 か所（ChaCha の提示、SKE 検証の対応、server の選択 2 通り、nonce 2 通り）壊すと、どれでも 1 件以上が落ちます。変更前のリビジョンでは ChaCha の 4 件が `handshake_failure` で落ちます（詳細はチケット 10 章）。

## 2. 修正前の問題

PR #617 は 2026-11-26 の develop をベースにしています。その後に入った次の 2 点を満たしていないため、PR を適用すると、ChaCha を選んだ server との接続が失敗します。

- client は ServerKeyExchange の署名検証で suite から鍵種別を引きますが、AES-GCM の 2 suite しか知りません。そのため `ServerKeyExchange: unsupported cipher suite`（`illegal_parameter`）で落ちます。
- レコード分割の増分表 `DTLS12_RECORD_EXPANSION` に項目がなく、`tests/record/builder.test.ts` が落ちます。

また、PR の `AEADChaCha20Poly1305Cipher` は `Cipher → AEADCipher → AEADChaCha` の 2 段継承で、`as CipherCCMTypes` のキャストを使い、16 B 未満のレコードの扱いも未定義でした。

## 3. 修正後の仕組み

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font:13px/1.5 sans-serif">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before（PR #617 をそのまま適用）</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>client が ClientHello で 0xCCA8 / 0xCCA9 を提示</li>
<li>server が ChaCha を選択（ServerHello）</li>
<li>client の <code>signatureAlgorithmForSuite(0xCCA8)</code> が <b style="color:#c0392b">undefined</b></li>
<li><b style="color:#c0392b">illegal_parameter でハンドシェイク失敗</b></li>
<li>server 側は <code>commitClientHello</code> が AES-GCM 1 つしか見ず、ChaCha だけの client は <b style="color:#c0392b">negotiation failed</b></li>
</ol>
</div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">After（このブランチ）</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>client が <code>CipherSuiteList</code>（AES-GCM → ChaCha）を提示</li>
<li>server は <code>dtls12ServerCipherSuitePreference</code> の順で最初に一致した suite を選択</li>
<li>client は <code>Dtls12CipherSuiteSignature</code> の表で鍵種別を引き、<b style="color:#1e8449">署名検証が通る</b></li>
<li><code>AEADCipher</code> が <code>nonceScheme = xor</code> で RFC 7905 の nonce を作る</li>
<li>ChaCha だけの client も <b style="color:#1e8449">接続できる</b>。AES-GCM を提示する相手は従来どおり AES-GCM</li>
</ol>
</div>
</div>

*図: 同じ ClientHello 起点で、PR 適用時は 3 と 5 で止まり、このブランチでは表 1 つを client の検証と server の選択の両方が引く。*

suite と鍵種別の対応は [packages/dtls/src/cipher/dtls12Suites.ts:14](review-file:packages/dtls/src/cipher/dtls12Suites.ts:14) の 1 つの表にまとめました。client の検証 [packages/dtls/src/cipher/signature12.ts:165](review-file:packages/dtls/src/cipher/signature12.ts:165) と server の選択 [packages/dtls/src/flight/server/commitClientHello.ts:143](review-file:packages/dtls/src/flight/server/commitClientHello.ts:143) が同じ表を引くので、対応がずれません。

## 4. 主要変更

| 領域 | 変更 | リンク |
| --- | --- | --- |
| suite 定数 | `0xCCA8` / `0xCCA9` を追加。`CipherSuiteList` は `[C02B, C02F, CCA9, CCA8]` | [packages/dtls/src/cipher/const.ts:18](review-diff:packages/dtls/src/cipher/const.ts:18) |
| AEAD | `AeadNonceScheme`（`explicit` / `xor`）を追加。`xor` は毎回新しいバッファを作り、`write_IV` を書き換えない。`nonceExplicitLength + authTagLength` 未満のレコードは復号前に拒否 | [packages/dtls/src/cipher/suites/aead.ts:55](review-diff:packages/dtls/src/cipher/suites/aead.ts:55) |
| 生成 | `createChaCha20Poly1305Cipher`（key 32 / fixed IV 12 / 明示 nonce 0 / tag 16 / sha256） | [packages/dtls/src/cipher/create.ts:221](review-diff:packages/dtls/src/cipher/create.ts:221) |
| 署名の対応表 | suite → 鍵種別の表と server の優先順位を新設 | [packages/dtls/src/cipher/dtls12Suites.ts:14](review-diff:packages/dtls/src/cipher/dtls12Suites.ts:14) |
| server の選択 | AES-GCM を優先し、client の提示順は見ない | [packages/dtls/src/flight/server/commitClientHello.ts:143](review-diff:packages/dtls/src/flight/server/commitClientHello.ts:143) |
| レコード増分 | ChaCha を 16 で追加（最大値 24 は不変） | [packages/dtls/src/record/builder.ts:23](review-diff:packages/dtls/src/record/builder.ts:23) |
| client の提示 | 直書きを `CipherSuiteList` に統一（dual CH、`classifyProbingServerHello`、1.3 engine の CH-A） | [packages/dtls/src/client.ts:937](review-diff:packages/dtls/src/client.ts:937) / [packages/dtls/src/engine/v1_3/flight/client/flight1.ts:52](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight1.ts:52) |

ドキュメントは dtls / webrtc / ルートの README、`changelog.md`（`#617`、作成者のクレジットあり）、生成 doc を更新しています。

## 5. 判断理由

- **nonce の扱い**: サブクラスを作らず `AEADCipher` に `nonceScheme` を持たせました。PR の 2 段継承と `init` の重複を避け、型キャストも不要です。
- **server の優先順位**: 次の 3 案から B を採りました。

  | 案 | 内容 | 判断 |
  | --- | --- | --- |
  | A | server は AES-GCM だけ選ぶ（PR の範囲） | 採らない。ChaCha だけの client が接続できず、werift の 2 ロールで suite が食い違う |
  | B | server の優先順位（AES-GCM → ChaCha） | 採用。既存の交渉結果は不変で、失敗していたケースだけ救う |
  | C | client の提示順に従う | 採らない。ChaCha を先に並べる client で結果が AES-GCM から変わり、ハードウェア依存になる |

- 公開オプション（suite の順序・制限）は足していません。必要になれば別チケットです。

## 6. レビュアーが確認すべき点・リスク

- **互換性**: DTLS 1.2 client の ClientHello に 2 suite（4 B）増えます。既定 mtu 1200 では収まります。1.3 の `Fragment` 周りの変更は、別チケットから取り込んだ差分で、このチケットの対象ではありません。
- **公開 API**: `CipherSuite` の定数が 2 つ増えるだけです。`@internal` の変更はなく、型検査は `test:types` で通っています。
- **EMS なし**: OpenSSL 3.0.13 に `-no_ems` がなく、extended master secret なしの経路は未確認です。
- **最小 mtu**: ClientHello は分割しないので、mtu が ClientHello より小さいと 1 datagram が mtu を超えます。これは既存の問題で、README に記載済みです。このチケットでは扱いません。
- **PR の扱い**: PR #617 への返答、クローズ、`Co-authored-by` は未実施で、利用者の判断待ちです。
- **既存の失敗**: `packages/webrtc` の `tests/integrate/sped.test.ts` 1 件は、変更前の HEAD でも 3/3 回失敗します。

## 7. 検証結果（チケット記録より。本ドキュメント作成時には再実行していません）

- **変更前との比較（一時 worktree）**
  - server の suite 選択表 14 件のうち、変更前は 4 件が失敗し（ChaCha だけ、鍵種別の合わない AES-GCM と合う ChaCha）、10 件は同じ結果でした。
  - `signature12.ts` の対応だけを戻すと、OpenSSL 相互運用の werift client 側 5 件が `unsupported cipher suite 52392` で失敗しました。PR をそのまま当てた状態と同じ失敗です。
- **OpenSSL 相互運用**: [packages/dtls/tests/e2e/openssl12_chacha.test.ts](review-file:packages/dtls/tests/e2e/openssl12_chacha.test.ts) の 10 件が通過しました。RSA / ECDSA、相互認証、dual、SRTP 鍵の一致、短いレコード・改ざんレコードの破棄、ChaCha を先に並べた `s_client` で `C02F` が選ばれることを含みます。
- **unit / PBT**: `packages/dtls` の `npm test` は 2030 件通過です。`pbt:deep` は全 8 suite で 0 failed でした。[packages/dtls/tests/handshake/server_cipher_suite.test.ts](review-file:packages/dtls/tests/handshake/server_cipher_suite.test.ts)、[packages/dtls/tests/cipher/chacha.test.ts](review-file:packages/dtls/tests/cipher/chacha.test.ts)（RFC 8439 の既知解を含む）、`tests/pbt/recordAead` を追加しています。
- **ブラウザ**:
  - Chrome は `npm run e2e` で Chrome suite 83 件、DTLS suite 41 件が通過しました。
  - Firefox は `firefox:record` で 74 passed / 0 failed / 9 skipped でした。記録は `e2e/firefox-runs/20261207T013355Z-fa646ce91.json` です。
  - どちらも werift の DTLS 1.2 では AES-128-GCM が選ばれます（[e2e/tests/datachannel/dtls12Cipher.test.ts](review-file:e2e/tests/datachannel/dtls12Cipher.test.ts)）。
- **その他**: `npm run type`、`npm run format`、`npm run doc:check`、`npm run test:types --workspace import-test` は通過しています。
