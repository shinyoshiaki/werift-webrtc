---
ide:
  viewer: review-document
  version: 1
  title: "耐量子ピア認証の実験モード（ML-DSA-44 / SDP HPKE + PSK）"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/src/cipher/hpke.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/src/cipher/tls13/mlDsa.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/src/engine/v1_3/flight/psk.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/src/handshake/extensions/preSharedKey.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/src/socket.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/tests/e2e/self13_psk.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/tests/pbt/mlDsa/mlDsaProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/api/peerConfig.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/peerConnection.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/sdp.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/secureTransportManager.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/transport/dtls.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/src/transport/sdp-hpke.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/pbt/sdpHpke/sdpHpkeProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
    "packages/webrtc/tests/peerAuthentication/acceptance.test.ts": "working@6ce0219e894f3ed4f6f89ebf9d4c76c0dc297434"
---
# 耐量子ピア認証の実験モード（ML-DSA-44 証明書 / SDP HPKE + PSK）

## 1. 概要

`dtls.peerAuthentication` を追加し、ピア認証を耐量子にする 2 方式を、**明示的に指定したときだけ動く実験モード**として試作・比較しました。A は証明書と CertificateVerify を ML-DSA-44 にする方式、B は offer / answer で鍵をカプセル化し、SRTP 鍵と DTLS 1.3 の外部 PSK を導く方式です。省略時（`"classic"`）の SDP、ハンドシェイク、証明書は変えていません。比較レポートの推奨は「**A2（無署名証明書 + ML-DSA-44）を継続し、B は試作のまま置く**」です。

| 値 | 認証 | SRTP 鍵 | SDP の変化 |
| --- | --- | --- | --- |
| `"classic"`（既定） | ECDSA / RSA 証明書と `a=fingerprint` | DTLS | なし |
| `"ml-dsa-44"`（A1） | ML-DSA-44 自己署名証明書 | DTLS | なし |
| `"ml-dsa-44-unsigned"`（A2） | ML-DSA-44 無署名証明書（RFC 9925） | DTLS | なし |
| `"sdp-hpke-required"` / `"-preferred"`（B） | DTLS 外部 PSK | HPKE（DTLS より前） | `a=hpke` を追加、fingerprint を外す |

対応するのは werift 同士だけです。ブラウザはどちらの方式にも対応していません。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/peerAuthentication/acceptance.test.ts:25](review-file:packages/webrtc/tests/peerAuthentication/acceptance.test.ts:25) の 8 件です。実ソケット上の 2 つの `RTCPeerConnection` で確認します。

| テスト | 確認すること |
| --- | --- |
| 指定した方式で相手を認証（4 件: 省略、`ml-dsa-44`、`ml-dsa-44-unsigned`、`sdp-hpke-required`） | stats の認証方式が指定どおりで、メディアと DataChannel が双方向に届く。SDP が変わるのは SDP HPKE だけ |
| 相手が ECDSA しか持たない（2 件: ML-DSA の 2 モード） | ECDSA に切り替わらず、どちらの側も接続しない |
| offer に `a=hpke` がない（`sdp-hpke-required`） | 有効な fingerprint があっても交渉の時点で拒否する |
| DTLS を止めたまま交渉（`sdp-hpke-required`） | メディアは DTLS の完了前に双方向へ届き、DataChannel は完了後に開く |

```sh
cd packages/webrtc && npx vitest run tests/peerAuthentication/acceptance.test.ts
```

所要時間は約 3 秒です。次の 1 か所を壊すと失敗することを確認しました（全 24 種類の表はチケットの「受け入れテスト」の章）。

- ML-DSA の署名方式を DTLS に渡さない、または ML-DSA の指定でも ECDSA の証明書を作る
- 方式を省略しても SDP HPKE を使う
- `sdp-hpke-required` を `preferred` として扱う、または `a=hpke:pk` のない offer を受理する
- SDP HPKE の SRTP 鍵を DTLS の完了まで設定しない

## 2. 全体マップ

