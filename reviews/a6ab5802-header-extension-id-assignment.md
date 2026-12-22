---
ide:
  viewer: review-document
  version: 1
  title: "header extension ID を設定どおりに保ち、同じ URI には 1 つの ID だけを使う"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    ".": "b9ab5363686299e560f7116361ef5f3fd9c8260c"
---
# header extension ID を設定どおりに保ち、同じ URI には 1 つの ID だけを使う

## 概要

Google Meet を werift 経由で利用したときの切断（`DisconnectedError, EndCause = 16`）で、werift 本体の不具合だったのは **RTP header extension の ID を毎回振り直していたこと** です。明示した `id` が消え、同じ URI が m-line ごとに別 ID になっていました。修正後は設定した ID を保持し、未指定の URI には audio / video で同じ ID を割り当てます。

同じ系統の問題を追った結果、変更は交渉だけでなく送受信にも及びます。two-byte header（ID 15〜255）の送受信、offer の部分集合になる answer、受信パケットを転送するときの URI による ID の付け替え、受信側の m-line ごとの解析です。**公開される挙動が変わる点が複数あるため、末尾の「リスクと影響」を先に確認してください。**

下流 PR #1472 の残り 3 項目（RTX の設定、ページが書き換えた offer の拒否、`enumerateDevices`）は werift の不具合ではないため、挙動は変えずテストで固定しました。判定の根拠は [docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:264](review-file:docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:264) にまとめています。

## 全体マップ

変更は 5 つの振る舞いに分かれ、箱の番号は章の番号です。① 設定時の ID 採番、② SDP 交渉と RTP 送信形式、③ answer の extmap、④ 転送時の ID の付け替え、⑤ 受信側の読み取りです。

