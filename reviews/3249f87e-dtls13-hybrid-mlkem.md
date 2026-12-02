---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.3 ハイブリッド耐量子鍵交換 X25519MLKEM768"
  dock: right
  baseCommit: 2a00c4a2ae1a426f2c44f3ddbd88a422335c7678
---
# DTLS 1.3 ハイブリッド耐量子鍵交換 X25519MLKEM768 のレビュー解説

## 1. 概要

DTLS 1.3 の鍵交換に、ハイブリッドグループ X25519MLKEM768（codepoint `0x11EC`、ML-KEM-768 と X25519 の組）を opt-in で追加しました。暗号は `node:crypto` の ML-KEM だけを使い、独自実装や追加依存はありません。
保護されるのは鍵交換だけです（harvest-now-decrypt-later 対策）。証明書、CertificateVerify、SDP fingerprint は従来の RSA / ECDSA のままで、認証は耐量子ではありません。
デフォルトは変わりません。DTLS 1.2 のみ、1.3 のグループは X25519 → P-256 のままです。

## 2. 修正前の問題と修正後の仕組み

修正前の DTLS 1.3 は、鍵交換を「鍵ペアを作り、相手の公開鍵と DH する」という対称な ECDH としてだけ扱っていました。ML-KEM は非対称です。server は鍵ペアを作らず、client の encapsulation key に対して encapsulate します。このため別の抽象が必要でした。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">Before（ECDH 固定）</b><br>
client: <code>generateKeyPair(groups[0])</code> を constructor で生成<br>
↓ CH: key_share は 1 エントリ<br>
server: client の share 順で最初に一致した group を選ぶ<br>
↓ <code>generateKeyPair</code> + <code>prfPreMasterSecret</code><br>
共有秘密 32 B（X25519 または P-256）
</div>
<div style="border:1px solid #27ae60;border-radius:8px;padding:10px">
<b style="color:#27ae60">After（3 段の抽象化）</b><br>
client: <code>createClientKeyShare</code>（hybrid は CH 送信時に生成）<br>
↓ CH: hybrid と X25519 の 2 share（1216 B + 32 B）<br>
server: <b>server の優先順位</b>で選択し <code>createServerKeyShare</code>（encapsulate + DH、share 1120 B）<br>
↓ client: <code>deriveClientSharedSecret</code>（decapsulate + DH）<br>
共有秘密 64 B（ML-KEM 32 B ‖ X25519 32 B）
</div>
</div>

凡例: 赤が修正前、緑が修正後です。Before と After は同じ ClientHello 起点で並べています。

- 3 段の関数: [packages/dtls/src/cipher/tls13/keyExchange.ts:256](review-file:packages/dtls/src/cipher/tls13/keyExchange.ts:256)（`createClientKeyShare`）、[:283](review-file:packages/dtls/src/cipher/tls13/keyExchange.ts:283)（`createServerKeyShare`）、[:326](review-file:packages/dtls/src/cipher/tls13/keyExchange.ts:326)（`deriveClientSharedSecret`）
- 機能検出: [packages/dtls/src/cipher/tls13/keyExchange.ts:107](review-file:packages/dtls/src/cipher/tls13/keyExchange.ts:107)（`isX25519MLKEM768Supported`）
- X25519 / P-256 は既存の ECDH をラップするだけで、wire は変えません。

## 3. 主要変更

### 3.1 グループ定数（DTLS 1.2 への漏れ防止）

[packages/dtls/src/cipher/const.ts:56](review-file:packages/dtls/src/cipher/const.ts:56) に `HybridNamedGroup` を追加しました（[差分](review-diff:packages/dtls/src/cipher/const.ts)）。`NamedCurveAlgorithm` には入れていません。入れると DTLS 1.2 の `supported_elliptic_curves` が hybrid を広告してしまうためです。

### 3.2 server のグループ選択（優先順位と HRR によるアップグレード）

