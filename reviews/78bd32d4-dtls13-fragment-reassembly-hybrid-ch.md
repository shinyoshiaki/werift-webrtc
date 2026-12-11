---
ide:
  viewer: review-document
  version: 1
  title: "DTLS 1.3 断片再構成の堅牢化と hybrid ClientHello"
  dock: right
  baseCommit: "c04a566f6756f81d5a7cf417de6848d961684634"
---
# DTLS 1.3: 断片再構成の堅牢化と hybrid ClientHello の相互運用性

## 1. 概要

このチケットでは次の 5 つを変更しました。

- **断片の再構成**: DTLS 1.3 エンジンの断片再構成を、DTLS 1.2 で堅牢化済みの `HandshakeReassembler` に一本化しました。正当な相手が同じ断片を何度再送しても、接続が fatal alert で切れなくなります。
- **hybrid ClientHello**: `"hybrid-preferred"` の werift client は、最初の ClientHello（CH1）に X25519 の key_share だけを載せます。CH1 は 1 datagram（約 250 B）に収まり、断片化された CH1 を拒否するサーバ（wolfSSL の既定など）とも接続できます。hybrid を望むサーバは HelloRetryRequest（HRR）で要求します。
- **SPED では HRR の往復を省く**（ユーザー指摘で追加）: `sped: true` で、相手の SDP が SPED を広告しているときだけ、CH1 を従来の 2 share（X25519MLKEM768 + X25519）に戻します。SPED で HRR が起きると ICE Binding 上の往復が 1 回増えるためです。
- **TURN 経由の確認**: 2 share の CH1 が TURN（UDP / TCP / TLS）を通る経路を、ローカル TURN で確かめました。werift 側の修正は不要でした。
- **Playwright とガイド**: Playwright を 1.65.2（Chromium 159 / Firefox 159）に更新しました。`docs/security/post-quantum(.ja).md` は、利用者向けの移行ガイドに書き直しました。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/dtls/tests/handshake/tls13/acceptance.test.ts](review-file:packages/dtls/tests/handshake/tls13/acceptance.test.ts)（6 件、約 0.4 秒。`cd packages/dtls && npx vitest run tests/handshake/tls13/acceptance.test.ts`）

| テスト | 確認すること |
| --- | --- |
| (classic / hybrid-preferred) 2章: 断片を 70 回ずつ重複させる経路 | 範囲の上限（64）を超える重複でもハンドシェイクが完了し、データが往復する |
| 2章: 未完成メッセージの断片の繰り返し | 接続中にバッファの上限（8 件）を超える断片が届いても fatal alert で切れない |
| (3 種類の server) 3章: hybrid-preferred の client | 断片化された CH1 を拒否する server（classic / hybrid 優先）と、CH2 の先頭断片で cookie を検証する server に接続し、相手の優先グループ（hybrid は HRR 経由）で交渉する |

実装を 1 か所ずつ壊すと必ずどれかが落ち、修正前の `731be56bd` では 6 件すべてが失敗します（チケット 7.13）。

## 2. 修正前の問題と修正後の仕組み

### 2.1 重複断片による切断

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-danger)">Before: 重複も上限に数えて切断</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="Before: duplicate fragments cause fatal alert">
<g font-size="12" fill="var(--review-fg)">
<rect x="10" y="10" width="280" height="36" rx="6" fill="none" stroke="var(--review-border)"/><text x="20" y="33">暗号化レコード（同じ断片の再送）</text>
<line x1="150" y1="46" x2="150" y2="66" stroke="var(--review-muted)"/>
<rect x="10" y="66" width="280" height="36" rx="6" fill="none" stroke="var(--review-border)"/><text x="20" y="89">record-rx reassemble: parts.push</text>
<line x1="150" y1="102" x2="150" y2="122" stroke="var(--review-danger)"/>
<rect x="10" y="122" width="280" height="36" rx="6" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="20" y="145">parts.length ≥ 64 → throw</text>
<line x1="150" y1="158" x2="150" y2="178" stroke="var(--review-danger)"/>
<rect x="10" y="178" width="280" height="50" rx="6" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="20" y="198">failAuthenticatedHandshake</text><text x="20" y="215" fill="var(--review-danger)">→ alert 40 で切断</text>
</g></svg></div>
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-success)">After: 範囲をマージし、捨てるのは断片だけ</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="After: ranges merged, only the fragment dropped">
<g font-size="12" fill="var(--review-fg)">
<rect x="10" y="10" width="280" height="36" rx="6" fill="none" stroke="var(--review-border)"/><text x="20" y="33">暗号化レコード（同じ断片の再送）</text>
<line x1="150" y1="46" x2="150" y2="66" stroke="var(--review-muted)"/>
<rect x="10" y="66" width="280" height="36" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="20" y="89">HandshakeReassembler.addFrom</text>
<line x1="150" y1="102" x2="150" y2="122" stroke="var(--review-success)"/>
<rect x="10" y="122" width="280" height="36" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="20" y="145">受信済み範囲をマージ（重複は数えない）</text>
<line x1="150" y1="158" x2="150" y2="178" stroke="var(--review-success)"/>
<rect x="10" y="178" width="280" height="50" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="20" y="198">上限超過・不一致は「その断片だけ」破棄</text><text x="20" y="215">レコードは ACK せず replay 記録も外す</text>
</g></svg></div>
</div>

図: 同じ「重複断片を含む再送」が、修正前は上限 64 に数えられて切断に至り、修正後は範囲のマージで吸収されます。断片を捨てたレコードは ACK しないので、相手の再送で回収できます。

- 再構成の本体は [packages/dtls/src/record/message/reassembler.ts:215](review-diff:packages/dtls/src/record/message/reassembler.ts:commit:56c726341:215)、DTLS 1.3 からの呼び出しは [packages/dtls/src/engine/v1_3/record-rx.ts:1074](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:commit:7b142c36b:1074) です。