<div class="a6-map">
<style>
.a6-map { font-family: var(--review-font); color: var(--review-fg); }
.a6-map svg text { fill: var(--review-fg); }
.a6-map .name { font-family: var(--review-mono); font-size: 10px; }
.a6-map .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-map .box rect { fill: var(--review-surface); stroke: var(--review-border); stroke-width: 1; }
.a6-map .changed rect { stroke: var(--review-accent); stroke-width: 1.6; }
.a6-map .arrow { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-map .arrow.added { stroke: var(--review-success); stroke-width: 1.8; }
.a6-map .label { font-family: var(--review-font); font-size: 9.5px; fill: var(--review-muted); }
</style>
<svg viewBox="0 0 780 380" width="100%" role="img" aria-label="変更したコンポーネントと章の対応">
  <defs>
    <marker id="a6-map-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker>
    <marker id="a6-map-added" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1242" tabindex="0">
    <rect x="12" y="26" width="215" height="50" rx="6"/>
    <text class="name" x="20" y="46">① PeerConfig.headerExtensions</text>
    <text class="file" x="20" y="63">peerConfig.ts:1242</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1281" tabindex="0">
    <rect x="275" y="26" width="210" height="50" rx="6"/>
    <text class="name" x="283" y="46">① assignHeaderExtensionIds</text>
    <text class="file" x="283" y="63">peerConfig.ts:1281</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1741" tabindex="0">
    <rect x="535" y="26" width="230" height="50" rx="6"/>
    <text class="name" x="543" y="46">① mergePeerConfiguration</text>
    <text class="file" x="543" y="63">peerConfig.ts:1741</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/sdp.ts:141" tabindex="0">
    <rect x="12" y="118" width="215" height="50" rx="6"/>
    <text class="name" x="20" y="138">② SDP parse / answer</text>
    <text class="file" x="20" y="155">sdp.ts:141 / sdpManager.ts:1099</text>
  </g>
  <g class="box changed" data-review-link="review-file:packages/webrtc/src/transceiverManager.ts:1327" tabindex="0">
    <rect x="275" y="118" width="210" height="50" rx="6"/>
    <text class="name" x="283" y="138">② setRemoteRTP</text>
    <text class="file" x="283" y="155">transceiverManager.ts:1327</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1328" tabindex="0">
    <rect x="535" y="118" width="230" height="50" rx="6"/>
    <text class="name" x="543" y="138">② sendRtpInternal</text>
    <text class="file" x="543" y="155">rtpSender.ts:1328</text>
  </g>
  <g class="box changed" data-review-link="review-file:packages/webrtc/src/peerConnection.ts:2743" tabindex="0">
    <rect x="12" y="210" width="215" height="50" rx="6"/>
    <text class="name" x="20" y="230">③ createAnswer</text>
    <text class="file" x="20" y="247">peerConnection.ts:2743</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:603" tabindex="0">
    <rect x="275" y="210" width="210" height="50" rx="6"/>
    <text class="name" x="283" y="230">③ sessionHeaderExtensions</text>
    <text class="file" x="283" y="247">sdpManager.ts:603</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/negotiation/headerExtensionIds.ts:39" tabindex="0">
    <rect x="535" y="210" width="230" height="50" rx="6"/>
    <text class="name" x="543" y="230">③ fitHeaderExtensionsToSession</text>
    <text class="file" x="543" y="247">headerExtensionIds.ts:39</text>
  </g>
  <line class="arrow added" x1="227" y1="51" x2="275" y2="51" marker-end="url(#a6-map-added)"/>
  <line class="arrow added" x1="485" y1="51" x2="535" y2="51" marker-end="url(#a6-map-added)"/>
  <line class="arrow" x1="227" y1="143" x2="275" y2="143" marker-end="url(#a6-map-arrow)"/>
  <line class="arrow added" x1="485" y1="143" x2="535" y2="143" marker-end="url(#a6-map-added)"/>
  <line class="arrow added" x1="380" y1="76" x2="380" y2="118" marker-end="url(#a6-map-added)"/>
  <line class="arrow" x1="227" y1="235" x2="275" y2="235" marker-end="url(#a6-map-arrow)"/>
  <line class="arrow" x1="485" y1="235" x2="535" y2="235" marker-end="url(#a6-map-arrow)"/>
  <path class="arrow" d="M380 168V188H120V210" marker-end="url(#a6-map-arrow)"/>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/media/router.ts:736" tabindex="0">
    <rect x="12" y="308" width="215" height="50" rx="6"/>
    <text class="name" x="20" y="328">⑤ RtpRouter.routeRtp</text>
    <text class="file" x="20" y="345">router.ts:736</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1770" tabindex="0">
    <rect x="275" y="308" width="210" height="50" rx="6"/>
    <text class="name" x="283" y="328">⑤ RTCRtpReceiver</text>
    <text class="file" x="283" y="345">rtpReceiver.ts:1770</text>
  </g>
  <g class="box changed" data-review-link="review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:68" tabindex="0">
    <rect x="535" y="308" width="230" height="50" rx="6"/>
    <text class="name" x="543" y="328">④ mapForwardedHeaderExtensions</text>
    <text class="file" x="543" y="345">sendHeaderExtensions.ts:68</text>
  </g>
  <line class="arrow added" x1="227" y1="333" x2="275" y2="333" marker-end="url(#a6-map-added)"/>
  <line class="arrow added" x1="485" y1="333" x2="535" y2="333" marker-end="url(#a6-map-added)"/>
  <path class="arrow added" d="M765 333H773V143H765" marker-end="url(#a6-map-added)"/>
  <text class="label" x="300" y="298">受信した接続の ID → URI を添えて転送</text>
  <text class="label" x="388" y="106">config の ID</text>
  <text class="label" x="130" y="183">適用した pending offer</text>
</svg>
</div>

青枠が今回変更したコンポーネント、緑の線が足した経路です。① の設定 ID は ② の SDP に載り、② の交渉結果が ③ の answer と新しい m-line の採番に使われます。⑤ で受信したパケットは、④ で下流の ID に付け替えてから ② の送信経路に入ります。

## 1. 設定の ID 採番（`PeerConfig.headerExtensions`）

#### 結論

明示した `id` を保持し、URI ごとに 1 つの ID を割り当てます。使えない明示 ID は黙って振り直さず `TypeError` で拒否します。

#### Before / After

<div class="a6-c1">
<style>
.a6-c1 { font-family: var(--review-font); color: var(--review-fg); }
.a6-c1 svg text { fill: var(--review-fg); }
.a6-c1 .name { font-family: var(--review-mono); font-size: 10px; }
.a6-c1 .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-c1 .box rect { fill: var(--review-surface); stroke: var(--review-border); stroke-width: 1; }
.a6-c1 .old rect { stroke: var(--review-danger); stroke-dasharray: 5 4; }
.a6-c1 .arrow { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-c1 .added { stroke: var(--review-success); stroke-width: 1.8; fill: none; }
.a6-c1 .removed { stroke: var(--review-danger); stroke-width: 1.6; stroke-dasharray: 6 4; fill: none; }
.a6-c1 .label { font-family: var(--review-font); font-size: 9.5px; fill: var(--review-muted); }
.a6-c1 .legend { font-family: var(--review-font); font-size: 10px; fill: var(--review-fg); }
</style>
<svg viewBox="0 0 780 300" width="100%" role="img" aria-label="設定 ID 採番の Before / After">
  <defs>
    <marker id="a6-c1-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker>
    <marker id="a6-c1-danger" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-danger)"/></marker>
    <marker id="a6-c1-success" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1242" tabindex="0">
    <rect x="12" y="24" width="170" height="50" rx="6"/>
    <text class="name" x="20" y="44">① PeerConfig 入力</text>
    <text class="file" x="20" y="61">peerConfig.ts:1242</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1281" tabindex="0">
    <rect x="220" y="24" width="175" height="50" rx="6"/>
    <text class="name" x="228" y="44">② 明示 ID 検証</text>
    <text class="file" x="228" y="61">peerConfig.ts:1281</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1333" tabindex="0">
    <rect x="435" y="24" width="170" height="50" rx="6"/>
    <text class="name" x="443" y="44">③ 採番と予約</text>
    <text class="file" x="443" y="61">peerConfig.ts:1333</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:1741" tabindex="0">
    <rect x="642" y="24" width="126" height="50" rx="6"/>
    <text class="name" x="650" y="44">④ config 出力</text>
    <text class="file" x="650" y="61">peerConfig.ts:1741</text>
  </g>
  <g class="box old">
    <rect x="210" y="130" width="220" height="46" rx="6"/>
    <text class="name" x="218" y="149">旧: 通し番号ループ</text>
    <text class="file" x="218" y="165">v.id = 1 + i（削除）</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transceiverManager.ts:420" tabindex="0">
    <rect x="12" y="210" width="240" height="50" rx="6"/>
    <text class="name" x="20" y="230">⑤ assignConfiguredHeaderExtensions</text>
    <text class="file" x="20" y="247">transceiverManager.ts:420</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/headerExtensionIds.ts:39" tabindex="0">
    <rect x="330" y="210" width="210" height="50" rx="6"/>
    <text class="name" x="338" y="230">⑥ fitHeaderExtensionsToSession</text>
    <text class="file" x="338" y="247">headerExtensionIds.ts:39</text>
  </g>
  <line class="added" x1="182" y1="49" x2="220" y2="49" marker-end="url(#a6-c1-success)"/>
  <line class="added" x1="395" y1="49" x2="435" y2="49" marker-end="url(#a6-c1-success)"/>
  <line class="added" x1="605" y1="49" x2="642" y2="49" marker-end="url(#a6-c1-success)"/>
  <path class="removed" d="M90 74V110H300V130" marker-end="url(#a6-c1-danger)"/>
  <path class="removed" d="M430 153H680V74" marker-end="url(#a6-c1-danger)"/>
  <path class="added" d="M50 74V190H120V210" marker-end="url(#a6-c1-success)"/>
  <line class="added" x1="252" y1="235" x2="330" y2="235" marker-end="url(#a6-c1-success)"/>
  <path class="added" d="M540 235H760V74" marker-end="url(#a6-c1-success)"/>
  <text class="label" x="450" y="145">旧: 同じ URI が m-line ごとに別 ID</text>
  <text class="label" x="58" y="184">新しい m-line</text>
  <g class="legend" transform="translate(12 280)">
    <line class="arrow" x1="0" y1="4" x2="24" y2="4"/><text x="30" y="8">変わらない</text>
    <line class="removed" x1="120" y1="4" x2="144" y2="4"/><text x="150" y="8">消えた経路</text>
    <line class="added" x1="250" y1="4" x2="274" y2="4"/><text x="280" y="8">足した経路</text>
  </g>
</svg>
</div>

#### 箱ごとの解説

① **入力の複製** ([packages/webrtc/src/api/peerConfig.ts:1242](review-diff:packages/webrtc/src/api/peerConfig.ts:1242)): `headerExtensions` の audio / video 配列を受け取り、各要素を `RTCRtpHeaderExtensionParameters` に複製します。利用者が渡したオブジェクトや既存の config のオブジェクトは書き換えません。オブジェクトでない入力や配列を渡すと `TypeError` です。

② **明示 ID の検証** ([packages/webrtc/src/api/peerConfig.ts:1281](review-diff:packages/webrtc/src/api/peerConfig.ts:1281)): 明示 ID は 1〜255 の整数だけを受け付けます。範囲外（0、256 以上、4096〜4351、非整数）と、異なる URI が同じ ID を使う場合（同じ kind 内でも audio / video をまたいでも）は `TypeError` です。メッセージには ID・URI・kind と、RFC 8285 の 1〜14 は one-byte、15〜255 は two-byte、0 は padding という範囲を示します。検証は `deepMerge` の前なので、拒否しても config は変わりません。

③ **採番と予約** ([packages/webrtc/src/api/peerConfig.ts:1333](review-diff:packages/webrtc/src/api/peerConfig.ts:1333)): `id` のない URI には、同じ URI の明示 ID（同じ kind を先）→ この接続で以前その URI に割り当てた ID（同じ kind を先）→ 他の URI と重ならない最小の ID、の順で付けます。以前の ID は入力から外れた URI の分も予約するため、`setConfiguration` で外した URI の ID が新しい URI に再利用されません。

④ **config 出力** ([packages/webrtc/src/api/peerConfig.ts:1741](review-diff:packages/webrtc/src/api/peerConfig.ts:1741)): `mergePeerConfiguration` が採番結果を `normalizedConfig.headerExtensions` に入れます。結果として、同じ URI は audio / video で同じ ID になり、明示 ID は保持され、offer の `a=extmap` にそのまま出ます。

⑤ **新しい m-line への配布** ([packages/webrtc/src/transceiverManager.ts:420](review-diff:packages/webrtc/src/transceiverManager.ts:420)): `assignConfiguredHeaderExtensions` は headerExtensions が空の transceiver にだけ設定 ID を配ります。突き合わせ対象の transceiver から停止済みのものを除き、停止済み transceiver の古い ID を予約しません。`createOffer()` は配布の前に `releaseProposedHeaderExtensions` を呼び、適用されなかった offer のために配った一覧を外して、ID を今の session に合わせ直します。

⑥ **セッションとの突き合わせ** ([packages/webrtc/src/negotiation/headerExtensionIds.ts:39](review-diff:packages/webrtc/src/negotiation/headerExtensionIds.ts:39)): `fitHeaderExtensionsToSession` は、他の transceiver と [packages/webrtc/src/sdpManager.ts:603](review-diff:packages/webrtc/src/sdpManager.ts:603) が集めた live な m-line の ID を Map にし、同じ kind の ID → 空いていれば config の ID → 他方の kind の ID → 1〜255 の最小空き ID の順で割り当てます。ID が 1〜255 で埋まっているときだけその拡張を外します。停止・置換済み m-line は `sessionHeaderExtensions` の対象外です。

#### 確認方法

- 受け入れテスト [packages/webrtc/tests/media/acceptance.test.ts:44](review-file:packages/webrtc/tests/media/acceptance.test.ts:44) は、同じ URI が audio / video で同じ ID になり、明示 ID 13 を保ち、`setConfiguration` 後も新しい m-line を含めて ID が変わらず、受信側が URI どおりに解釈することを確かめます。[packages/webrtc/tests/media/acceptance.test.ts:99](review-file:packages/webrtc/tests/media/acceptance.test.ts:99) は別 URI の同じ ID、ID 256 / 4096 の `TypeError` とメッセージ、拒否後の不変を確かめます。
- 回帰テスト [packages/webrtc/tests/issue/googleMeetInterop.test.ts:51](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:51) 以降で、明示 ID の保持、URI ごとの一意性、拒否、オブジェクト不変、接続後の冪等性、旧規則からの移行を確かめます。停止済み m-line の再利用は [packages/webrtc/tests/issue/googleMeetInterop.test.ts:544](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:544)、以前外した URI の ID の予約は [packages/webrtc/tests/issue/googleMeetInterop.test.ts:305](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:305)、answer 後に足した m-line は [packages/webrtc/tests/issue/googleMeetInterop.test.ts:368](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:368) です。
- プロパティテスト [packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:207](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:207) は構成の列を、[packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:235](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:235) は新しい m-line の突き合わせを検査します。

#### 差分の読み順

[packages/webrtc/src/api/peerConfig.ts:1242](review-diff:packages/webrtc/src/api/peerConfig.ts:1242) → [packages/webrtc/src/api/peerConfig.ts:1281](review-diff:packages/webrtc/src/api/peerConfig.ts:1281) → [packages/webrtc/src/api/peerConfig.ts:1297](review-diff:packages/webrtc/src/api/peerConfig.ts:1297) → [packages/webrtc/src/api/peerConfig.ts:1333](review-diff:packages/webrtc/src/api/peerConfig.ts:1333) → [packages/webrtc/src/api/peerConfig.ts:1741](review-diff:packages/webrtc/src/api/peerConfig.ts:1741) → [packages/webrtc/src/transceiverManager.ts:420](review-diff:packages/webrtc/src/transceiverManager.ts:420) → [packages/webrtc/src/negotiation/headerExtensionIds.ts:39](review-diff:packages/webrtc/src/negotiation/headerExtensionIds.ts:39) → [packages/webrtc/src/sdpManager.ts:603](review-diff:packages/webrtc/src/sdpManager.ts:603) → [packages/webrtc/src/peerConnection.ts:1004](review-diff:packages/webrtc/src/peerConnection.ts:1004)

## 2. two-byte header と `a=extmap-allow-mixed` の交渉

#### 結論

ID 15〜255 を受け入れ、ID 15 以上や長い SDES を交渉した送信は two-byte 形式にします。既定の `"standard"` モードでは、転送パケットの形式を offer と answer で交渉した `a=extmap-allow-mixed` に従わせます。未交渉ならストリーム全体を 1 つの形式に保ちます（`"passthrough"` モードは章 4）。

#### Before / After

<div class="a6-c2">
<style>
.a6-c2 { font-family: var(--review-font); color: var(--review-fg); }
.a6-c2 svg text { fill: var(--review-fg); }
.a6-c2 .name { font-family: var(--review-mono); font-size: 10px; }
.a6-c2 .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-c2 .box rect { fill: var(--review-surface); stroke: var(--review-border); stroke-width: 1; }
.a6-c2 .old rect { stroke: var(--review-danger); stroke-dasharray: 5 4; }
.a6-c2 .arrow { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-c2 .added { stroke: var(--review-success); stroke-width: 1.8; fill: none; }
.a6-c2 .removed { stroke: var(--review-danger); stroke-width: 1.6; stroke-dasharray: 6 4; fill: none; }
.a6-c2 .label { font-family: var(--review-font); font-size: 9.5px; fill: var(--review-muted); }
.a6-c2 .legend { font-family: var(--review-font); font-size: 10px; fill: var(--review-fg); }
</style>
<svg viewBox="0 0 920 300" width="100%" role="img" aria-label="two-byte header と extmap-allow-mixed 交渉の Before / After">
  <defs>
    <marker id="a6-c2-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker>
    <marker id="a6-c2-danger" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-danger)"/></marker>
    <marker id="a6-c2-success" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/sdp.ts:141" tabindex="0">
    <rect x="8" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="16" y="50">① extmap-allow-mixed 交渉</text>
    <text class="file" x="16" y="67">sdp.ts:141 / sdpManager.ts:1099</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:410" tabindex="0">
    <rect x="192" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="200" y="50">② 方針を sender へ</text>
    <text class="file" x="200" y="67">remoteMediaApplication.ts:410</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1328" tabindex="0">
    <rect x="376" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="384" y="50">③ sendRtpInternal</text>
    <text class="file" x="384" y="67">rtpSender.ts:1328</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:289" tabindex="0">
    <rect x="560" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="568" y="50">④ 送信形式の選択</text>
    <text class="file" x="568" y="67">sendHeaderExtensions.ts:289</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/rtp/rtp.ts:364" tabindex="0">
    <rect x="744" y="30" width="168" height="50" rx="6"/>
    <text class="name" x="752" y="50">⑤ RtpHeader.serialize</text>
    <text class="file" x="752" y="67">rtp.ts:364</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1372" tabindex="0">
    <rect x="240" y="150" width="210" height="50" rx="6"/>
    <text class="name" x="248" y="170">⑥ RFC 8285 形式へ作り直す</text>
    <text class="file" x="248" y="187">rtpSender.ts:1372</text>
  </g>
  <g class="box" data-review-link="review-file:packages/webrtc/src/media/rtpSender.ts:1511" tabindex="0">
    <rect x="620" y="150" width="210" height="50" rx="6"/>
    <text class="name" x="628" y="170">⑦ stampHopByHopExtensions</text>
    <text class="file" x="628" y="187">rtpSender.ts:1511</text>
  </g>
  <g class="box old">
    <rect x="620" y="238" width="280" height="38" rx="6"/>
    <text class="name" x="628" y="257">旧: 汎用 profile をそのまま送る</text>
    <text class="file" x="628" y="271">MID / TWCC が失われるか例外</text>
  </g>
  <line class="added" x1="178" y1="55" x2="192" y2="55" marker-end="url(#a6-c2-success)"/>
  <line class="added" x1="362" y1="55" x2="376" y2="55" marker-end="url(#a6-c2-success)"/>
  <line class="added" x1="546" y1="55" x2="560" y2="55" marker-end="url(#a6-c2-success)"/>
  <line class="arrow" x1="730" y1="55" x2="744" y2="55" marker-end="url(#a6-c2-muted)"/>
  <path class="added" d="M470 80V125H345V150" marker-end="url(#a6-c2-success)"/>
  <path class="added" d="M430 150V110H645V80" marker-end="url(#a6-c2-success)"/>
  <path class="added" d="M690 80V150" marker-end="url(#a6-c2-success)"/>
  <path class="removed" d="M520 80V260H900V80" marker-end="url(#a6-c2-danger)"/>
  <text class="label" x="350" y="143">汎用 profile のとき</text>
  <text class="label" x="700" y="110">TWCC / abs-send-time</text>
  <g class="legend" transform="translate(10 286)">
    <line class="arrow" x1="0" y1="4" x2="24" y2="4"/><text x="30" y="8">変わらない</text>
    <line class="removed" x1="120" y1="4" x2="144" y2="4"/><text x="150" y="8">消えた経路</text>
    <line class="added" x1="250" y1="4" x2="274" y2="4"/><text x="280" y="8">足した経路</text>
  </g>
</svg>
</div>

#### 箱ごとの解説

① **属性の交渉** ([packages/webrtc/src/sdp.ts:141](review-diff:packages/webrtc/src/sdp.ts:141)): SDP parser は `a=extmap-allow-mixed` があるときだけ `extMapAllowMixed` を true にし、ない SDP では false のままにします。werift が作る answer は [packages/webrtc/src/sdpManager.ts:1099](review-diff:packages/webrtc/src/sdpManager.ts:1099) で offer の値に合わせるため、offer になければ answer にも出しません。

② **送信方針の受け渡し** ([packages/webrtc/src/negotiation/remoteMediaApplication.ts:410](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:410)): offer を適用するとき、または自分の offer に答えるときに `extMapAllowMixed` を決め、`TransceiverManager.setRemoteRTP` から transceiver の `headerExtensionAllowMixed` に保存します。[packages/webrtc/src/media/rtpSender.ts:309](review-diff:packages/webrtc/src/media/rtpSender.ts:309) の setter で sender にも渡し、pranswer / provisional の送信準備 ([packages/webrtc/src/media/rtpSender.ts:678](review-diff:packages/webrtc/src/media/rtpSender.ts:678)) にも同じ値を渡します。

③ **送信前処理** ([packages/webrtc/src/media/rtpSender.ts:1328](review-diff:packages/webrtc/src/media/rtpSender.ts:1328)): パケットごとに、交渉済み extension と MID / RID からストリームの形式を判定します（結果はキャッシュしません）。`"standard"` では、`a=extmap-allow-mixed` が未交渉の one-byte ストリームは one-byte に収まらない転送要素を省き、交渉済みなら two-byte に収まらない転送要素だけを省きます。交渉済みの MID / TWCC / abs-send-time はここで組み立てます。

④ **送信形式の選択** ([packages/rtp/src/rtp/sendHeaderExtensions.ts:289](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:289)): `selectSendExtensionProfile` は、ストリームが two-byte か、このパケットの要素が one-byte に入らない場合に two-byte を選びます。入力が two-byte の appbits 付き profile（`0x1001`〜`0x100F`）なら、one-byte に収まる要素だけのパケットでもその profile と appbits を保ちます。`sendStreamNeedsTwoByteForm` ([packages/rtp/src/rtp/sendHeaderExtensions.ts:246](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:246)) は ID 15 以上か 16 octet を超える SDES があるストリームを two-byte と判定します。

⑤ **ヘッダの書き出し** ([packages/rtp/src/rtp/rtp.ts:364](review-diff:packages/rtp/src/rtp/rtp.ts:364)): `RtpHeader.serialize` は、選んだ形式に入らない ID や長さを、ID・長さ・理由付きの例外にします。受信側は two-byte の appbits 付き profile（`0x1000`〜`0x100F`）も two-byte として読みます（[packages/rtp/src/rtp/rtp.ts:248](review-diff:packages/rtp/src/rtp/rtp.ts:248)、[packages/rtp/src/rtp/rtp.ts:32](review-diff:packages/rtp/src/rtp/rtp.ts:32)）。

⑥ **汎用 RFC 3550 profile の変換** ([packages/webrtc/src/media/rtpSender.ts:1372](review-diff:packages/webrtc/src/media/rtpSender.ts:1372)): `"standard"` では、入力が RFC 8285 以外の汎用 profile のとき不透明な汎用拡張ブロックを落とし、ストリームの RFC 8285 形式（one-byte または two-byte）へ作り直します。これにより、汎用 profile のパケットでも MID / TWCC / abs-send-time を付けて送れます。

⑦ **hop-by-hop の値付け** ([packages/webrtc/src/media/rtpSender.ts:1511](review-file:packages/webrtc/src/media/rtpSender.ts:1511)): 形式選択のあとに `stampHopByHopExtensions` が新しい transport-wide sequence と abs-send-time を書き込みます。汎用 profile から作り直したパケットも同じ経路を通ります。

#### 確認方法

- 受け入れテスト [packages/webrtc/tests/media/acceptance.test.ts:140](review-file:packages/webrtc/tests/media/acceptance.test.ts:140) は ID 15 / 200 を明示した video が全パケット two-byte、ID 14 以下の audio が one-byte で届き、受信側が URI どおりに解釈することを確かめます。
- 回帰テスト [packages/webrtc/tests/issue/googleMeetInterop.test.ts:604](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:604) は two-byte 送信と受信、[packages/webrtc/tests/issue/googleMeetInterop.test.ts:681](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:681) は自動採番の上限、[packages/webrtc/tests/issue/googleMeetInterop.test.ts:975](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:975) は属性なし offer で answer に属性を出さず one-byte を保つこと、[packages/webrtc/tests/issue/googleMeetInterop.test.ts:1018](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:1018) は交渉済みの one-byte ストリームで収まらない転送要素のパケットだけを two-byte にすることを確かめます。
- 送信側の単体テスト [packages/webrtc/tests/media/rtpSender.test.ts:1129](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1129) は汎用 profile の変換と MID / TWCC の付与、[packages/webrtc/tests/media/rtpSender.test.ts:1190](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1190) は未交渉時の形式固定と要素省略、[packages/webrtc/tests/media/rtpSender.test.ts:1245](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1245) は交渉済み時のパケット単位切替を確かめます。
- rtp 側では [packages/rtp/tests/rtp/packet.test.ts:238](review-file:packages/rtp/tests/rtp/packet.test.ts:238) が appbits の読み書き、[packages/rtp/tests/rtp/packet.test.ts:296](review-file:packages/rtp/tests/rtp/packet.test.ts:296) と [packages/rtp/tests/rtp/packet.test.ts:321](review-file:packages/rtp/tests/rtp/packet.test.ts:321) が形式に入らない要素の例外、[packages/rtp/tests/rtp/sendPath.test.ts:224](review-file:packages/rtp/tests/rtp/sendPath.test.ts:224) が送信形式の選択を確かめます。プロパティテストは [packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:164](review-file:packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:164) と [packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:265](review-file:packages/rtp/tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts:265) です。
- Chrome 実機では [e2e/tests/mediachannel/headerExtension.test.ts:87](review-file:e2e/tests/mediachannel/headerExtension.test.ts:87) の `twoByte` variant が、answer で ID 15 / 100 / 200 をそのまま返し、two-byte の transport-cc（ID 100）を Chrome が読んで feedback を返すことを確かめます。サーバー側の構成は [e2e/server/handler/mediachannel/headerExtension.ts:103](review-file:e2e/server/handler/mediachannel/headerExtension.ts:103) にあります。

#### 差分の読み順

[packages/webrtc/src/sdp.ts:141](review-diff:packages/webrtc/src/sdp.ts:141) → [packages/webrtc/src/sdp.ts:186](review-file:packages/webrtc/src/sdp.ts:186) → [packages/webrtc/src/sdp.ts:580](review-file:packages/webrtc/src/sdp.ts:580) → [packages/webrtc/src/sdpManager.ts:1099](review-diff:packages/webrtc/src/sdpManager.ts:1099) → [packages/webrtc/src/negotiation/remoteMediaApplication.ts:410](review-diff:packages/webrtc/src/negotiation/remoteMediaApplication.ts:410) → [packages/webrtc/src/transceiverManager.ts:1377](review-diff:packages/webrtc/src/transceiverManager.ts:1377) → [packages/webrtc/src/media/rtpTransceiver.ts:120](review-diff:packages/webrtc/src/media/rtpTransceiver.ts:120) → [packages/webrtc/src/media/rtpSender.ts:286](review-diff:packages/webrtc/src/media/rtpSender.ts:286) → [packages/webrtc/src/media/rtpSender.ts:1328](review-diff:packages/webrtc/src/media/rtpSender.ts:1328) → [packages/webrtc/src/media/rtpSender.ts:1372](review-diff:packages/webrtc/src/media/rtpSender.ts:1372) → [packages/webrtc/src/media/rtpSender.ts:1511](review-file:packages/webrtc/src/media/rtpSender.ts:1511) → [packages/rtp/src/rtp/sendHeaderExtensions.ts:289](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:289) → [packages/rtp/src/rtp/rtp.ts:364](review-diff:packages/rtp/src/rtp/rtp.ts:364)

## 3. answer の extmap は offer で交渉した部分集合だけにする

#### 結論

answer に出す header extension は、offer で交渉して残ったものだけにします。交渉結果が空でも、保存している設定の extension を補充しません。

#### Before / After

<div class="a6-c3">
<style>
.a6-c3 { font-family: var(--review-font); color: var(--review-fg); }
.a6-c3 svg text { fill: var(--review-fg); }
.a6-c3 .name { font-family: var(--review-mono); font-size: 10px; }
.a6-c3 .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-c3 .box rect { fill: var(--review-surface); stroke: var(--review-border); stroke-width: 1; }
.a6-c3 .old rect { stroke: var(--review-danger); stroke-dasharray: 5 4; }
.a6-c3 .arrow { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-c3 .added { stroke: var(--review-success); stroke-width: 1.8; fill: none; }
.a6-c3 .removed { stroke: var(--review-danger); stroke-width: 1.6; stroke-dasharray: 6 4; fill: none; }
.a6-c3 .label { font-family: var(--review-font); font-size: 9.5px; fill: var(--review-muted); }
.a6-c3 .legend { font-family: var(--review-font); font-size: 10px; fill: var(--review-fg); }
</style>
<svg viewBox="0 0 780 280" width="100%" role="img" aria-label="answer の extmap を offer の部分集合にする Before / After">
  <defs>
    <marker id="a6-c3-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker>
    <marker id="a6-c3-danger" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-danger)"/></marker>
    <marker id="a6-c3-success" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box" data-review-link="review-file:packages/webrtc/src/transceiverManager.ts:1327" tabindex="0">
    <rect x="10" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="18" y="50">① pending offer 適用</text>
    <text class="file" x="18" y="67">transceiverManager.ts:1327</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transceiverManager.ts:1377" tabindex="0">
    <rect x="205" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="213" y="50">② 交渉済み extmap</text>
    <text class="file" x="213" y="67">transceiverManager.ts:1377</text>
  </g>
  <g class="box" data-review-link="review-file:packages/webrtc/src/peerConnection.ts:2724" tabindex="0">
    <rect x="400" y="30" width="160" height="50" rx="6"/>
    <text class="name" x="408" y="50">③ codec 再解決</text>
    <text class="file" x="408" y="67">peerConnection.ts:2724</text>
  </g>
  <g class="box" data-review-link="review-file:packages/webrtc/src/peerConnection.ts:2743" tabindex="0">
    <rect x="585" y="30" width="185" height="50" rx="6"/>
    <text class="name" x="593" y="50">④ extmap の分岐</text>
    <text class="file" x="593" y="67">peerConnection.ts:2743</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/transceiverManager.ts:420" tabindex="0">
    <rect x="300" y="160" width="210" height="50" rx="6"/>
    <text class="name" x="308" y="180">⑤ assignConfiguredHeaderExtensions</text>
    <text class="file" x="308" y="197">transceiverManager.ts:420</text>
  </g>
  <g class="box" data-review-link="review-file:packages/webrtc/src/sdpManager.ts:1050" tabindex="0">
    <rect x="585" y="160" width="185" height="50" rx="6"/>
    <text class="name" x="593" y="180">⑥ buildAnswerSdp</text>
    <text class="file" x="593" y="197">sdpManager.ts:1050</text>
  </g>
  <line class="arrow" x1="180" y1="55" x2="205" y2="55" marker-end="url(#a6-c3-muted)"/>
  <line class="arrow" x1="375" y1="55" x2="400" y2="55" marker-end="url(#a6-c3-muted)"/>
  <line class="added" x1="560" y1="55" x2="585" y2="55" marker-end="url(#a6-c3-success)"/>
  <path class="added" d="M677 80V160" marker-end="url(#a6-c3-success)"/>
  <path class="added" d="M585 55H570V185H510" marker-end="url(#a6-c3-success)"/>
  <line class="added" x1="510" y1="185" x2="585" y2="185" marker-end="url(#a6-c3-success)"/>
  <path class="removed" d="M480 80V160" marker-end="url(#a6-c3-danger)"/>
  <text class="label" x="520" y="150" text-anchor="end">offer にない m-line だけ</text>
  <text class="label" x="488" y="125">旧: 常に補充</text>
  <text class="label" x="682" y="126">m-line が offer にある</text>
  <g class="legend" transform="translate(10 255)">
    <line class="arrow" x1="0" y1="4" x2="24" y2="4"/><text x="30" y="8">変わらない</text>
    <line class="removed" x1="120" y1="4" x2="144" y2="4"/><text x="150" y="8">消えた経路</text>
    <line class="added" x1="250" y1="4" x2="274" y2="4"/><text x="280" y="8">足した経路</text>
  </g>
</svg>
</div>

#### 箱ごとの解説

① **pending offer の適用** ([packages/webrtc/src/transceiverManager.ts:1327](review-file:packages/webrtc/src/transceiverManager.ts:1327)): remote offer の m-line を transceiver に適用します。remote の `a=extmap` のうち、ID が 1〜255 の整数で、かつローカル設定に同じ URI があるものだけを残します。すべて範囲外でも m-line 自体は codec が共通なら受け入れ、headerExtensions は空のまま保持します。

② **交渉済み extmap の保持** ([packages/webrtc/src/transceiverManager.ts:1377](review-diff:packages/webrtc/src/transceiverManager.ts:1377)): `transceiver.headerExtensions` に ① のフィルタ結果を保存します。ID 4096 の MID だけの offer なら空配列になります。この空配列は「未割り当て」ではなく「交渉結果が空」を表します。

③ **codec 再解決** ([packages/webrtc/src/peerConnection.ts:2724](review-file:packages/webrtc/src/peerConnection.ts:2724)): `setCodecPreferences()` などで `needsCodecResolution` が立つと、`createAnswer()` が pending offer の transceiver の codec を再解決します。このループは headerExtensions ではなく codec の更新が目的です。

④ **extmap の分岐** ([packages/webrtc/src/peerConnection.ts:2743](review-file:packages/webrtc/src/peerConnection.ts:2743)): pending offer に対応する `remoteMedia` がある m-line では、codec 再解決だけを行い、`assignConfiguredHeaderExtensions` を呼びません。交渉結果が空でもそのまま維持します。`remoteMedia` がない m-line（offer にない新しい m-line など）だけ、次の ⑤ で設定 ID を補充します。

⑤ **設定 ID の補充** ([packages/webrtc/src/transceiverManager.ts:420](review-diff:packages/webrtc/src/transceiverManager.ts:420)): `assignConfiguredHeaderExtensions` は headerExtensions が空の transceiver に設定 ID を入れます。修正前は ④ の分岐の外で常に呼ばれていたため、交渉結果が空の m-line にも設定の extmap を補充してしまい、offer にない `a=extmap` が answer に出ていました。現在は offer にない m-line のためだけに呼ばれます。相手の offer の保留中に `createOffer()` を呼んだ場合は、その offer のために配った一覧を元に戻すので、answer には混ざりません。`stop()` した transceiver でも、一覧を相手の offer に合わせます。

⑥ **answer の生成** ([packages/webrtc/src/sdpManager.ts:1050](review-file:packages/webrtc/src/sdpManager.ts:1050)): `buildAnswerSdp` は transceiver の headerExtensions を answer の m-line に書きます（[packages/webrtc/src/sdpManager.ts:137](review-file:packages/webrtc/src/sdpManager.ts:137)）。そのため answer の extmap は offer の extmap の部分集合になり、全件除外の offer には extmap を出しません。

#### 確認方法

- 受け入れテスト [packages/webrtc/tests/media/acceptance.test.ts:189](review-file:packages/webrtc/tests/media/acceptance.test.ts:189) は Meet 形状 offer への answer が offer の ID と RTX の apt を引き継ぐことを確かめます。
- 回帰テスト [packages/webrtc/tests/issue/googleMeetInterop.test.ts:743](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:743) は、offer の extension がすべて範囲外 ID で交渉結果が空になり、その後に `setCodecPreferences()` で codec を再解決しても、answer に offer にない extmap を足さないことを確かめます。[packages/webrtc/tests/issue/googleMeetInterop.test.ts:1099](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:1099) は停止・置換済み m-line が session の ID 予約に残らないことを確かめます。
- プロパティテスト [packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:302](review-file:packages/webrtc/tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts:302) は、offer の extmap 集合・一部または全部を範囲外にした ID・answerer の構成・codec preferences の変更を生成し、answer の各 extmap が offer の同じ ID と URI に存在し、全件除外では空のままであることを検査します。
- プロパティテスト [packages/webrtc/tests/pbt/headerExtensionIds/negotiationSequenceProperty.test.ts](review-file:packages/webrtc/tests/pbt/headerExtensionIds/negotiationSequenceProperty.test.ts) は、適用しない `createOffer`・交渉・rollback・保留中の offer の置き換え・`setConfiguration`・`stop` を任意の順に並べ、offer の 1 ID = 1 URI、answer が offer の部分集合であること、相手が受理することを検査します。
- マージ後の codec 交渉は [packages/webrtc/tests/media/answerCodecs/answerCodecs.test.ts:44](review-file:packages/webrtc/tests/media/answerCodecs/answerCodecs.test.ts:44) と [packages/webrtc/tests/pbt/answerCodecs/answerCodecsProperty.test.ts](review-file:packages/webrtc/tests/pbt/answerCodecs/answerCodecsProperty.test.ts) でも確認されています。

#### 差分の読み順

[packages/webrtc/src/peerConnection.ts:2724](review-file:packages/webrtc/src/peerConnection.ts:2724) → [packages/webrtc/src/peerConnection.ts:2743](review-file:packages/webrtc/src/peerConnection.ts:2743) → [packages/webrtc/src/peerConnection.ts:2746](review-diff:packages/webrtc/src/peerConnection.ts:2746) → [packages/webrtc/src/transceiverManager.ts:1377](review-diff:packages/webrtc/src/transceiverManager.ts:1377) → [packages/webrtc/src/transceiverManager.ts:420](review-diff:packages/webrtc/src/transceiverManager.ts:420) → [packages/webrtc/src/negotiation/headerExtensionIds.ts:39](review-diff:packages/webrtc/src/negotiation/headerExtensionIds.ts:39) → [packages/webrtc/src/sdpManager.ts:603](review-diff:packages/webrtc/src/sdpManager.ts:603) → [packages/webrtc/src/sdpManager.ts:1050](review-file:packages/webrtc/src/sdpManager.ts:1050) → [packages/webrtc/src/sdpManager.ts:153](review-file:packages/webrtc/src/sdpManager.ts:153)

## 4. 転送する拡張は URI で対応づけて下流の ID にする

#### 結論

受信 track を `replaceTrack()` すると、上流の拡張は下流の sender が交渉した ID に付け替わります。以前は ID の数字だけで突き合わせたため、値が別の拡張として届き、上流の MID が下流の MID を上書きすることもありました。

#### Before / After

<div class="a6-c4">
<style>
.a6-c4 { font-family: var(--review-font); color: var(--review-fg); }
.a6-c4 svg text { fill: var(--review-fg); }
.a6-c4 .name { font-family: var(--review-mono); font-size: 10px; }
.a6-c4 .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-c4 .box rect { fill: var(--review-surface); stroke: var(--review-border); }
.a6-c4 .old rect { stroke: var(--review-danger); stroke-dasharray: 5 4; }
.a6-c4 .same { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-c4 .added { stroke: var(--review-success); stroke-width: 1.8; fill: none; }
.a6-c4 .removed { stroke: var(--review-danger); stroke-width: 1.6; stroke-dasharray: 6 4; fill: none; }
.a6-c4 .label { font-size: 9.5px; fill: var(--review-muted); }
</style>
<svg viewBox="0 0 780 220" width="100%" role="img" aria-label="転送時の拡張の付け替えの Before / After">
  <defs>
    <marker id="a6-c4-m" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker>
    <marker id="a6-c4-d" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--review-danger)"/></marker>
    <marker id="a6-c4-s" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:794" tabindex="0">
    <rect x="10" y="30" width="170" height="50" rx="6"/>
    <text class="name" x="18" y="50">① 受信 track の購読</text>
    <text class="file" x="18" y="67">rtpSender.ts:794</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:68" tabindex="0">
    <rect x="270" y="30" width="220" height="50" rx="6"/>
    <text class="name" x="278" y="50">② URI で ID を付け替える</text>
    <text class="file" x="278" y="67">sendHeaderExtensions.ts:68</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1385" tabindex="0">
    <rect x="580" y="30" width="190" height="50" rx="6"/>
    <text class="name" x="588" y="50">③ 下流の値と形式で組む</text>
    <text class="file" x="588" y="67">rtpSender.ts:1385</text>
  </g>
  <g class="box old">
    <rect x="270" y="130" width="220" height="46" rx="6"/>
    <text class="name" x="278" y="149">旧: ID の数字で突き合わせ</text>
    <text class="file" x="278" y="165">上流の MID が上書きする</text>
  </g>
  <path class="added" d="M180 55H270" marker-end="url(#a6-c4-s)"/>
  <path class="added" d="M490 55H580" marker-end="url(#a6-c4-s)"/>
  <path class="removed" d="M95 80V153H270" marker-end="url(#a6-c4-d)"/>
  <path class="removed" d="M490 153H675V80" marker-end="url(#a6-c4-d)"/>
  <text class="label" x="184" y="46">ID → URI を添える</text>
  <path class="same" d="M10 205H34"/><text class="label" x="40" y="209">変わらない</text>
  <path class="removed" d="M130 205H154"/><text class="label" x="160" y="209">消えた経路</text>
  <path class="added" d="M260 205H284"/><text class="label" x="290" y="209">足した経路</text>
</svg>
</div>

#### 箱ごとの解説

① **上流の対応表を渡す** ([packages/webrtc/src/media/rtpSender.ts:794](review-diff:packages/webrtc/src/media/rtpSender.ts:794)): 受信 track の購読は `info.headerExtensions` を `sendRtp()` の `sourceHeaderExtensions` に渡します。自分で中継するアプリは同じ値を `sendRtp()`（[packages/webrtc/src/media/rtpSender.ts:1088](review-diff:packages/webrtc/src/media/rtpSender.ts:1088)）か `writeRtp()`（[packages/webrtc/src/media/track.ts:450](review-diff:packages/webrtc/src/media/track.ts:450)）に渡せます。省略すると、パケットの ID は下流の ID とみなします。DTLS 接続前に `pendingRtp` で待つパケットも対応表を保持します（[packages/webrtc/src/media/sender/pendingRtp.ts:58](review-diff:packages/webrtc/src/media/sender/pendingRtp.ts:58)）。

② **付け替え** ([packages/rtp/src/rtp/sendHeaderExtensions.ts:68](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:68)): 上流の ID を URI に直し、下流が同じ URI に割り当てた ID にします。上流の MID / RID / repaired RID / TWCC / abs-send-time は引き継ぎません。下流が交渉していない要素は `"standard"` では落とします。`"passthrough"` は元の ID のまま残し、下流が使う ID と重なるものだけ落とします。

③ **組み立てと集計** ([packages/webrtc/src/media/rtpSender.ts:1385](review-diff:packages/webrtc/src/media/rtpSender.ts:1385)): sender 自身の MID / RID などを入れ、章 2 の規則で形式を選びます。`"passthrough"`（[packages/webrtc/src/media/rtpSender.ts:1334](review-diff:packages/webrtc/src/media/rtpSender.ts:1334)）は、汎用 profile のブロックを変えずに送り（[packages/webrtc/src/media/rtpSender.ts:1343](review-diff:packages/webrtc/src/media/rtpSender.ts:1343)）、one-byte に入らない要素があるパケットは未交渉でも two-byte にします。落とした数は `getDroppedHeaderExtensionStats()`（[packages/webrtc/src/media/rtpSender.ts:1643](review-diff:packages/webrtc/src/media/rtpSender.ts:1643)）で理由別に取れます。NACK の再送は初回の拡張を保ち、数に含めません。モードの型と検証は [packages/webrtc/src/media/rtpHeaderExtensionMode.ts:24](review-diff:packages/webrtc/src/media/rtpHeaderExtensionMode.ts:24) にあります。

#### 確認方法

- 実接続の転送: [packages/webrtc/tests/media/headerExtensionForwarding.test.ts:83](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:83)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:160](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:160)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:186](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:186)
- `passthrough` と落とした数: [packages/webrtc/tests/media/headerExtensionForwarding.test.ts:210](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:210)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:258](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:258)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:317](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:317)、[packages/webrtc/tests/media/rtpSender.test.ts:1289](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1289)、[packages/webrtc/tests/media/rtpSender.test.ts:1321](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1321)、[packages/webrtc/tests/issue/googleMeetInterop.test.ts:1049](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:1049)