[packages/dtls/src/engine/v1_3/flight/server/flight4.ts:229](review-file:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:229) で、選択規則を「client の share 順」から「server の `groups` 優先順位」に変えました（[差分](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:239)）。

- client の share 順で server の選択を誘導できなくなります（ダウングレード耐性）。
- server が hybrid を優先し、client が supported_groups に hybrid を載せたのに share を送っていない場合は、hybrid を selected_group とする HRR を返します。これは最初の ClientHello だけで、cookie 付きや HRR 後は対象外です。
- 同じグループの share が二重にあれば `illegal_parameter` で拒否します。
- 鍵交換（encapsulate）は [sendServerFlight](review-file:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:481) に移しました。cookie 検証後に ServerHello を返す CH だけが ML-KEM 処理に到達し、HRR で返す CH には到達しません。pre-auth の DoS 増幅を避けるためです。
- 不正な share（長さ、ML-KEM の modulus check、X25519 low-order）は `illegal_parameter` になります。

### 3.3 client 側と dual-stack

[client/flight1.ts](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight1.ts)、[client/flight4.ts](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight4.ts)、[connection.ts](review-diff:packages/dtls/src/engine/v1_3/connection.ts)、[dtls/src/client.ts](review-diff:packages/dtls/src/client.ts) を変更しました。

- hybrid 優先なら hybrid と X25519 の 2 share を送り、非対応 server とも HRR なしで X25519 に落ちます。
- hybrid 必須なら hybrid の 1 share だけを送り、非対応 server とは失敗します。
- dual-stack では ML-KEM の秘密鍵を 1.3 engine に引き継ぎ、1.2 へフォールバックしたら破棄します。

### 3.4 key_share のパース

[packages/dtls/src/handshake/extensions/keyShare.ts](review-diff:packages/dtls/src/handshake/extensions/keyShare.ts) は、client 1216 B / server 1120 B と方向ごとに長さを検査します。

### 3.5 断片化（ClientHello / ServerHello）

hybrid の CH は約 1.5 KB、SH も約 1.2 KB になります。1200 B の MTU では複数 datagram に断片化されます。[flight-tx.ts](review-diff:packages/dtls/src/engine/v1_3/flight-tx.ts) と [record-rx.ts](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts) で、SH の断片化と、`illegal_parameter` のエラー分類を調整しています。

### 3.6 公開 API

- DTLS: [packages/dtls/src/socket.ts:253](review-file:packages/dtls/src/socket.ts:253) の `negotiatedGroup` getter、`namedGroups` の型拡張、未対応ランタイムでの構築時エラー、テスト用 seam（`isX25519MLKEM768Supported`）
- webrtc: [packages/webrtc/src/api/peerConfig.ts:342](review-file:packages/webrtc/src/api/peerConfig.ts:342) の `dtls.keyExchange: "classic" | "hybrid-preferred" | "hybrid-required"`
  - 検証: [peerConfig.ts:1164](review-file:packages/webrtc/src/api/peerConfig.ts:1164)（DTLS 1.3 必須、required と DTLS 1.2 の併用不可、ランタイム対応、transport 作成後は変更不可）
  - 統計: `getStats()` の transport stats に `warpTlsGroup` を追加しました（[stats.ts:246](review-file:packages/webrtc/src/media/stats.ts:246)）。これは werift 独自のフィールドです。
- SPED: 断片が ICE Binding に載ることを仕様とし、通常 DTLS へ黙って切り替えず、テストで固定しています。

### 3.7 ドキュメントとテスト