### 2.2 CH1 の大きさ

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-danger)">Before: CH1 が 2 datagram</b>
<svg viewBox="0 0 300 120" width="100%" role="img" aria-label="Before: two-datagram ClientHello">
<g font-size="12" fill="var(--review-fg)">
<rect x="10" y="10" width="135" height="40" rx="6" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="18" y="35">CH1 断片 1/2</text>
<rect x="155" y="10" width="135" height="40" rx="6" fill="none" stroke="var(--review-danger)" stroke-width="2"/><text x="163" y="35">CH1 断片 2/2</text>
<text x="10" y="75">key_share: X25519MLKEM768 + X25519（約 1.5 KB）</text>
<text x="10" y="100" fill="var(--review-danger)">断片化 CH1 を拒否するサーバとは接続不可</text>
</g></svg></div>
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-success)">After: CH1 は 1 datagram</b>
<svg viewBox="0 0 300 120" width="100%" role="img" aria-label="After: one-datagram ClientHello">
<g font-size="12" fill="var(--review-fg)">
<rect x="10" y="10" width="135" height="40" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="18" y="35">CH1（約 250 B）</text>
<text x="10" y="75">supported_groups: hybrid 先頭 / share: X25519 のみ</text>
<text x="10" y="100" fill="var(--review-success)">hybrid 非対応 → HRR なし / hybrid 優先 → HRR で CH2</text>
</g></svg></div>
</div>

図: client が送る key_share を減らし、CH1 を MTU 内に収めます。hybrid を望むサーバだけが HRR で 1 往復を足します。

- share の選び方は [packages/dtls/src/cipher/tls13/keyExchange.ts:229](review-diff:packages/dtls/src/cipher/tls13/keyExchange.ts:commit:f03d8f2e1:229) の `initialKeyShareGroups` です。

### 2.3 SPED での HRR の往復（ユーザー指摘で追加）

2.2 の変更で、SPED でも HRR が必ず起きるようになっていました。SPED では DTLS のフライトが ICE Binding の要求・応答に載るので、HRR は Binding の往復を 1 回増やします。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-danger)">Before（2.2 の直後）: SPED でも X25519 だけ</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="Before: SPED with HelloRetryRequest">
<g font-size="11" fill="var(--review-fg)">
<text x="20" y="16">werift client</text><text x="200" y="16">server（werift / Chromium）</text>
<line x1="50" y1="24" x2="50" y2="240" stroke="var(--review-border)"/><line x1="250" y1="24" x2="250" y2="240" stroke="var(--review-border)"/>
<line x1="50" y1="45" x2="250" y2="65" stroke="var(--review-muted)"/><text x="60" y="44">Binding req: CH1（X25519 のみ）</text>
<line x1="250" y1="85" x2="50" y2="105" stroke="var(--review-danger)" stroke-width="2"/><text x="60" y="88" fill="var(--review-danger)">Binding resp: HelloRetryRequest</text>
<line x1="50" y1="125" x2="250" y2="145" stroke="var(--review-danger)" stroke-width="2"/><text x="60" y="124" fill="var(--review-danger)">Binding req: CH2（hybrid、断片化）</text>
<line x1="250" y1="165" x2="50" y2="185" stroke="var(--review-muted)"/><text x="60" y="168">Binding resp: ServerHello … Finished</text>
<line x1="50" y1="205" x2="250" y2="225" stroke="var(--review-muted)"/><text x="60" y="204">Binding req: client Finished</text>
</g></svg></div>
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-success)">After: 相手が SPED を広告していれば 2 share</b>
<svg viewBox="0 0 300 250" width="100%" role="img" aria-label="After: SPED without HelloRetryRequest">
<g font-size="11" fill="var(--review-fg)">
<text x="20" y="16">werift client</text><text x="200" y="16">server（werift / Chromium）</text>
<line x1="50" y1="24" x2="50" y2="240" stroke="var(--review-border)"/><line x1="250" y1="24" x2="250" y2="240" stroke="var(--review-border)"/>
<line x1="50" y1="45" x2="250" y2="65" stroke="var(--review-success)" stroke-width="2"/><text x="60" y="44" fill="var(--review-success)">Binding req: CH1（hybrid + X25519、断片化）</text>
<line x1="250" y1="85" x2="50" y2="105" stroke="var(--review-muted)"/><text x="60" y="88">Binding resp: ServerHello … Finished</text>
<line x1="50" y1="125" x2="250" y2="145" stroke="var(--review-muted)"/><text x="60" y="124">Binding req: client Finished</text>
<text x="60" y="190" fill="var(--review-success)">HRR と CH2 の 1 往復がなくなる</text>
</g></svg></div>
</div>

図: 同じ SPED 接続の Binding 交換です。After では HRR → CH2 の往復がなくなります。

測定値（werift 同士、受信 datagram に片道遅延を入れた一時テスト）では、DTLS の完了までの時間は次のとおりでした。ICE の検査と重なる分があるので丸 1 RTT にはなりませんが、RTT に比例して差が広がります。

<div style="font-family:var(--review-font);font-size:12px;color:var(--review-fg);display:grid;grid-template-columns:150px 1fr 60px;gap:6px 8px;align-items:center;max-width:620px">
<span>RTT 100 ms・2 share</span><div style="height:14px;width:44.5%;background:var(--review-success);border-radius:3px"></div><span>229 ms</span>
<span>RTT 100 ms・HRR あり</span><div style="height:14px;width:50.6%;background:var(--review-danger);border-radius:3px"></div><span>260 ms</span>
<span>RTT 200 ms・2 share</span><div style="height:14px;width:84.0%;background:var(--review-success);border-radius:3px"></div><span>432 ms</span>
<span>RTT 200 ms・HRR あり</span><div style="height:14px;width:100%;background:var(--review-danger);border-radius:3px"></div><span>514 ms</span>
</div>