#### 差分の読み順

[packages/webrtc/src/media/rtpSender.ts:794](review-diff:packages/webrtc/src/media/rtpSender.ts:794) → [packages/webrtc/src/media/rtpSender.ts:1088](review-diff:packages/webrtc/src/media/rtpSender.ts:1088) → [packages/rtp/src/rtp/sendHeaderExtensions.ts:68](review-diff:packages/rtp/src/rtp/sendHeaderExtensions.ts:68) → [packages/webrtc/src/media/rtpSender.ts:1363](review-diff:packages/webrtc/src/media/rtpSender.ts:1363) → [packages/webrtc/src/media/rtpSender.ts:1385](review-diff:packages/webrtc/src/media/rtpSender.ts:1385) → [packages/webrtc/src/media/rtpSender.ts:1643](review-diff:packages/webrtc/src/media/rtpSender.ts:1643)

## 5. 受信した拡張は受けた m-line の対応で読み、復元したパケットにも残す

#### 結論

ID の意味は m-line ごとに持ちます。RTX と audio RED から復元したパケットにも拡張が残るため、章 4 の転送で値が失われません。

#### Before / After

<div class="a6-c5">
<style>
.a6-c5 { font-family: var(--review-font); color: var(--review-fg); }
.a6-c5 svg text { fill: var(--review-fg); }
.a6-c5 .name { font-family: var(--review-mono); font-size: 10px; }
.a6-c5 .file { font-family: var(--review-mono); font-size: 8.5px; fill: var(--review-muted); }
.a6-c5 .box rect { fill: var(--review-surface); stroke: var(--review-border); }
.a6-c5 .old rect { stroke: var(--review-danger); stroke-dasharray: 5 4; }
.a6-c5 .same { stroke: var(--review-muted); stroke-width: 1.4; fill: none; }
.a6-c5 .added { stroke: var(--review-success); stroke-width: 1.8; fill: none; }
.a6-c5 .removed { stroke: var(--review-danger); stroke-width: 1.6; stroke-dasharray: 6 4; fill: none; }
.a6-c5 .label { font-size: 9.5px; fill: var(--review-muted); }
</style>
<svg viewBox="0 0 780 290" width="100%" role="img" aria-label="受信した拡張の読み取りの Before / After">
  <defs>
    <marker id="a6-c5-d" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--review-danger)"/></marker>
    <marker id="a6-c5-s" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="var(--review-success)"/></marker>
  </defs>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/router.ts:736" tabindex="0">
    <rect x="10" y="30" width="190" height="50" rx="6"/>
    <text class="name" x="18" y="50">① routeRtp</text>
    <text class="file" x="18" y="67">router.ts:736</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/routing/headerExtensionTable.ts:79" tabindex="0">
    <rect x="290" y="30" width="200" height="50" rx="6"/>
    <text class="name" x="298" y="50">② m-line ごとの対応表</text>
    <text class="file" x="298" y="67">headerExtensionTable.ts:79</text>
  </g>
  <g class="box old">
    <rect x="290" y="115" width="200" height="46" rx="6"/>
    <text class="name" x="298" y="134">旧: 接続全体の 1 つの map</text>
    <text class="file" x="298" y="150">extIdUriMap</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/rtp/src/rtp/rtx.ts:21" tabindex="0">
    <rect x="10" y="190" width="190" height="50" rx="6"/>
    <text class="name" x="18" y="210">③ unwrapRtx / RED 分割</text>
    <text class="file" x="18" y="227">rtx.ts:21 / handler.ts:77</text>
  </g>
  <g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpReceiver.ts:1770" tabindex="0">
    <rect x="580" y="190" width="190" height="50" rx="6"/>
    <text class="name" x="588" y="210">④ 対応を添えて配信</text>
    <text class="file" x="588" y="227">rtpReceiver.ts:1770</text>
  </g>
  <path class="added" d="M200 55H290" marker-end="url(#a6-c5-s)"/>
  <path class="removed" d="M105 80V138H290" marker-end="url(#a6-c5-d)"/>
  <path class="added" d="M490 55H675V190" marker-end="url(#a6-c5-s)"/>
  <path class="added" d="M200 215H580" marker-end="url(#a6-c5-s)"/>
  <text class="label" x="300" y="208">拡張を引き継いで復元（旧: 捨てる）</text>
  <path class="same" d="M10 275H34"/><text class="label" x="40" y="279">変わらない</text>
  <path class="removed" d="M130 275H154"/><text class="label" x="160" y="279">消えた経路</text>
  <path class="added" d="M260 275H284"/><text class="label" x="290" y="279">足した経路</text>