<style>
.map{width:100%;max-width:760px}
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .new rect{stroke:var(--review-success);stroke-width:2}
.map .same{stroke:var(--review-muted);fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 760 270" role="img" aria-label="変更したコンポーネントのつながり">
  <defs><marker id="m-map" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:2056" tabindex="0"><rect x="10" y="20" width="220" height="46" rx="6"/><text x="20" y="40">設定の検証（章 6）</text><text x="20" y="56">peerConfig.ts</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:1072" tabindex="0"><rect x="270" y="20" width="220" height="46" rx="6"/><text x="280" y="40">RTCPeerConnection（章 4）</text><text x="280" y="56">peerConnection.ts</text></g>
  <g class="box new" data-review-link="review-diff:packages/webrtc/src/transport/sdp-hpke.ts:253" tabindex="0"><rect x="530" y="20" width="220" height="46" rx="6"/><text x="540" y="40">SdpHpkeSession（章 4）</text><text x="540" y="56">sdp-hpke.ts（新規）</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:564" tabindex="0"><rect x="270" y="110" width="220" height="46" rx="6"/><text x="280" y="130">RTCDtlsTransport（章 5）</text><text x="280" y="146">dtls.ts</text></g>
  <g class="box new" data-review-link="review-diff:packages/dtls/src/cipher/hpke.ts:144" tabindex="0"><rect x="530" y="110" width="220" height="46" rx="6"/><text x="540" y="130">HPKE export（章 4）</text><text x="540" y="146">hpke.ts（新規）</text></g>
  <g class="box new" data-review-link="review-diff:packages/dtls/src/cipher/tls13/mlDsa.ts:62" tabindex="0"><rect x="10" y="200" width="220" height="46" rx="6"/><text x="20" y="220">ML-DSA-44（章 1）</text><text x="20" y="236">mlDsa.ts（新規）</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/socket.ts:2858" tabindex="0"><rect x="270" y="200" width="220" height="46" rx="6"/><text x="280" y="220">DtlsSocket（章 2）</text><text x="280" y="236">socket.ts</text></g>
  <g class="box new" data-review-link="review-diff:packages/dtls/src/engine/v1_3/flight/psk.ts:55" tabindex="0"><rect x="530" y="200" width="220" height="46" rx="6"/><text x="540" y="220">外部 PSK（章 3）</text><text x="540" y="236">flight/psk.ts（新規）</text></g>
  <line class="same" x1="230" y1="43" x2="270" y2="43" marker-end="url(#m-map)"/>
  <line class="added" x1="490" y1="43" x2="530" y2="43" marker-end="url(#m-map)"/>
  <line class="same" x1="380" y1="66" x2="380" y2="110" marker-end="url(#m-map)"/>
  <line class="added" x1="640" y1="66" x2="640" y2="110" marker-end="url(#m-map)"/>
  <line class="same" x1="380" y1="156" x2="380" y2="200" marker-end="url(#m-map)"/>
  <path class="added" d="M270 223H230" marker-end="url(#m-map)"/>
  <line class="added" x1="490" y1="223" x2="530" y2="223" marker-end="url(#m-map)"/>
</svg>

緑の枠と線は今回追加した部分です。

- [packages/webrtc/src/api/peerConfig.ts:1890](review-diff:packages/webrtc/src/api/peerConfig.ts:2056)
- [packages/webrtc/src/peerConnection.ts:1061](review-diff:packages/webrtc/src/peerConnection.ts:1072)
- [packages/webrtc/src/transport/sdp-hpke.ts:248](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:253)
- [packages/webrtc/src/transport/dtls.ts:562](review-diff:packages/webrtc/src/transport/dtls.ts:564)
- [packages/dtls/src/cipher/hpke.ts:144](review-diff:packages/dtls/src/cipher/hpke.ts:144)
- [packages/dtls/src/cipher/tls13/mlDsa.ts:62](review-diff:packages/dtls/src/cipher/tls13/mlDsa.ts:62)
- [packages/dtls/src/socket.ts:2621](review-diff:packages/dtls/src/socket.ts:2858)
- [packages/dtls/src/engine/v1_3/flight/psk.ts:55](review-diff:packages/dtls/src/engine/v1_3/flight/psk.ts:55)

## 3. 主要変更

### 章 1: ML-DSA-44 の証明書と CertificateVerify（方式 A）

SDP と fingerprint 照合はそのままで、鍵と署名だけを ML-DSA-44 に差し替えます。

<style>
.a{width:100%;max-width:760px}
.a text{font:12px var(--review-mono);fill:currentColor}
.a .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.a .same{stroke:var(--review-muted);fill:none}
.a .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.a .added{stroke:var(--review-success);stroke-width:2;fill:none}
.a [data-review-link]{cursor:pointer}
.a [data-review-link]:hover rect,.a [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="a" viewBox="0 0 760 190" role="img" aria-label="ML-DSA モードの Before / After">
  <defs><marker id="m-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/dtls/src/context/certificate.ts:132" tabindex="0"><rect x="10" y="50" width="190" height="46" rx="6"/><text x="20" y="70">① 証明書を生成</text><text x="20" y="86">certificate.ts:132</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/cipher/tls13/signature.ts:136" tabindex="0"><rect x="285" y="50" width="190" height="46" rx="6"/><text x="295" y="70">② CV に署名・検証</text><text x="295" y="86">signature.ts:136</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/socket.ts:2858" tabindex="0"><rect x="560" y="50" width="190" height="46" rx="6"/><text x="570" y="70">③ 許可する方式</text><text x="570" y="86">socket.ts:2858</text></g>
  <path class="added" d="M200 73H285" marker-end="url(#m-a)"/>
  <path class="added" d="M475 73H560" marker-end="url(#m-a)"/>
  <path class="removed" d="M380 96V140H560" marker-end="url(#m-a)"/>
  <text x="390" y="132">ECDSA / RSA の CV</text>
  <text x="570" y="144">ML-DSA モードでは失敗</text>
  <text x="208" y="40">ML-DSA 鍵</text><text x="480" y="40">mldsa44 のみ</text>
  <g transform="translate(10 165)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">受け付けなくなる経路</text><line class="added" x1="210" y1="10" x2="234" y2="10"/><text x="240" y="14">足した経路</text></g>
</svg>

① `createSelfSignedCertificatePem` に `"ml-dsa-44"` と `"unsigned"` を追加しました。無署名版は `signatureValue` が長さ 0 の BIT STRING です（[packages/dtls/src/context/certificate.ts:132](review-diff:packages/dtls/src/context/certificate.ts:132)）。WebRTC 層の `RTCCertificate` は型の都合で `signatureHash` に ECDSA の値を持ちますが、DTLS 1.3 の署名方式は鍵の種類で決まります（[packages/webrtc/src/transport/dtls-certificate.ts:85](review-diff:packages/webrtc/src/transport/dtls-certificate.ts:85)）。

② ML-DSA は prehash せず、`sign(null, …)` / `verify(null, …)` を使います（[packages/dtls/src/cipher/tls13/signature.ts:136](review-diff:packages/dtls/src/cipher/tls13/signature.ts:136)）。

③ `signatureSchemes` を指定すると、DTLS 1.2 を含む設定と、ローカル鍵で署名できない組み合わせはコンストラクタで拒否します（[packages/dtls/src/socket.ts:2621](review-diff:packages/dtls/src/socket.ts:2858)）。`mldsa44 = 0x0904` は `DEFAULT_SIGNATURE_SCHEMES` に入れていません。

確認方法: [packages/dtls/tests/pbt/mlDsa/mlDsaProperty.test.ts:45](review-file:packages/dtls/tests/pbt/mlDsa/mlDsaProperty.test.ts:45)（証明書と署名）、[packages/dtls/tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts:54](review-file:packages/dtls/tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts:54)（接続）、[packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts:87](review-file:packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts:87)（拒否する相手の一覧）

読み順: [mlDsa.ts](review-diff:packages/dtls/src/cipher/tls13/mlDsa.ts:62) → [certificate.ts](review-diff:packages/dtls/src/context/certificate.ts:132) → [signature.ts](review-diff:packages/dtls/src/cipher/tls13/signature.ts:136) → [socket.ts](review-diff:packages/dtls/src/socket.ts:2858)

### 章 2: DTLS の注入点と stats（A・B 共通）

`signatureSchemes` と `externalPsk` は `internal.ts` 経由の型付きオプションで、`werift-dtls` の公開オプションではありません。認証結果は `socket.peerAuthentication` から読め（[packages/dtls/src/socket.ts:300](review-diff:packages/dtls/src/socket.ts:311)）、WebRTC の transport stats には `warpPeerAuthentication`（署名方式名または `"psk"`）が出ます（[packages/webrtc/src/transport/dtls-stats.ts:64](review-diff:packages/webrtc/src/transport/dtls-stats.ts:64)）。どの方式で接続したかは、この値で確認できます。

### 章 3: DTLS 1.3 外部 PSK（方式 B の DTLS 層）

`externalPsk` を持つ接続は PSK だけで認証し、証明書のハンドシェイクへは戻りません。

<style>
.p{width:100%;max-width:760px}
.p text{font:12px var(--review-mono);fill:currentColor}
.p .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.p .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.p .added{stroke:var(--review-success);stroke-width:2;fill:none}
.p [data-review-link]{cursor:pointer}
.p [data-review-link]:hover rect,.p [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="p" viewBox="0 0 760 250" role="img" aria-label="PSK ハンドシェイクの Before / After">
  <defs><marker id="m-p" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/dtls/src/engine/v1_3/flight/client/flight1.ts:77" tabindex="0"><rect x="10" y="20" width="230" height="46" rx="6"/><text x="20" y="40">① client: ClientHello</text><text x="20" y="56">flight1.ts:77</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:475" tabindex="0"><rect x="520" y="20" width="230" height="46" rx="6"/><text x="530" y="40">② server: binder を検証</text><text x="530" y="56">server/flight4.ts:475</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/engine/v1_3/flight/client/flight4.ts:208" tabindex="0"><rect x="10" y="110" width="230" height="46" rx="6"/><text x="20" y="130">③ client: 選択を確認</text><text x="20" y="146">client/flight4.ts:208</text></g>
  <g class="box" data-review-link="review-diff:packages/dtls/src/engine/v1_3/connection-base.ts:979" tabindex="0"><rect x="520" y="110" width="230" height="46" rx="6"/><text x="530" y="130">④ PSK を消去</text><text x="530" y="146">connection-base.ts:979</text></g>
  <path class="added" d="M240 43H520" marker-end="url(#m-p)"/>
  <text x="270" y="35">pre_shared_key + binder</text>
  <path class="added" d="M520 60L240 125" marker-end="url(#m-p)"/>
  <text x="392" y="112">ServerHello（selected）</text>
  <path class="removed" d="M520 190H240" marker-end="url(#m-p)"/>
  <text x="252" y="182">CertificateRequest / Certificate / CV</text>
  <path class="added" d="M635 66V110" marker-end="url(#m-p)"/>
  <text x="642" y="92">送信後</text>
  <g transform="translate(10 220)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">送らなくなるメッセージ</text><line class="added" x1="230" y1="10" x2="254" y2="10"/><text x="260" y="14">足した経路</text></g>
</svg>

① `psk_key_exchange_modes`（`psk_dhe_ke`）と、最後の拡張として `pre_shared_key` を付け、binder を埋めます。`signature_algorithms` は載せません（[packages/dtls/src/engine/v1_3/flight/client/flight1.ts:77](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight1.ts:77)）。HRR 後は transcript を含めて binder を再計算するので、HRR の一貫性検査から `pre_shared_key` を除いています。

② 拡張の順序、モード、identity を確認してから（[packages/dtls/src/engine/v1_3/flight/psk.ts:111](review-diff:packages/dtls/src/engine/v1_3/flight/psk.ts:111)）、送信より前に binder を定数時間比較で検証します（[packages/dtls/src/engine/v1_3/flight/server/flight4.ts:475](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:475)）。既存の証明書送信は `appendServerCertificate` に切り出しました（[packages/dtls/src/engine/v1_3/flight/server/flight4.ts:694](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:694)）。

③ ServerHello が PSK を選んでいなければ失敗します（[packages/dtls/src/engine/v1_3/flight/client/flight4.ts:208](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight4.ts:208)）。

④ PSK かどうかの判定は、消去されるフィールドではなく `options` 側の `requiresExternalPsk` で行います。消去後に `usableExternalPsk()` を呼ぶと例外になり、空の PSK では続行しません（[packages/dtls/src/engine/v1_3/connection-base.ts:976](review-diff:packages/dtls/src/engine/v1_3/connection-base.ts:979)）。

確認方法: binder 改ざんと identity 不一致は [packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts:87](review-file:packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts:87) の一覧に、送信失敗後の PSK を持たない相手は [packages/dtls/tests/e2e/self13_psk.test.ts:56](review-file:packages/dtls/tests/e2e/self13_psk.test.ts:56) にあります。

読み順: [preSharedKey.ts](review-diff:packages/dtls/src/handshake/extensions/preSharedKey.ts:33) → [psk.ts](review-diff:packages/dtls/src/engine/v1_3/flight/psk.ts:55) → [server/flight4.ts](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:475) → [client/flight4.ts](review-diff:packages/dtls/src/engine/v1_3/flight/client/flight4.ts:208)

### 章 4: SDP の鍵交換（方式 B）

offerer の公開鍵と answerer のカプセル化結果を SDP で交換し、answer の適用時に鍵を transport へ渡します。

<style>
.h{width:100%;max-width:760px}
.h text{font:12px var(--review-mono);fill:currentColor}
.h .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.h .same{stroke:var(--review-muted);fill:none}
.h .added{stroke:var(--review-success);stroke-width:2;fill:none}
.h [data-review-link]{cursor:pointer}
.h [data-review-link]:hover rect,.h [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="h" viewBox="0 0 760 250" role="img" aria-label="SDP HPKE の鍵交換の順序">
  <defs><marker id="m-h" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sdp-hpke.ts:289" tabindex="0"><rect x="10" y="20" width="240" height="46" rx="6"/><text x="20" y="40">① offerer: describeOffer</text><text x="20" y="56">sdp-hpke.ts:289</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sdp-hpke.ts:384" tabindex="0"><rect x="510" y="20" width="240" height="46" rx="6"/><text x="520" y="40">② answerer: describeAnswer</text><text x="520" y="56">sdp-hpke.ts:384</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sdp-hpke.ts:480" tabindex="0"><rect x="10" y="120" width="240" height="46" rx="6"/><text x="20" y="140">③ offerer: openRemoteAnswer</text><text x="20" y="156">sdp-hpke.ts:480</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sdp-hpke.ts:557" tabindex="0"><rect x="260" y="190" width="240" height="46" rx="6"/><text x="270" y="210">④ 両側: settle → 鍵</text><text x="270" y="226">sdp-hpke.ts:557</text></g>
  <path class="added" d="M250 43H510" marker-end="url(#m-h)"/>
  <text x="300" y="35">a=hpke:pk（1216 B）</text>
  <path class="added" d="M510 62L250 135" marker-end="url(#m-h)"/>
  <text x="385" y="115">a=hpke:enc（1120 B）</text>
  <path class="added" d="M130 166V213H260" marker-end="url(#m-h)"/>
  <path class="added" d="M630 66V213H500" marker-end="url(#m-h)"/>
  <text x="20" y="232">answer の適用後</text>
  <text x="520" y="232">local answer の適用後</text>
</svg>

この流れは全体が新規なので、Before は「`a=hpke` が無く、`a=fingerprint` と DTLS だけで鍵が決まる」状態です。

① KEM 鍵ペアを作り、`a=hpke:pk` と `a=hpke:srtp` を載せます。`required` では fingerprint を外し、`preferred` では残します（[packages/webrtc/src/transport/sdp-hpke.ts:284](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:289)）。

② offer ごとに 1 回だけカプセル化し、PSK と SRTP 鍵を導出します。answer には fingerprint を載せません（[packages/webrtc/src/transport/sdp-hpke.ts:379](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:384)）。HPKE は Node.js に API が無いため、base mode の export-only を `node:crypto` で実装しました（[packages/dtls/src/cipher/hpke.ts:144](review-diff:packages/dtls/src/cipher/hpke.ts:144)、[packages/dtls/src/cipher/hpke.ts:187](review-diff:packages/dtls/src/cipher/hpke.ts:187)）。

③ answer の形式を検査してから秘密鍵を 1 回だけ使います。形式が不正な `enc` では鍵を消費しません（[packages/webrtc/src/transport/sdp-hpke.ts:475](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:480)）。呼び出し位置は `setRemoteDescription()` の最後の検査です（[packages/webrtc/src/peerConnection.ts:2442](review-diff:packages/webrtc/src/peerConnection.ts:2470)）。

④ transport に渡さない鍵は 0 で上書きします。受理した m-line が無い answer では交換を成立させません（[packages/webrtc/src/transport/sdp-hpke.ts:552](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:557)）。

状態は `new` → `established` または `classic`（`preferred` だけ）です。一度 `established` になった接続は、transport を作り直しても証明書認証へ戻りません。全 m-line を止めた後は新しい transport へ移し、鍵交換をやり直します（[packages/webrtc/src/peerConnection.ts:2675](review-diff:packages/webrtc/src/peerConnection.ts:2705)）。

SDP は、`a=hpke` を session レベルで最大 16 行、値 4096 文字まで保持します（[packages/webrtc/src/sdp.ts:181](review-diff:packages/webrtc/src/sdp.ts:182)）。

確認方法: [packages/webrtc/tests/pbt/sdpHpke/sdpHpkeProperty.test.ts:125](review-file:packages/webrtc/tests/pbt/sdpHpke/sdpHpkeProperty.test.ts:125)、[packages/webrtc/tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts:103](review-file:packages/webrtc/tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts:133)

読み順: [hpke.ts](review-diff:packages/dtls/src/cipher/hpke.ts:144) → [sdp-hpke.ts](review-diff:packages/webrtc/src/transport/sdp-hpke.ts:253) → [peerConnection.ts](review-diff:packages/webrtc/src/peerConnection.ts:2470) → [secureTransportManager.ts](review-diff:packages/webrtc/src/secureTransportManager.ts:137)

### 章 5: DTLS 完了前の SRTP（方式 B の transport）

B では answer の適用で SRTP 鍵が入り、ICE の経路ができた時点でメディアが流れます。

<style>
.t{width:100%;max-width:760px}
.t text{font:12px var(--review-mono);fill:currentColor}
.t .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.t .same{stroke:var(--review-muted);fill:none}
.t .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.t .added{stroke:var(--review-success);stroke-width:2;fill:none}
.t [data-review-link]{cursor:pointer}
.t [data-review-link]:hover rect,.t [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="t" viewBox="0 0 760 210" role="img" aria-label="SRTP 開始の Before / After">
  <defs><marker id="m-t" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:564" tabindex="0"><rect x="10" y="70" width="200" height="46" rx="6"/><text x="20" y="90">① useHpkeKeys</text><text x="20" y="106">dtls.ts:564</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:939" tabindex="0"><rect x="280" y="70" width="200" height="46" rx="6"/><text x="290" y="90">② completeHandshake</text><text x="290" y="106">dtls.ts:939</text></g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transport/dtls.ts:1494" tabindex="0"><rect x="550" y="70" width="200" height="46" rx="6"/><text x="560" y="90">③ PSK の証明を確認</text><text x="560" y="106">dtls.ts:1494</text></g>
  <path class="same" d="M210 93H280" marker-end="url(#m-t)"/>
  <path class="same" d="M480 93H550" marker-end="url(#m-t)"/>
  <path class="added" d="M380 70V30H560" marker-end="url(#m-t)"/>
  <text x="570" y="34">SRTP 開始（DTLS 前）</text>
  <path class="removed" d="M650 116V160H480" marker-end="url(#m-t)"/>
  <text x="330" y="164">SRTP 開始（認証後）</text>
  <g transform="translate(10 185)"><line class="removed" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">classic の開始位置（B では使わない）</text><line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">B の開始位置</text></g>
</svg>

① HPKE の鍵で SRTP session を作ります。同じ transport への 2 回目の設定は拒否するので、パケットカウンタは作り直されません（[packages/webrtc/src/transport/dtls.ts:562](review-diff:packages/webrtc/src/transport/dtls.ts:564)、[packages/webrtc/src/transport/dtls-srtp.ts:93](review-diff:packages/webrtc/src/transport/dtls-srtp.ts:93)）。`use_srtp` はネゴシエーションしません。

② 早着して保持した SRTP を、DTLS socket を作る前に配送します。配送先の handler が transport を止めた場合は socket を作りません（[packages/webrtc/src/transport/dtls.ts:937](review-diff:packages/webrtc/src/transport/dtls.ts:939)）。handshake 中の ICE restart では、受信を新しい ICE 世代へ移します（[packages/webrtc/src/transport/dtls.ts:1577](review-diff:packages/webrtc/src/transport/dtls.ts:1586)）。送信側は `isHpkeMediaReady` で判定します（[packages/webrtc/src/media/rtpSender.ts:765](review-diff:packages/webrtc/src/media/rtpSender.ts:1020)）。

③ fingerprint の代わりに、DTLS の相手が PSK を証明したことを確認します（[packages/webrtc/src/transport/dtls.ts:1489](review-diff:packages/webrtc/src/transport/dtls.ts:1494)）。DTLS が失敗すると transport は `failed` になり、SRTP も止まります。`required` で鍵の無い transport は `start()` が拒否します（[packages/webrtc/src/transport/dtls.ts:716](review-diff:packages/webrtc/src/transport/dtls.ts:718)）。

確認方法: [packages/webrtc/tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts:72](review-file:packages/webrtc/tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts:72)（DTLS の停止と失敗、ICE restart）、[packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts:251](review-file:packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts:251)（改変した SDP の一覧）

読み順: [dtls.ts（鍵）](review-diff:packages/webrtc/src/transport/dtls.ts:564) → [dtls.ts（開始）](review-diff:packages/webrtc/src/transport/dtls.ts:939) → [dtls.ts（受信）](review-diff:packages/webrtc/src/transport/dtls.ts:1586)

### 章 6: 設定の検証と切り替え

黙って従来の認証になる設定はエラーにします。

| 条件 | 対象 |
| --- | --- |
| DTLS 1.3 のみ（`preferred` は 1.3 を含めばよい） | A・B |
| `node:crypto` が ML-DSA に対応し、指定した証明書がすべて ML-DSA-44 | A |
| ML-KEM-768 に対応、`bundlePolicy: "max-bundle"`、`sped` なし | B |
| offer の保留中と、DTLS transport の作成後は変更不可 | 全モード |

検証は [packages/webrtc/src/api/peerConfig.ts:1890](review-diff:packages/webrtc/src/api/peerConfig.ts:2056) にあります。transport 作成前に方式を変えると、前の方式の証明書、HPKE の状態、作成済みの description を破棄します（[packages/webrtc/src/secureTransportManager.ts:106](review-diff:packages/webrtc/src/secureTransportManager.ts:113)、[packages/webrtc/src/peerConnection.ts:912](review-diff:packages/webrtc/src/peerConnection.ts:923)）。

確認方法: [packages/webrtc/tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts:54](review-file:packages/webrtc/tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts:54)

### 再レビューで直した内容（4 回）

いずれも実験モード、または実験モードへの切り替えだけに影響します。詳細はチケットの「再レビュー対応の記録」にあります。

| 回 | 主な欠陥と修正 |
| --- | --- |
| 1 | PSK server が ServerHello の送信に失敗すると、PSK を知らない相手が接続できた。消去を送信完了後に移した |
| 1 | transport を作り直すと HPKE の鍵が無く、`required` が ECDSA で接続する経路があった |
| 2 | 全 m-line の停止後に以後の offer が拒否された。方式を変えても前の状態が残った。早着 SRTP を捨てていた |
| 3 | 早着 SRTP の handler で停止しても DTLS socket が作られた。方式の変更後に古い offer を再利用した |
| 4 | DTLS 完了前の ICE restart で受信 SRTP が捨てられた。未使用の鍵が消されなかった。`preferred` の fallback 後に `warp.earlyMediaPolicy` が効かなかった |

### 具体例: `sdp-hpke-required` で映像と DataChannel をつなぐ

1. 両側を `protocolVersions: [1.3]`、`bundlePolicy: "max-bundle"` で作ります。章 6 の検証を通ります。
2. `createOffer()` が `a=hpke:pk` を載せ、fingerprint を外します（章 4 ①）。
3. answerer がカプセル化して `a=hpke:enc` を返し、local answer の適用で transport に鍵を入れます（章 4 ②④）。
4. offerer が remote answer を適用して同じ鍵を得ます（章 4 ③④）。
5. ICE の経路ができると SRTP が流れます。answer より先に届いた SRTP は保持されます（章 5 ①②）。
6. DTLS は PSK で handshake します（章 3）。完了後に DataChannel が開き、stats は `warpPeerAuthentication: "psk"` になります。

## 4. 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 次は A2 を推奨 | SDP、ICE restart、BUNDLE、SRTP の鍵導出が変わらず、BoringSSL の DTLS 層と相互接続できる | A1 は転送量が約 5 KB 多く、検証されない署名が増える |
| B は試作のまま | メディアが 1 RTT 早く転送量も小さいが、草案が骨子だけで相互接続の相手を作れない | B を推奨方式にする |
| HPKE を自前で最小実装 | `packages/dtls` は依存 0 を保つ | 外部ライブラリの追加 |
| 鍵交換は 1 接続 1 transport | SRTP 鍵の再利用の扱いが草案で未定 | 非 BUNDLE、re-keying、`pranswer` への対応 |

主な測定値は次のとおりです（片道遅延 50 ms、損失なし、60 回の中央値、offerer の初回メディア受信まで）。

| 基準 | A1 | A2 | B |
| --- | --- | --- | --- |
| 315 ms | 313 ms | 312 ms | 209 ms |

5% 損失では、同じ値が基準 322 ms、A2 365 ms、B 211 ms でした（100 回）。全表と前提は [docs/security/post-quantum-peer-authentication.md](review-file:docs/security/post-quantum-peer-authentication.md) にあります。接続時間の表は測定後の修正（ML-DSA 証明書生成の余分な鍵生成、約 0.1 ms の削減）を反映していないと、レポートに明記されています。

## 5. レビュアーが確認すべき点とリスク

- **信頼の前提**: B はメディアを含むすべてが SDP の交換 1 回に依存します。SDP を改ざんできる攻撃者は中間者になれます。`preferred` は offer から `a=hpke` を消されると証明書認証に落ちます。避けるには `required` を使うか、`warpPeerAuthentication` を確認します。
- **暗号コードの独自実装**: HPKE、PSK binder、RFC 9925 証明書は自前の実装です。**人間の暗号専門家によるレビューは受けていません。**再レビューで使ったのは AI エージェントです。
- **仮決めの点**: `info` と exporter context の符号化、KEM 名、`0x0904` は標準化で変わる可能性があります。
- **公開 API の追加**: `PeerConfig.dtls.peerAuthentication`、`RTCDtlsTransport.generateCertificate()` の引数、`isMlDsa44Supported()`、stats の `warpPeerAuthentication`、`SDP_PARSE_LIMITS` の 2 項目です。
- **既定動作に触れるコード**: 次の共通経路を変更しています。
  - `RTCDtlsTransport.start()` の検査順（[packages/webrtc/src/transport/dtls.ts:716](review-diff:packages/webrtc/src/transport/dtls.ts:718)）
  - DTLS server flight の分割（[packages/dtls/src/engine/v1_3/flight/server/flight4.ts:600](review-diff:packages/dtls/src/engine/v1_3/flight/server/flight4.ts:600)）
  - `a=hpke` を SDP パーサーが読み、無効時は空にする処理
- **残る制約**: HRR 後の ServerHello や暗号化フライトの送信に失敗すると、handshake は回復しません。証明書認証でも同じで、本チケットでは変えていません。
- **範囲外の既存不具合（未修正）**: 拒否済みの m-line を再掲する offer の適用後、`createAnswer()` の前に同じ種類の transceiver を足すと `createAnswer()` が失敗します。`classic` でも起きます。

## 6. 検証結果

以下はチケットに記録された実装時の結果です。**この解説の作成では、テストを再実行していません。**最後の記録は `c68b6a01e` に未コミットの修正を加えた状態のもので、その修正は現在の `0e4197ba0` にあたります。

| 検証 | 記録された結果 |
| --- | --- |
| `test:small` の全項目（2 系統に分割） | 終了コード 0（dtls 2935、webrtc 7750 合格） |
| `pbt:deep`（webrtc: `sdpHpkeMedia`、`sdpHpkeRenegotiation` 各 200 seed、既定 + `sdpHpke`） | 失敗 0、flaky 0 |
| `wpt` / `sans-io:scriptc` | 終了コード 0 / OK |
| E2E（Chromium、Firefox） | 各 15 件合格。[e2e/tests/datachannel/peerAuthentication.test.ts](review-file:e2e/tests/datachannel/peerAuthentication.test.ts) は未対応の組み合わせで失敗することを確認 |
| `pbt:deep`（dtls）/ `test:boringssl:docker` | 4 回目は未実行（`packages/dtls` の変更なし）。以前の結果は失敗 0 / 29 件合格 |
| `doc:check` | 最後の修正後は未実行（`npm run doc` で再生成済み） |

2027-01-02 に受け入れテストの追加とテストの PBT 化を行い、`type:all`、`test:small`、`sans-io:scriptc`、変更したスイートの `pbt:deep` が終了コード 0 でした。E2E、WPT、`doc:check` は再実行していません。

未実施は、Pion との接続確認と、人間の専門家によるレビューです。