図: DTLS 完了までの時間（RTT 100 ms は 10 回、200 ms は 5 回の代表値）。遅延なしのループバックでは差はありませんでした（約 24 ms）。

2 share に戻す条件は次の判定です。

<div style="font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<svg viewBox="0 0 640 190" width="100%" role="img" aria-label="Key share decision for SPED">
<g font-size="12" fill="var(--review-fg)">
<rect x="10" y="20" width="170" height="44" rx="6" fill="none" stroke="var(--review-border)"/><text x="20" y="40">DTLS client・SPED 経路</text><text x="20" y="56">keyExchange = hybrid-preferred？</text>
<rect x="230" y="20" width="190" height="44" rx="6" fill="none" stroke="var(--review-accent)" stroke-width="2"/><text x="240" y="40">remote の a=ice-options に</text><text x="240" y="56">sped / googspedv1 / goog-sped-v1？</text>
<rect x="470" y="10" width="160" height="40" rx="6" fill="none" stroke="var(--review-success)" stroke-width="2"/><text x="480" y="34" fill="var(--review-success)">2 share（HRR なし）</text>
<rect x="470" y="90" width="160" height="56" rx="6" fill="none" stroke="var(--review-warning)" stroke-width="2"/><text x="480" y="110">X25519 のみ（従来）</text><text x="480" y="126" fill="var(--review-muted)">fallback で同じ CH1 を</text><text x="480" y="140" fill="var(--review-muted)">direct DTLS に送るため</text>
<line x1="180" y1="42" x2="230" y2="42" stroke="var(--review-muted)"/><text x="190" y="36" font-size="10">yes</text>
<line x1="420" y1="34" x2="470" y2="30" stroke="var(--review-success)"/><text x="432" y="26" font-size="10">yes</text>
<line x1="420" y1="56" x2="470" y2="110" stroke="var(--review-warning)"/><text x="432" y="92" font-size="10">no</text>
<line x1="95" y1="64" x2="95" y2="170" stroke="var(--review-muted)"/><line x1="95" y1="170" x2="470" y2="170" stroke="var(--review-muted)"/><text x="105" y="164" font-size="10">no → 既定の規則（2.2）</text>
</g></svg>
</div>

図: 判定は client 側の SPED 経路（`startWithSped`）だけで行います。server と非 SPED 経路は変わりません。

- 判定の関数は [packages/webrtc/src/transport/dtls-types.ts:75](review-diff:packages/webrtc/src/transport/dtls-types.ts:commit:9e7f89088:75) の `dtlsSpedKeyShareGroups` です。
- client の生成時に渡すのは [packages/webrtc/src/transport/dtls.ts:915](review-diff:packages/webrtc/src/transport/dtls.ts:commit:9e7f89088:915) です。

### 2.4 TURN 経由になる場合（確認のみ・修正なし）

相手が SPED を広告していても、ICE が relay の pair を選ぶと、DTLS は同じ CH1 を direct に送ります（SPED は relay を運びません）。このため 2 share の CH1 が TURN を通ります。これはこのチケット以前と同じ挙動です。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:12px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-warning);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-warning)">Firefox bug 2047968 の事例</b>
<svg viewBox="0 0 300 130" width="100%" role="img" aria-label="Firefox large datagram over TURN">
<g font-size="11" fill="var(--review-fg)">
<rect x="10" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="18" y="41">Firefox</text>
<rect x="115" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="122" y="41">TURN</text>
<rect x="220" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="232" y="41">peer</text>
<line x1="80" y1="37" x2="115" y2="37" stroke="var(--review-muted)"/><text x="78" y="72">TCP/TLS:443</text>
<line x1="185" y1="37" x2="220" y2="37" stroke="var(--review-danger)" stroke-width="2"/><text x="180" y="72" fill="var(--review-danger)">UDP 1452 B</text>
<text x="10" y="100" fill="var(--review-danger)">CH の datagram が大きく、TURN から先で</text><text x="10" y="116" fill="var(--review-danger)">IP 断片化が疑われた（原因は未確定）</text>
</g></svg></div>
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-success)">werift: datagram は 1200 B 以下</b>
<svg viewBox="0 0 300 130" width="100%" role="img" aria-label="werift small datagrams over TURN">
<g font-size="11" fill="var(--review-fg)">
<rect x="10" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="18" y="41">werift</text>
<rect x="115" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="122" y="41">TURN</text>
<rect x="220" y="20" width="70" height="34" rx="6" fill="none" stroke="var(--review-border)"/><text x="232" y="41">peer</text>
<line x1="80" y1="37" x2="115" y2="37" stroke="var(--review-muted)"/><text x="72" y="72">UDP/TCP/TLS</text>
<line x1="185" y1="37" x2="220" y2="37" stroke="var(--review-success)" stroke-width="2"/><text x="180" y="72" fill="var(--review-success)">UDP ≤ 1200 B</text>
<text x="10" y="100" fill="var(--review-success)">TURN の包みと IP/UDP ヘッダを足しても</text><text x="10" y="116" fill="var(--review-success)">1500 B に収まる（datagram が 1→2 個になるだけ）</text>
</g></svg></div>
</div>

図: Firefox の事例と werift の違いは、1 datagram の大きさです。

- relay だけで接続するテストを、client ↔ TURN を UDP / TCP / TLS で切り替える 3 件にしました: [packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:229](review-diff:packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:commit:a5fa8fc9b:229)。TURN へ DTLS を運んだ transport のクラス、CH1 が message_seq 0 だけ（HRR なし）の複数断片であること、DTLS datagram が 1200 B 以下であること、両側が relay の pair で X25519MLKEM768 になることを確かめます。
- TURN 経由の DTLS を記録する Arrange は [packages/webrtc/tests/integrate/dtlsHybridArrange.ts:264](review-file:packages/webrtc/tests/integrate/dtlsHybridArrange.ts:264) の `recordRelayedDtls` です。