</svg>
</div>

#### 箱ごとの解説

① **解析の順序** ([packages/webrtc/src/media/router.ts:736](review-diff:packages/webrtc/src/media/router.ts:736)): 先に SSRC から受け手を決め、その後で拡張を読みます。

② **対応の選択** ([packages/webrtc/src/media/routing/headerExtensionTable.ts:79](review-diff:packages/webrtc/src/media/routing/headerExtensionTable.ts:79)): 受け手の m-line が分かり、全要素の ID を持っていればその対応を使います。それ以外は同じ transport の m-line を合わせ、ID ごとに最後に交渉した割り当てを使います。BUNDLE を使わない接続では、audio と video が同じ ID を別の URI に使えます。ID 再割り当ての検査も、同じ m-line か同じ BUNDLE group に限ります（[packages/webrtc/src/sdpManager.ts:668](review-diff:packages/webrtc/src/sdpManager.ts:668)）。

③ **復元したパケット** ([packages/rtp/src/rtp/rtx.ts:21](review-diff:packages/rtp/src/rtp/rtx.ts:21)): `unwrapRtx` は拡張と profile を引き継ぎ、`wrapRtx`（[packages/rtp/src/rtp/rtx.ts:53](review-diff:packages/rtp/src/rtp/rtx.ts:53)）も元の形式で再送します。audio RED は主 block のパケットだけが引き継ぎます（[packages/rtp/src/rtp/red/handler.ts:77](review-diff:packages/rtp/src/rtp/red/handler.ts:77)）。冗長 block には RED が運ばないので付きません。