- README、changelog、`doc/` の再生成、[boringssl/README.md](review-file:packages/dtls/tests/e2e/boringssl/README.md)（interop 手順、結果、仕様確認、ブラウザの対応状況）
- テスト: [keyExchange.test.ts](review-file:packages/dtls/tests/cipher/tls13/keyExchange.test.ts)、[keyShare.test.ts](review-file:packages/dtls/tests/handshake/extensions/keyShare.test.ts)、[self13_hybrid.test.ts](review-file:packages/dtls/tests/e2e/self13_hybrid.test.ts)、[dtlsHybridKeyExchange.test.ts](review-file:packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts)、BoringSSL 相互運用（[interop.test.ts](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts)、[dtls13_echo.c](review-file:packages/dtls/tools/boringssl-dtls13/native/dtls13_echo.c)）
- property test: [tests/pbt/keyShare](review-file:packages/dtls/tests/pbt/keyShare/keyShareProperty.test.ts)、[tests/pbt/hybridHandshake](review-file:packages/dtls/tests/pbt/hybridHandshake/hybridHandshakeProperty.test.ts)。どちらも [suites.ts](review-diff:packages/dtls/tests/pbt/suites.ts) に登録しています。

## 4. 判断理由

| 判断 | 採用した案 | 採用しなかった案 |
| --- | --- | --- |
| ML-KEM の実装 | `node:crypto` のみ | `@noble/post-quantum` などの pure JS（依存追加と独自実装を避ける） |
| グループ定数 | 1.3 専用の `HybridNamedGroup` | `NamedCurveAlgorithm` への追加（DTLS 1.2 の wire が変わる） |
| 未対応ランタイム | 構築時に明示エラー | 黙って除外（意図しない従来方式での接続を防ぐ） |
| webrtc の API | 高水準の `keyExchange` | `namedGroups` の直接公開（誤設定しにくくするため） |
| server の選択 | server 優先順位 | client の share 順（client に選択を誘導されてしまう） |
| 検出結果 | 毎回判定 | モジュールスコープへのキャッシュ（AGENTS.md の module state 規約） |

## 5. レビュアーが確認すべき点・リスク

- **互換性**: デフォルトは不変です。ただし、server のグループ選択が「client の share 順」から「server 優先順位」に変わりました。既存の X25519 / P-256 の組み合わせで選択結果が変わらないことが、テストで固定されているか確認してください。
- **ランタイム要件**: hybrid は Node 24.7+ かつ OpenSSL 3.5+ が必要です。`engines: node >= 22` は据え置きで、Node 22 では hybrid 指定時だけ構築時エラーになります。
- **セキュリティ表現**: 量子耐性があるのは鍵交換だけです。README と JSDoc に、認証が従来方式のままである旨が書かれているか確認してください。
- **断片化の影響**: 断片化された CH を受ける pre-auth 経路（DoS 上限、anti-amplification）と epoch-0 の record 番号の単調増加（`nextEpoch0RecordSequence` 経由）を確認してください。
- **公開 API**: `DtlsSocket.negotiatedGroup`、`isX25519MLKEM768Supported`、`HybridNamedGroup`、`PeerConfig.dtls.keyExchange`、`warpTlsGroup` が増えました。生成 doc と一致しているかを `npm run doc:check` で確認してください。
- **ブラウザ**: README の調査結果（2026-12-02 時点）では、Chrome 149 以降は WebRTC の DTLS 1.3 で hybrid が既定で先頭に来ます。Firefox は hybrid を supported_groups に載せますが、share は既定では送りません。このためサーバ側の HRR アップグレード経路が実際に使われます。
- **コミット履歴**: 同一タイトルのコミットが 4 つ連続しています。履歴の整理が必要かは別途判断してください。

## 6. 検証結果

この解説ドキュメントの作成担当は、テストやビルドを**実行していません**。差分、チケット、README の記載だけを読んで書いています。以下は実行結果ではなく、変更に含まれる検証資産です。

- 単体、E2E、property test、webrtc 統合テスト、BoringSSL interop（README のシナリオ表では 7 シナリオが pass と記録）が追加されています。
- 最終コミットでの `npm run type` / `npm run test:small` / `npm run pbt:deep` / `npm run doc:check` / BoringSSL の実行結果は、この文書からは確認できていません。レビュー承認までの CI または検証ログで確認してください。