## 3. 主要変更

### 3.1 再構成の共通化

- `HandshakeReassembler` に 1.3 向けの options を足しました: [packages/dtls/src/record/message/reassembler.ts:126](review-file:packages/dtls/src/record/message/reassembler.ts:126)。`onFull: "refuse-new"` / `lifetimeFrom: "create"` / `onInvalidFragment: "drop-fragment"` と、送信元ごとの受信バイト数を記録する `addFrom` です。
- 1.3 側の上限は [packages/dtls/src/engine/v1_3/types.ts:64](review-file:packages/dtls/src/engine/v1_3/types.ts:64) の `DTLS13_REASSEMBLER_OPTIONS` にまとめました。以前の `MAX_FRAGMENTS_PER_MESSAGE`（parts 数）は、重複を数えない `MAX_FRAGMENT_RANGES_PER_MESSAGE` に置き換えています。
- 独自の `fragmentBuffer` と自前の `reassemble` は削除し、[packages/dtls/src/engine/v1_3/connection-base.ts:253](review-file:packages/dtls/src/engine/v1_3/connection-base.ts:253) の `reassembler` を使います。

### 3.2 破棄した断片の回収（1 回目のレビュー指摘への対応）

- 不一致・範囲数超過の断片は、その断片だけを捨てます。受信済みで相手が ACK 済みとみなすバイトは残します（`dropInvalid`、[packages/dtls/src/record/message/reassembler.ts:370](review-diff:packages/dtls/src/record/message/reassembler.ts:commit:56c726341:370)）。
- 1 レコード内に捨てた断片があれば、そのレコードを ACK しません。replay window の受信済み記録はそのまま残し（RFC 9147 §4.5.1）、送信側が新しいレコード番号で送る再送（3.3d）を再処理します: [packages/dtls/src/engine/v1_3/record-rx.ts](review-file:packages/dtls/src/engine/v1_3/record-rx.ts)。
- 長さ 0 の断片（未処理メッセージの一部）は「捨てた断片」に数えません（2 回目の指摘への対応）: [packages/dtls/src/engine/v1_3/record-rx.ts:906](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:commit:7b142c36b:906)。
- 断片ヘッダの構造検証は、処理済みメッセージの判定より前に行います（`assertFragmentHeader`、[packages/dtls/src/engine/v1_3/record-rx.ts:932](review-file:packages/dtls/src/engine/v1_3/record-rx.ts:932)）。認証済みレコードの矛盾したヘッダは従来どおり fatal です。

### 3.3 hybrid ClientHello と `keyShareGroups`

- 公開オプション `keyShareGroups` を足しました（[packages/dtls/src/socket.ts:2367](review-file:packages/dtls/src/socket.ts:2367)）。検証は [packages/dtls/src/cipher/tls13/keyExchange.ts:178](review-diff:packages/dtls/src/cipher/tls13/keyExchange.ts:commit:7b142c36b:178) の `assertDtls13KeyShareGroups` です。空・重複・`namedGroups` 外・未対応ランタイムの hybrid・`namedGroups` と逆の順序（RFC 8446 §4.2.8）は constructor で throw します。server では検証するだけで使いません。
- dual-stack（`[1.3, 1.2]`）の cookie ClientHello も同じ規則で作り、MTU 内の 1 datagram に収めます（[packages/dtls/src/client.ts:897](review-file:packages/dtls/src/client.ts:897)）。

### 3.3b CH2 の cookie を key_share より前へ（確認レビューの指摘への対応）

- cookie は拡張の最後にあり、既定の mtu で断片化される hybrid の CH2（1,409 B）では先頭断片（1,175 B）が `key_share` の途中で終わり、cookie はオフセット約 1,300 からでした。先頭断片だけで cookie を検証するステートレスな wolfSSL（`WOLFSSL_DTLS_CH_FRAG`、wolfSSL #11697）は、この CH2 を毎回捨てます。
- cookie を `supported_versions` の直後に移しました（[flight1.ts](review-file:packages/dtls/src/engine/v1_3/flight/client/flight1.ts)）。実測で `supported_versions` は 44〜51、cookie は 51〜161 で、先頭断片に収まります。werift server の CH1 / CH2 比較は順序に依存しません。
- 模擬 `createStatelessCookieServerFilter`（[tests/hybrid13.ts](review-file:packages/dtls/tests/hybrid13.ts)）と `self13_hybrid.test.ts`「a stateless cookie server that verifies the cookie from the first ClientHello fragment」（1.3 のみ / dual-stack）で固定しました。修正前の `flight1.ts` では 2 件ともタイムアウトで失敗します。
- `packages/webrtc/README.md` の「hybrid-preferred は両 share を送る」という記述を、既定は X25519 だけ、SPED を広告する相手にだけ両 share、に直しました（`doc/README.md` も再生成）。

### 3.3c ICE 上の cookie HRR と SPED テストの timeout（確認レビューの指摘への対応）

- 指摘の 3 件の timeout は develop（`f498247af`）でも同じく失敗する既存の問題で、ネットワーク・インタフェースが複数あるホストで出ます。
- cookie HRR: ICE では cookie が CH1 の送信元アドレスに結び付いていて、CH2 までに nominated pair が変わると拒否されていました。DTLS 1.2 と同じく、`authenticated-single-peer` では cookie をアドレスに結び付けないようにしました（[connection-base.ts](review-file:packages/dtls/src/engine/v1_3/connection-base.ts) `cookiePeerKey`）。UDP（`datagram-address`）では従来どおりです。
- SPED の 2 件: pc2 が `setLocalDescription` の中で ClientHello 入りの Binding を送るのに、テストの spy がその後に入っていました。既存の `spyWhenReady` を先に入れるように直しました（テストのみ）。
- epoch 0 の平文レコードは replay window を使わないので、満杯で捨てた ClientHello レコードは同じ番号の再送で再構成されます（テストで固定）。