④ **配信** ([packages/webrtc/src/media/rtpReceiver.ts:1770](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1770)): `info.headerExtensions` に配信時点の ID → URI（[packages/webrtc/src/media/router.ts:659](review-diff:packages/webrtc/src/media/router.ts:659)）を載せます。後の再交渉で古いパケットを誤読しません。

受信バイト列の解析では、ID 15 と、長さフィールドが 0 でない ID 0 の要素でブロックの解析を終えます（[packages/rtp/src/rtp/rtp.ts:231](review-diff:packages/rtp/src/rtp/rtp.ts:231)）。payload はブロックの後から読むので、`deSerialize` が受理したパケットは `serialize` できます。

#### 確認方法

- m-line ごとの解析: [packages/webrtc/tests/media/headerExtensionForwarding.test.ts:453](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:453)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:494](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:494)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:521](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:521)、[packages/webrtc/tests/issue/googleMeetInterop.test.ts:474](review-file:packages/webrtc/tests/issue/googleMeetInterop.test.ts:474)
- 復元: [packages/rtp/tests/rtp/rtx.test.ts:88](review-file:packages/rtp/tests/rtp/rtx.test.ts:88)、[packages/rtp/tests/rtp/red/handler.test.ts:110](review-file:packages/rtp/tests/rtp/red/handler.test.ts:110)、[packages/webrtc/tests/media/headerExtensionForwarding.test.ts:396](review-file:packages/webrtc/tests/media/headerExtensionForwarding.test.ts:396)、[packages/rtp/tests/rtp/packet.test.ts:364](review-file:packages/rtp/tests/rtp/packet.test.ts:364)

#### 差分の読み順

[packages/webrtc/src/media/router.ts:736](review-diff:packages/webrtc/src/media/router.ts:736) → [packages/webrtc/src/media/routing/headerExtensionTable.ts:79](review-diff:packages/webrtc/src/media/routing/headerExtensionTable.ts:79) → [packages/rtp/src/rtp/rtx.ts:21](review-diff:packages/rtp/src/rtp/rtx.ts:21) → [packages/rtp/src/rtp/red/handler.ts:77](review-diff:packages/rtp/src/rtp/red/handler.ts:77) → [packages/webrtc/src/media/rtpReceiver.ts:1770](review-diff:packages/webrtc/src/media/rtpReceiver.ts:1770)

## 6. 具体例の通し追跡

入力例を 1 つ決めて、全体マップの ① → ② → ③ を追い、最後にそのパケットを転送する場合（⑤ → ④）を追います。

**入力:** video だけを持つ `RTCPeerConnection` に、`headerExtensions.video` として `sdes:mid`（ID なし）、`transport-cc`（ID なし）、`abs-send-time`（ID なし）、`video-orientation`（`id: 13`）を設定します。`addTransceiver("video")` の後、受信した remote offer の video m-line は `a=extmap:4096 urn:ietf:params:rtp-hdrext:sdes:mid` だけで、`a=extmap-allow-mixed` は含みません。offer 適用後に `transceiver.setCodecPreferences([transceiver.codecs[0]])` を呼んで `createAnswer()` します。