### 3.3d 送信元ごとの epoch 0 再構成と、再送のレコード番号（確認レビューの指摘への対応）

- 共通化した再構成のキーが送信元を含まず、cookie 交換前の UDP server では、別の接続試行の同じ形の ClientHello（完全版）が受信途中の断片を消していました。`"datagram-address"` の epoch 0 では送信元をキーに含め（`HandshakeFragmentSource.scope`）、上限は共有のままにしました。ICE（`authenticated-single-peer`）では含めず、pair が変わっても断片をまとめます: [reassembler.ts](review-file:packages/dtls/src/record/message/reassembler.ts)、[record-rx.ts](review-file:packages/dtls/src/engine/v1_3/record-rx.ts)。
- 断片を保持できなかったレコードの番号を replay window から外す処理をやめ、送信側が再送のたびに新しいレコード番号で保護し直すようにしました（RFC 9147 §5.2）。以前の番号の ACK も有効です: [flight-tx.ts](review-file:packages/dtls/src/engine/v1_3/flight-tx.ts) `renumberPendingFlight`。16 KB 証明書のフライトで前半を落とすテストは、振り直しがないと timeout します。

### 3.3e 大きな再送 datagram の再 ACK と、ガイドのシグナリング認証（確認レビューの指摘への対応）

- datagram 単位の再 ACK が `sendAck()` を 1 回しか呼ばず、33 レコード以上の datagram を同じ番号で再送されると毎回先頭 32 件だけを ACK していました。キューが空になるまで MTU 内の ACK を続けて送ります: [record-rx.ts](review-file:packages/dtls/src/engine/v1_3/record-rx.ts) `sendQueuedAcks`。
- 移行ガイド（日英）で、シグナリングの鍵交換とサーバ認証の保護範囲を分け、長期間使う ECDSA / RSA の HTTPS 証明書が残る構成の制約をチェックリストに加えました。

### 3.3f 部分メッセージの失効と閉塞（再レビュー時の追加対応・チケット 7.12）

部分メッセージの寿命と閉塞について、ハンドシェイクが止まる 2 件を直しました。公開 API は変わりません。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:var(--review-font);font-size:13px;color:var(--review-fg)">
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-danger);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-danger)">Before</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>epoch 1 以上: 断片 A を受信して ACK（相手は A を再送しない）</li>
<li><code>FRAGMENT_TTL_MS</code>（30 秒）で部分メッセージを破棄</li>
<li>欠けた断片 B が 35 秒後に届いても A が無く、完成しない（timeout）</li>
<li>epoch 0: 古い部分 CH の断片と新しい CH1 の断片が食い違い、<code>drop-fragment</code> で新しい試行が塞がる。古い先頭と新しい残りの混合も作れる</li>
</ol>
</div>
<div style="border:1px solid var(--review-border);border-left:4px solid var(--review-success);border-radius:8px;padding:10px;background:var(--review-surface)">
<b style="color:var(--review-success)">After</b>
<ol style="margin:6px 0 0 18px;padding:0">
<li>epoch 1 以上: 断片 A を受信して ACK</li>
<li><code>lifetimeMs</code> = <code>AUTHENTICATED_FRAGMENT_TTL_MS</code>（400 秒）で保持</li>
<li>B が 35 秒後に届いて完成する</li>
<li>epoch 0（送信元ごと）: 食い違う断片で <code>restartOnConflict</code> が部分メッセージを作り直し、新しい CH1 だけが完成する</li>
</ol>
</div>
</div>

*図: 認証済み epoch の寿命（上の 1〜3）と epoch 0 の閉塞（4）の Before / After。赤が失敗する経路、緑が修正後の経路です。*

- **認証済み epoch の寿命**: ACK 済みの断片は相手が再送しないので、部分メッセージは相手が残りを再送し得る間は生きている必要があります。`HandshakeFragmentSource.lifetimeMs` で部分メッセージごとの寿命を渡せるようにし、DTLS 1.3 engine は epoch 1 以上で 400 秒を渡します（werift の再送は 1+2+4+8+16+32+5×60 = 363 秒続く）。起点は作成時刻のままで、epoch 0 は 30 秒のままです: [reassembler.ts:91](review-diff:packages/dtls/src/record/message/reassembler.ts:91)、[types.ts:69](review-diff:packages/dtls/src/engine/v1_3/types.ts:69)、[record-rx.ts:1150](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:1150)。
- **epoch 0 の再開**: `"datagram-address"` の epoch 0 では、食い違う断片はその送信元の新しい ClientHello です。epoch 0 の断片は ACK されず client が全断片を再送するので、部分メッセージを作り直しても失うバイトはありません。`restartOnConflict` が受信済みの範囲・送信元ごとの受信量・作成時刻をリセットします: [reassembler.ts:344](review-diff:packages/dtls/src/record/message/reassembler.ts:344)、[record-rx.ts:1160](review-diff:packages/dtls/src/engine/v1_3/record-rx.ts:1160)。認証済み epoch、ICE（`authenticated-single-peer`）、DTLS 1.2 は従来どおりです。
- **採らなかった案**: 寿命を「最終更新から」数える案は、RTO が 60 秒まで伸びるので不足し、延命攻撃への対策も弱まります。食い違い時にメッセージを捨てる案は、新しい試行の最初の断片も失うので採りませんでした。
- テスト: [fragment_ttl.test.ts](review-file:packages/dtls/tests/handshake/tls13/fragment_ttl.test.ts)、[fragment_reassembly.test.ts](review-file:packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts)、[reassembler.test.ts](review-file:packages/dtls/tests/record/message/reassembler.test.ts)。

### 3.3g Pion / Chromium（BoringSSL）との相互接続試験（ユーザー依頼・チケット 7.14）

- **Pion**: [sped-pion-webrtc.test.ts](review-file:packages/webrtc/tests/integrate/sped-pion-webrtc.test.ts) に、pion/dtls v4（DTLS 1.3、X25519MLKEM768 を優先）との組み合わせ 24 件を足しました（`keyExchange` × SPED あり / なし × DTLS の役割、X25519 のみの Pion、DTLS 1.2 のみの Pion）。ハーネスは環境変数で切り替えます: [main.go](review-file:packages/webrtc/tools/pion-webrtc-sped/main.go)。
- **見つけて直した不具合**: DTLS 1.2 のみの Pion に `[1.3, 1.2]` の dual-stack client が接続できませんでした（develop でも同じ）。cookie 付き ClientHello が `message_seq` 0 で、pion/dtls は RFC 6347 §4.2.2 どおり 1 を求めるためです。ICE（`authenticated-single-peer`）では 1 で送り、素の UDP では偽の HVR と DTLS 1.3 server の競合に備えて 0 のままにしました: [client.ts:878](review-file:packages/dtls/src/client.ts:878)、[self12_dual_cookie_message_seq.test.ts](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts)。
- **Chromium（BoringSSL）**: ロス・重複・小さい MTU の 8 件を足し、ハーネスが BoringSSL の再送タイマーを動かすようにしました: [interop.test.ts](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts)、[dtls13_echo.c](review-file:packages/dtls/tools/boringssl-dtls13/native/dtls13_echo.c)。werift 側の不具合は見つかりませんでした。
- **直していないもの**: SPED で werift が client のときにときどき `fallback` になる件（develop でも起きる）と、Chrome の `ice/nomination` 2 件（develop でも失敗。Chrome が prflx の address を空で返す）。

### 3.3h cookie ClientHello の `message_seq` と、平文の hello の破棄（チケット 7.15）

- 常に `message_seq` 1 にする案を BoringSSL で確かめたところ、偽の HelloVerifyRequest との競合で BoringSSL が `EXCESS_HANDSHAKE_DATA` で切断したため、client は 3.3g のまま（ICE では 1、素の UDP では 0）にしました: [interop.test.ts](review-file:packages/dtls/tests/e2e/boringssl/interop.test.ts)。
- werift の DTLS 1.3 engine は、hello の段階を過ぎた後の新しい平文の hello を alert なしで捨てるようにしました: [record-rx.ts](review-file:packages/dtls/src/engine/v1_3/record-rx.ts)、[fragment_reassembly.test.ts](review-file:packages/dtls/tests/handshake/tls13/fragment_reassembly.test.ts)。
- 古い werift（0.19.9〜0.29.3 の 5 版）との 42 件と、develop との 161 件が接続しました。

### 3.3i 追加要件: SPED なしで CH1 を 2 share にする `PeerConfig.dtls.hybridKeyShares`（チケット 2B / 7.16）

- `"auto"`（既定）は従来どおり、`"hybrid-and-x25519"` は SPED の有無にかかわらず `"hybrid-preferred"` の CH1 を X25519MLKEM768 + X25519 にします。`hybrid-preferred` 以外との組み合わせと、DTLS transport 作成後の変更は例外です: [peerConfig.ts](review-file:packages/webrtc/src/api/peerConfig.ts)、[dtls-types.ts](review-file:packages/webrtc/src/transport/dtls-types.ts)。
- テスト: [dtlsHybridKeyExchange.test.ts](review-file:packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts)（CH1 の断片数と HRR の有無、classic server、設定の検証）、[spedKeyShareProperty.test.ts](review-file:packages/webrtc/tests/pbt/spedKeyShare/spedKeyShareProperty.test.ts)、Chromium の DTLS スイートの case（[e2e/tests/dtls/fixture.ts](review-file:e2e/tests/dtls/fixture.ts)）。

### 3.4 SPED での 2 share（2.3）

- 判定と受け渡しは 2.3 のとおりです。`PeerConfig.dtls.keyExchange` の JSDoc（[packages/webrtc/src/api/peerConfig.ts:318](review-file:packages/webrtc/src/api/peerConfig.ts:318)）、webrtc README、dtls README、changelog に条件を書き、`doc/` を再生成しました。
- `dtlsHybridKeyExchange.test.ts` の SPED テストは 2 件になりました: [packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:189](review-file:packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:189)（SPED を広告する相手には CH1 だけで X25519MLKEM768）と [packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:299](review-file:packages/webrtc/tests/integrate/dtlsHybridKeyExchange.test.ts:299)（offer から `sped` だけを除くと HRR → CH2）。後者の Arrange は [packages/webrtc/tests/integrate/dtlsHybridArrange.ts:109](review-file:packages/webrtc/tests/integrate/dtlsHybridArrange.ts:109) です。
- Chromium SPED E2E に `"hybrid-preferred"` の case を足しました（DataChannel / media、両方向）: [e2e/tests/sped/fixture.ts:39](review-diff:e2e/tests/sped/fixture.ts:commit:9e7f89088:39)。

### 3.5 Playwright 1.65.2 と E2E