1. **章 1（設定の ID 採番）**: `PeerConfig.headerExtensions` の入力（①）を複製し（[packages/webrtc/src/api/peerConfig.ts:1242](review-diff:packages/webrtc/src/api/peerConfig.ts:1242)）、明示 ID 13 を検証して保持します（②）。ID のない URI には順に 1〜3 が付き（`sdes:mid` = 1、`transport-cc` = 2、`abs-send-time` = 3、`video-orientation` = 13）、`getConfiguration()` と offer の extmap にこの ID が出ます（③・④）。別の new m-line を足すときは ⑤・⑥ で live な m-line の ID と突き合わせ、停止・置換済み m-line の ID は予約しません。
2. **章 2（two-byte と extmap-allow-mixed）**: 届いた offer は `a=extmap-allow-mixed` を持たないので、SDP parse は `extMapAllowMixed=false` にします（①）。offer 適用時には `setRemoteRTP` が `extMapAllowMixed=false` を transceiver / sender に渡します（②）。この m-line の交渉結果は ID 4096 が範囲外なので空になり、送信ストリームは two-byte を必要としない one-byte 方針です。汎用 profile（例: `0xabcd`）のパケットが来ても、③・⑥ で RFC 8285 one-byte 形式へ作り直し、MID / TWCC が stamp されます（⑦）。`a=extmap-allow-mixed` がないため、one-byte に収まらない転送要素を含むパケットは形式を切り替えず、その要素を省きます（④・⑤）。もし同じ送信元が ID 15 の extension を交渉していれば、`sendStreamNeedsTwoByteForm` が true になり、全パケットが two-byte になります。
3. **章 3（answer の extmap）**: `setCodecPreferences()` により `createAnswer()` の codec 再解決が走ります（③）。この transceiver には pending offer の `remoteMedia` があるため、④ では `refreshAnswerCodecs` だけを行い、⑤ の設定 ID 補充は呼びません。交渉結果の `transceiver.headerExtensions` は空のままなので、⑥ の `buildAnswerSdp` はこの m-line に `a=extmap` を出しません（offer の extmap の部分集合＝空）。もし offer の ID が 4096 ではなく 15 であれば ①・② で交渉され、章 2 の two-byte 送信と章 3 の answer で同じ ID 15 が使われます。

4. **章 5 と章 4（受信して別の接続へ転送）**: 別の接続から video を受信し、その接続では `video-orientation` が ID 5 だとします。受信側は m-line の対応で ID 5 を読み、`info.headerExtensions` に載せます（章 5）。下流の sender が同じ URI を ID 13 で交渉していれば、要素は ID 13 に付け替わり、MID は下流の値になります（章 4）。ID 4096 の offer を受けた上の接続のように下流の交渉結果が空なら、`"standard"` は要素を落とし `notNegotiated` に数えます。

この追跡のとおり、設定の値、SDP の交渉結果、送信形式、answer の extmap はそれぞれ独立に上書きされず、同じ 1 つの交渉結果から決まります。

## 7. 判断理由・リスク・検証結果

### 判断理由

- **衝突や範囲外の明示 ID を警告でなく `TypeError` にする理由**: 修正前は明示 ID が無条件に上書きされていたため、明示 ID に依存する既存の動作はありません。警告で受け入れると衝突した片方を任意に振り直すことになり、今回のような不整合が残ります。同じ関数の既存の検証（`maxMessageSize` など）も例外で拒否しています。
- **同じ URI に kind ごとの別 ID を許す理由**: RFC 8285 / RFC 8843 が禁じるのは 1 つの ID が複数の URI を指すことであり、同じ URI が audio / video で別 ID になることではありません。Chrome 実機でもこの構成を answer できることを E2E で確認しました。
- **14 を超える自動採番を残す理由**: 拒否すると ID を明示していない利用者のコンストラクタが例外になります。RFC 8285 の two-byte 送信を実装して 1〜255 を受け入れ、255 を超える場合だけ `TypeError` にしました。
- **送信形式を `a=extmap-allow-mixed` に従わせる理由**: パケットごとに最小形式を選ぶと、同じストリームで one-byte と two-byte が混ざります。RFC 8285 §6 は `a=extmap-allow-mixed` を交渉していない相手との混在を禁じています。werift が自分で書く要素は混ぜず、未交渉ではストリーム全体を 1 つの形式に固定します。交渉済みの場合だけ、収まらない転送要素のパケットを two-byte にします。
- **汎用 RFC 3550 profile を RFC 8285 に作り直す理由**: 汎用 profile の不透明な拡張ブロックは RFC 8285 の要素と同居できず、そのまま送ると MID / TWCC が失われるか `serialize` で例外になっていました。転送時はストリームの RFC 8285 形式へ作り直し、交渉した拡張を stamp します。汎用ブロック自体は転送しません。
- **転送の ID を受信時の対応表で付け替える理由**: ID はその接続で交渉した対応でしか意味を持ちません。パケットだけでは判別できず、後から受信側の現在の対応を読むと、再交渉後に古いパケットを誤読します。
- **モードを 2 つにする理由**: 未交渉の要素は相手が意味を知らず ID 衝突の危険があるため、既定は落とします。SDP にない独自データを自前の受信側へ送る用途だけ `"passthrough"` を選びます。
- **RTX の設定・SDP munging・`enumerateDevices` を変更しない理由**: RTX は設定すれば werift が FID / apt / 再送を正しく扱うことをテストで確認しました。ページが書き換えた offer は Chrome と同じく狭める変更だけを受け入れ、足す変更は `InvalidModificationError` にします。`enumerateDevices` は werift の RTP 交渉に関与しません（[docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:264](review-file:docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:264)）。

### リスクと影響

- **offer の extmap ID が変わる（Breaking）**: ID を明示せず、audio と video の両方に同じ URI を置いた構成の offer では、以前は audio → video の通し番号だった ID が URI ごとに同じ ID になります。answer は offer の ID を引き継ぐので変わりません。RTP の extension を固定 ID で読むアプリ、ID を固定している SFU、SDP を文字列で検証するテストは影響を受けます。旧番号を保つには `new RTCRtpHeaderExtensionParameters({ uri, id })` で ID を明示します。
- **新しく `TypeError` になる構成**: 異なる URI に同じ ID を明示した構成、1〜255 の整数でない ID（0・256 以上・4096〜4351・非整数）を明示した構成、`headerExtensions` に配列を渡した構成です。コンストラクタと `setConfiguration` の両方で拒否され、config は変わりません。
- **`RtpHeader.serialize` が新しく例外を投げる**: 選んだ形式に入らない ID や長さは、理由付きの `Error` になります（[packages/rtp/src/rtp/rtp.ts:364](review-diff:packages/rtp/src/rtp/rtp.ts:364)）。`werift-rtp` を直接使うコードが対象です。
- **`setConfiguration` の `headerExtensions` の置き換え**: `deepMerge` は `headerExtensions` オブジェクトを丸ごと置き換えるため、audio だけを渡すと video の設定は消えます。これは修正前からの挙動です。新しく変わった点は、残った URI が以前の ID を引き継ぎ、外した URI の ID を予約し続けることです。
- **未交渉の拡張は転送されなくなる**: 以前届いていた拡張に頼る構成は、下流の `headerExtensions` に URI を足してください（章 4）。
- **`"passthrough"` は RFC 8285 の制約を外れうる**: `a=extmap-allow-mixed` 未交渉の相手にも形式を混ぜます。汎用ブロックのパケットには MID も TWCC も付かず、帯域推定に入りません。ブラウザ向けには使いません。
- **受信の `extIdUriMap` は観測用**: パケットの解析には使わなくなりました。BUNDLE を使わない接続では、最後に登録した URI だけが見えます（[packages/webrtc/src/media/router.ts:181](review-diff:packages/webrtc/src/media/router.ts:181)）。
- **未検証**: 実際の Google Meet への接続と WPT は実行していません。Meet の SDP は合成フィクスチャ（[packages/webrtc/tests/issue/googleMeetInterop.fixture.ts](review-file:packages/webrtc/tests/issue/googleMeetInterop.fixture.ts)）です。ID の違う接続間の転送は werift 同士の接続テストでの確認です。
- **差分の大きさ**: チケット開始時の目的（回帰テストで固定する）に、追加要件 2.6〜2.8 と RED の修正が加わっています。公開 API の追加（`rtpHeaderExtensionMode`、`sourceHeaderExtensions`、`getDroppedHeaderExtensionStats()`、`werift-rtp` の export）は [changelog.md](review-diff:changelog.md) と合わせて確認してください。

### 検証結果

次の表はチケット 6.19 の記録です（[docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:445](review-file:docs/tickets/TICKET-ticket-a6ab5802-e129-417a-953d-ca98511fb966.md:445)）。**この解説の作成時には再実行していません。** 対象の `d0fa6d3d9` / `7ec66271e` と現在の HEAD `b9ab53636` の間に、`packages/` のコードの変更はありません。

| 確認したこと | 記録された結果 |
| --- | --- |
| webrtc の `npm test`（分割なし、`7ec66271e`） | 220 files / 7405 tests passed、失敗 0、5 files / 218 tests skipped |
| common・ice・dtls・rtp・sctp・ice-server・pbt の `npm test` | 成功 |
| `npm run type`、`sans-io:check`、`test:sans-io`、`test:types`、`npm run doc` | 成功 |
| `npm run sans-io:scriptc` | 成功（218 marked、coverage blockers 0） |
| `pbt:deep`（webrtc 35 suites / 19705 tests、rtp 3 suites / 3300 tests） | 0 confirmed・0 flaky |
| Chrome E2E | 33 files / 94 tests と 4 files / 43 tests passed |
| Firefox E2E（[e2e/firefox-runs/20261222T093511Z-d0fa6d3d9.json](review-file:e2e/firefox-runs/20261222T093511Z-d0fa6d3d9.json)） | 85 passed、0 failed、9 skipped |
| `tools/negotiation-diff`（develop `b9c4b6271` と比較、70 seeds） | regressions / divergences / hangs / state differences すべて 0。headerExtensions を指定しない構成なので、ID 採番は PBT が確認 |

修正前の一時 worktree（`c25fac7ef`）では、ID 採番系のテスト 10 件が失敗し、修正後に通過した記録があります。