- 親リポジトリの 6 か所の `playwright` を `^1.65.2` に更新しました（package.json と各 lock）。7 か所目の mediasoup interop（git submodule）は、submodule 側にコミット `2813127`（ブランチ `ticket/78bd32d4-c1cf-4e43-b9a7-41a6d951f054`、固定の `1.65.2`）を作りました。werift の変更を含む `9665ce9f6` に対して、type / test:small 7 / test:interop 27 / test:browser 10 がすべて pass しています。その後 submodule のブランチを push し、親の gitlink を `2813127` に更新しました（`c04b02d6f`）。CI の `mediasoup-interop` job もこの gitlink で通っています（チケット 7.7）。
- Firefox 159 は既定で hybrid の share を送らないため、E2E の期待値を更新しました: [e2e/tests/datachannel/hybridKeyExchange.test.ts](review-file:e2e/tests/datachannel/hybridKeyExchange.test.ts)。werift が client の `hybrid-preferred` は x25519 になります。

### 3.6 移行ガイドの書き直し（ユーザー依頼）

- [docs/security/post-quantum.ja.md](review-diff:docs/security/post-quantum.ja.md:commit:8f28eddd2) と [docs/security/post-quantum.md](review-diff:docs/security/post-quantum.md:commit:8f28eddd2) を、利用者向けの移行ガイドにしました。確認環境の版、ClientHello の大きさや HRR などのプロトコル内部、テストファイルへの参照、攻撃条件の表と長い分析は削り、要点・設定・チェックリスト・ブラウザの対応状況（利用者に見える結果だけ）を残しました。ClientHello の大きさの説明は `packages/dtls/README.md` と BoringSSL README にだけ残します（チケット 3.7 の指定をこの依頼で変更）。

## 4. 判断理由

- **再構成の共通化**: 1.2 で実績のある範囲マージ、重なりの一致検査、上限処理を再利用します。1.3 だけ別実装にすると、重複の扱いが再びずれます。
- **満杯時は新規を拒否**（`refuse-new`）: 認証前の server で、偽装した送信元が正当な CH の部分エントリを追い出せないようにします。
- **上限超過でも alert を出さない**: DTLS 1.2 と同じ方針です。本文の構造矛盾は、認証済みレコードでは従来どおり fatal です。
- **SPED は「相手の広告」を条件にした理由**: `sped: true` でも、相手が SPED に対応していなければ同じ CH1 をそのまま direct DTLS で送り直します。SPED を有効にしただけで 2 share にすると、断片化 CH1 を拒否する相手への対策が fallback で消えます。SDP で SPED を広告する相手（werift、Chromium、Pion）は SPED の実装を持つ WebRTC スタックです。広告を見落としても X25519 だけになるだけで、接続は失われません。
- **TURN で修正しなかった理由**: Firefox の事例は 1 datagram が大きすぎたことが疑われていますが、werift は 1200 B 以下に分けて送ります。UDP / TCP / TLS の TURN で接続を確かめ、問題は見つかりませんでした。
- **Firefox の期待値を x25519 にした理由**: NSS は client が share を送ったグループをそのまま使います（Firefox 157 で実測）。`PeerConfig.dtls` には CH1 の share を選ぶ公開オプションを足さず、`keyShareGroups` は dtls パッケージの低レベルオプションにとどめました。`hybrid-required` ならこの方向でも post-quantum にできます。

## 5. レビュアーが確認すべき点・リスク

- **挙動の変更**: SPED 以外の `hybrid-preferred` の werift client と、hybrid を望むサーバの間には HRR の 1 往復が増えます（werift 同士、Chromium）。Firefox が server のときは X25519 のままです。
- **SPED の判定は SDP に依存**: 相手が SPED に対応していても SDP で広告しなければ、HRR の往復が残ります。逆に、広告していても ICE が relay の pair を選ぶと、2 share の CH1 は TURN 経由で direct に送られます（2.4）。
- **公開 API**: `keyShareGroups`（werift-dtls）が増えました。順序の制約があるので、逆順を渡すと constructor が throw します（このチケットで足したオプションなので既存利用者はいません）。
- **ACK の厳格化**: 断片を 1 つでも捨てたレコードは ACK しません。相手が再送を続ける間、再処理されます。
- **changelog**: v0.29.4 は未リリースとして節を書き直しました。マージ前に、v0.29.4 が公開済みになっていないか確認してください。
- **偽装した送信元の閉塞（7.12）**: 送信元を偽装した攻撃者が 1 datagram で食い違う部分メッセージを植えて 30 秒塞ぐことは以前から可能でした。作り直す方式では、攻撃者は被害者の断片の間に送り続ける必要があり、被害者の全断片の再送は完成します。悪化しないと判断しています（チケット 7.12）。
- **認証済み epoch のメモリ**: 部分メッセージが最長 400 秒残ります。作れるのは認証済みの相手だけで、上限（8 件 / 128 KiB / 64 範囲）は変えていません。
- **残余リスク**: 送信元 65 以上の先行受信量が予算に入らないこと、epoch 0 の枠の先取りと 30 秒失効（変更なし）。64 件の replay window の外に出たレコードの同番号再送と、64 レコードを超えるフライトで前半を失うと止まる問題は、再送のレコード番号の振り直し（3.3d）で解消しました。SPED は作られたフライトをそのまま繰り返すので、SPED の再送は同じ番号のままです。

## 6. 検証結果

時期ごとに分けて書きます。このドキュメントの更新時に再実行したものはありません。

**部分メッセージの失効・閉塞の修正後**（`c04a566f6`。チケット 7.12 の記録。この文書の更新時に再実行したものはありません）

| 項目 | 結果 |
| --- | --- |
| dtls `npm run type` / `npm test` | exit 0 / 152 files, 1774 passed, 13 skipped |
| `npm run pbt:deep -- --suite handshake,hybridHandshake,tamper --seeds 50` | 各 50 passed、確定失敗 0 |
| webrtc の `dtlsHybridKeyExchange` / `dtls13` / `sped` / `moduleState` / `monkeyPatch` | 103 passed |
| `npm run test:boringssl:docker` | 15 passed |
| ルート `npm run type` / `npm run format` | exit 0 / 書き換えなし |
| 新テスト（35 秒後に残りの断片が届く、同じ送信元の新しい CH1）を `965125990` で実行 | 失敗（修正前に再現） |

ブラウザ E2E、webrtc `npm test` 全件、`test:interop-develop` は実行していません。

**大きな再送 datagram の再 ACK の修正後**（`695ffc8b1` の内容。チケット 7.11 の記録）

| 項目 | 結果 |
| --- | --- |
| dtls `npm run type` / `npm test` | exit 0 / 152 files, 1768 passed, 13 skipped |
| `npm run pbt:deep -- --suite handshake,hybridHandshake,tamper --seeds 50 --jobs 6` | 確定失敗 0 |
| 新テスト（33 レコードの再送 datagram）を修正前の実装で実行 | 32 件しか ACK されず失敗 |
| 移行ガイドの変更 | ドキュメントのみ。`npm run doc` で `doc/_media` を再生成（テスト対象外） |

この修正後は webrtc `npm test`、boringssl、Chromium、interop を再実行していません（直前の節の結果は修正前のものです）。

**送信元ごとの再構成・再送の番号の修正後**（未コミットの作業ツリーで実行）

| 項目 | 結果 |
| --- | --- |
| dtls `npm run type` / `npm test` | exit 0 / 1767 passed, 13 skipped |
| dtls `npm run pbt:deep -- --seeds 100 --jobs 6`（7 スイート） | 各 100 passed、0 confirmed |
| webrtc `npm test` | 3698 passed（失敗 0） |
| `npm run test:interop-develop` | 161 passed |
| `npm run test:boringssl:docker` | 15 passed |
| Chromium DTLS スイート / `sped:ci` | 41 / 12 passed |

**ICE 上の cookie HRR の修正後**（コミット 3e0c6fc17 の内容で実行）

| 項目 | 結果 |
| --- | --- |
| dtls `npm run type` / `npm test` | exit 0 / 1762 passed, 13 skipped |
| webrtc `npm test` | 3698 passed, 194 skipped（失敗 0） |
| `sped.test.ts` + `dtls13.test.ts`（`--retry=0`）× 3 | 各 68/68 passed |
| `npm run test:interop-develop` | 161 passed |
| 指摘の 3 件を develop `f498247af` で実行 | 3 件とも失敗（既存） |

**CH2 の cookie の位置の修正後**（コミット 3e0c6fc17 の内容で実行）

| 項目 | 結果 |
| --- | --- |
| `cd packages/dtls && npm run type && npm test` | type exit 0 / 152 files, 1759 passed, 13 skipped |
| `npm run test:boringssl:docker` | 15 passed |
| `npm run pbt:deep -- --suite hybridHandshake --seeds 50 --jobs 4` | 50 passed, 0 failed |
| webrtc `dtlsHybridKeyExchange` / `moduleState` / `monkeyPatch` | 35 passed |
| ルートの `npm run type` | exit 0 |
| `npm run doc` を 2 回 | 同じ差分 |
| 新しい模擬テストを修正前の `flight1.ts` で実行 | 2 件ともタイムアウトで失敗（一時 worktree） |

**SPED / TURN の変更後**（`9e7f89088`〜`a5fa8fc9b` の作業中に実行）

| 項目 | 結果 |
| --- | --- |
| `npm run type` | exit 0 |
| `cd packages/webrtc && npm test` | 159 files / 3689 passed（TURN のテスト追加前） |
| `npm run sped:ci`（Playwright Chromium 159） | 12 passed（従来 8 + hybrid 4） |
| `npm run doc` を 2 回 | 同じ差分（`doc:check` は未コミットの `doc/` で必ず失敗するため代替） |
| `npm run build` → `npm run test:types --workspace import-test` | 0 errors |
| relay だけのテスト（UDP / TCP / TLS）× 5 回、`--retry=0` | 15/15 passed |
| SPED テストを変更前の `8f28eddd2` で実行 | `[0, 1]`（HRR あり）で失敗することを一時 worktree で確認 |

**再構成・hybrid CH1 の実装時**（チケット 7 節の記載）

| 項目 | 結果 |
| --- | --- |
| `cd packages/dtls && npm run type && npm test` | 1745 passed（2 回目のレビュー対応後） |
| `npm run test:small` / `npm run doc:check` | exit 0 |
| `npm run test:boringssl:docker` | 15 passed（レビュー対応前。以降は未再実行） |
| `npm run e2e`（Chrome / DTLS） | Chrome 81 passed、DTLS 41 passed |
| `npm run firefox:record` | 72 passed / 0 failed / 9 skipped（レビュー #5 対応後の clean な `b4d2291a3` で取り直した `e2e/firefox-runs/20261205T123031Z-b4d2291a3.json`） |
| examples / rtp / ice-server / turn-loopback | 70 / 3 / 4 / 3 passed |
| `npm run pbt:deep --workspace packages/dtls` | 確定失敗 0（1 シャードは高負荷時のみ flaky、branch と基準で 15/15） |

**未実施**

- wolfSSL の実機で、HRR 後の断片化された CH2 を受け付けるか（`WOLFSSL_DTLS_CH_FRAG` の cookie 検証の規則は模擬テストで固定。実機は未実行）。
- mediasoup interop を werift の変更前の状態で実行すること（1.65.2 での実行は werift の変更を含む `9665ce9f6` に対してだけ）。gitlink 更新後の CI の `mediasoup-interop` job は実施済み（run `47608614283`、チケット 7.7）。
- 実環境の TURN over TCP/TLS（UDP 遮断網、MTU の小さい経路、coturn など）。Pion の SPED server が 2 share の断片化 CH1 を受け付けることは、チケット 7.14 の相互接続試験で確認した。
- SPED / TURN の変更後の Chrome E2E 全件・Firefox・BoringSSL の再実行。
