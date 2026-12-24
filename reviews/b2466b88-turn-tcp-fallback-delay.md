---
ide:
  viewer: review-document
  version: 1
  title: "UDP無応答時のTURN TCP fallbackを早期開始するオプション"
  dock: right
  baseCommit: "09e274a6dbc65b53cf7ca1e3894723f21c9428f0"
  lineBase:
    ".": "a5dd3bf0e53eb83a465e3bd8b5a66829ef138f0b"
---
# UDP 無応答時の TURN TCP fallback を早く始めるオプション

## 概要

オプション `iceTurnTcpFallbackDelayMs`(`werift-ice` では `turnTcpFallbackDelayMs`)を追加しました。指定すると、`turn:`(UDP)サーバーの TCP 試行を UDP の失敗を待たずに始め、先に成功した方だけを relay 候補にします。既定は無効です。未指定で変わるのは、ICE restart で置き換わった世代が TCP を始めなくなる点だけです。

実装担当の測定(127.0.0.1、3回)では、UDP 無応答 / TCP 可の最初の relay が未指定で 6380〜6381ms、500ms 指定で 503〜517ms でした。

対象は Issue #986、比較の基点は `09e274a6d`、対象コミットは `a5dd3bf0e` です。

## 全体マップ

角括弧の数字は章番号です。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 260" role="img" aria-label="変更の全体マップ">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:236" tabindex="0">
<rect x="10" y="10" width="200" height="46" rx="6"/>
<text x="20" y="29">[1] PeerConfig</text><text x="20" y="46">peerConfig.ts:236</text>
</g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:255" tabindex="0">
<rect x="240" y="10" width="200" height="46" rx="6"/>
<text x="250" y="29">[1] createTransport</text><text x="250" y="46">secureTransport…:255</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/iceBase.ts:662" tabindex="0">
<rect x="470" y="10" width="200" height="46" rx="6"/>
<text x="480" y="29">[1] IceOptions</text><text x="480" y="46">iceBase.ts:662</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:985" tabindex="0">
<rect x="240" y="100" width="200" height="46" rx="6"/>
<text x="250" y="119">[1] gatherRelayCandidate</text><text x="250" y="136">candidateGatherer:985</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:716" tabindex="0">
<rect x="10" y="100" width="200" height="46" rx="6"/>
<text x="20" y="119">[3] generationEnd</text><text x="20" y="136">ice.ts:716</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1003" tabindex="0">
<rect x="470" y="100" width="200" height="46" rx="6"/>
<text x="480" y="119">[5] 指定なしの経路</text><text x="480" y="136">candidateGatherer:1003</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1098" tabindex="0">
<rect x="240" y="190" width="200" height="46" rx="6"/>
<text x="250" y="209">[4] allocateWithEarly…</text><text x="250" y="226">candidateGatherer:1098</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:39" tabindex="0">
<rect x="470" y="190" width="200" height="46" rx="6"/>
<text x="480" y="209">[2] raceTurnTcpFallback</text><text x="480" y="226">turnTcpFallback.ts:39</text>
</g>
<path class="added" d="M210 33H240" marker-end="url(#arrow)"/>
<path class="added" d="M440 33H470" marker-end="url(#arrow)"/>
<path class="added" d="M570 56V80H340V100" marker-end="url(#arrow)"/>
<path class="same" d="M440 123H470" marker-end="url(#arrow)"/>
<path class="added" d="M340 146V190" marker-end="url(#arrow)"/>
<path class="added" d="M440 213H470" marker-end="url(#arrow)"/>
<path class="added" d="M110 146V246H570V236" marker-end="url(#arrow)"/>
<text x="450" y="171">未指定は右 [5]</text>
<text x="225" y="171">指定あり</text>
<text x="120" y="258">中止シグナル</text>
</svg>

## 第1章 オプションの追加と分岐

数値を指定した UDP サーバーだけが新しい経路に入ります。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 250" role="img" aria-label="オプションの受け渡しと分岐">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:236" tabindex="0">
<rect x="10" y="20" width="190" height="46" rx="6"/>
<text x="20" y="39">① iceTurnTcpFallback…</text><text x="20" y="56">peerConfig.ts:236</text>
</g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:255" tabindex="0">
<rect x="245" y="20" width="190" height="46" rx="6"/>
<text x="255" y="39">② createTransport</text><text x="255" y="56">secureTransport…:255</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:9" tabindex="0">
<rect x="480" y="20" width="190" height="46" rx="6"/>
<text x="490" y="39">③ normalize…Delay</text><text x="490" y="56">turnTcpFallback.ts:9</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:985" tabindex="0">
<rect x="480" y="120" width="190" height="46" rx="6"/>
<text x="490" y="139">④ fallbackDelayMs</text><text x="490" y="156">candidateGatherer:985</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:993" tabindex="0">
<rect x="245" y="120" width="190" height="46" rx="6"/>
<text x="255" y="139">⑤ 競争(第2章)</text><text x="255" y="156">candidateGatherer:993</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:999" tabindex="0">
<rect x="10" y="120" width="190" height="46" rx="6"/>
<text x="20" y="139">⑥ 従来の逐次 fallback</text><text x="20" y="156">candidateGatherer:999</text>
</g>
<path class="added" d="M200 43H245" marker-end="url(#arrow)"/>
<path class="added" d="M435 43H480" marker-end="url(#arrow)"/>
<path class="added" d="M575 66V120" marker-end="url(#arrow)"/>
<path class="added" d="M480 143H435" marker-end="url(#arrow)"/>
<path class="same" d="M575 166V196H105V166" marker-end="url(#arrow)"/>
<text x="440" y="112">数値</text>
<text x="230" y="212">undefined(未指定・無効値・udp 以外)</text>
<g transform="translate(10 230)">
<line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
<line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路(指定時)</text>
<line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">足した経路</text>
</g>
</svg>

① 公開 API は [packages/webrtc/src/api/peerConfig.ts:236](review-diff:packages/webrtc/src/api/peerConfig.ts:236) の `PeerConfig.iceTurnTcpFallbackDelayMs` です。既定値は `undefined` です。

② [packages/webrtc/src/secureTransportManager.ts:255](review-diff:packages/webrtc/src/secureTransportManager.ts:255) が `IceOptions` へ渡します。型と仕様の説明は [packages/ice/src/iceBase.ts:662](review-diff:packages/ice/src/iceBase.ts:662) にあります。`setConfiguration()` での変更は、以後に作る ICE transport にだけ効きます。

③ [packages/ice/src/internal/turnTcpFallback.ts:9](review-diff:packages/ice/src/internal/turnTcpFallback.ts:9) は、負数、非有限値、2147483647 超を `undefined` にします。上限を超える値は `setTimeout` が 1ms 後に実行するためです。

④ [packages/ice/src/candidateGatherer.ts:985](review-diff:packages/ice/src/candidateGatherer.ts:985) は `transport` が `"udp"` のときだけ値を正規化します。`tcp` / `tls` の項目は影響を受けません。

⑤ 数値なら [packages/ice/src/candidateGatherer.ts:993](review-diff:packages/ice/src/candidateGatherer.ts:993) から第4章の関数を経て、第2章の競争に入ります。

⑥ `undefined` なら [packages/ice/src/candidateGatherer.ts:999](review-diff:packages/ice/src/candidateGatherer.ts:999) の逐次 fallback を通ります。

確認方法は、伝播を [packages/webrtc/tests/transport/ice.test.ts:571](review-diff:packages/webrtc/tests/transport/ice.test.ts:571)、無効値を [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:36](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:36)、`tcp` / `tls` への非影響を [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:406](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:406) で確かめます。

差分の読み順は [packages/webrtc/src/api/peerConfig.ts:236](review-diff:packages/webrtc/src/api/peerConfig.ts:236) → [packages/webrtc/src/secureTransportManager.ts:255](review-diff:packages/webrtc/src/secureTransportManager.ts:255) → [packages/ice/src/iceBase.ts:662](review-diff:packages/ice/src/iceBase.ts:662) → [packages/ice/src/internal/turnTcpFallback.ts:9](review-diff:packages/ice/src/internal/turnTcpFallback.ts:9) → [packages/ice/src/candidateGatherer.ts:985](review-diff:packages/ice/src/candidateGatherer.ts:985) です。

## 第2章 UDP と TCP の競争

先に成功した試行を採用し、もう一方は中止します。成功してしまった分は close します。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 360" role="img" aria-label="UDP と TCP の競争">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:106" tabindex="0">
<rect x="10" y="20" width="180" height="46" rx="6"/>
<text x="20" y="39">① UDP Allocate</text><text x="20" y="56">turnTcpFallback.ts:106</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:108" tabindex="0">
<rect x="10" y="130" width="180" height="46" rx="6"/>
<text x="20" y="149">② 遅延タイマー</text><text x="20" y="166">turnTcpFallback.ts:108</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:98" tabindex="0">
<rect x="250" y="130" width="180" height="46" rx="6"/>
<text x="260" y="149">③ TCP Allocate</text><text x="260" y="166">turnTcpFallback.ts:98</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:62" tabindex="0">
<rect x="480" y="20" width="190" height="46" rx="6"/>
<text x="490" y="39">④ 先の成功で確定</text><text x="490" y="56">turnTcpFallback.ts:62</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:66" tabindex="0">
<rect x="480" y="130" width="190" height="46" rx="6"/>
<text x="490" y="149">⑤ 負けを中止・解放</text><text x="490" y="166">turnTcpFallback.ts:66</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:90" tabindex="0">
<rect x="250" y="250" width="180" height="46" rx="6"/>
<text x="260" y="269">⑥ 両方失敗</text><text x="260" y="286">turnTcpFallback.ts:90</text>
</g>
<path class="added" d="M100 66V130" marker-end="url(#arrow)"/>
<path class="added" d="M190 153H250" marker-end="url(#arrow)"/>
<path class="same" d="M190 56L250 133" marker-end="url(#arrow)"/>
<path class="added" d="M190 33H480" marker-end="url(#arrow)"/>
<path class="added" d="M340 130V100H520V66" marker-end="url(#arrow)"/>
<path class="added" d="M575 66V130" marker-end="url(#arrow)"/>
<path class="same" d="M340 176V250" marker-end="url(#arrow)"/>
<path class="same" d="M40 66V100H20V273H250" marker-end="url(#arrow)"/>
<text x="198" y="148">満了</text>
<text x="195" y="100">UDP 失敗</text>
<text x="300" y="26">UDP 成功</text>
<text x="350" y="95">TCP 成功</text>
<text x="30" y="265">UDP も失敗</text>
<text x="348" y="215">TCP も失敗</text>
<g transform="translate(10 340)">
<line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
<line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路(指定時)</text>
<line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">足した経路</text>
</g>
</svg>

① [packages/ice/src/internal/turnTcpFallback.ts:106](review-diff:packages/ice/src/internal/turnTcpFallback.ts:106) で UDP を始めます。指定時も UDP は止めません。

② [packages/ice/src/internal/turnTcpFallback.ts:108](review-diff:packages/ice/src/internal/turnTcpFallback.ts:108) は、`0` なら直ちに TCP を始め、正の値ならタイマーを掛けます。

③ [packages/ice/src/internal/turnTcpFallback.ts:98](review-diff:packages/ice/src/internal/turnTcpFallback.ts:98) が TCP の開始を1回に制限します。UDP が先に失敗した場合は、遅延を待たずに呼ばれます。

④ [packages/ice/src/internal/turnTcpFallback.ts:62](review-diff:packages/ice/src/internal/turnTcpFallback.ts:62) は `await` を挟まずに勝敗を確定します。判定と負けた側の中止の間に、別の結果は割り込めません。

⑤ [packages/ice/src/internal/turnTcpFallback.ts:66](review-diff:packages/ice/src/internal/turnTcpFallback.ts:66) で残りの試行を abort します。確定後に届いた成功は [packages/ice/src/internal/turnTcpFallback.ts:77](review-diff:packages/ice/src/internal/turnTcpFallback.ts:77) で release します。release 側は [packages/ice/src/candidateGatherer.ts:1110](review-diff:packages/ice/src/candidateGatherer.ts:1110) で、close の失敗はログに残すだけです。gathering は負けた側の終了を待ちません。

⑥ 片方の失敗は、もう片方が動いていれば待ちます。両方失敗したときだけ [packages/ice/src/internal/turnTcpFallback.ts:90](review-diff:packages/ice/src/internal/turnTcpFallback.ts:90) で失敗にします。呼び出し元は完了順ではなく UDP、TCP の順でエラーを記録します([packages/ice/src/candidateGatherer.ts:1122](review-diff:packages/ice/src/candidateGatherer.ts:1122))。701 が2件なら後者が選ばれるため、この順で現行の文言を保ちます。

確認方法は次のテストです。

- 成功の順序: [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:185](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:185)、[packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:204](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:204)、[packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:241](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:241)、[packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:266](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:266)、[packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:298](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:298)
- 失敗の通知: [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:93](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:93)
- 複数サーバー、IPv6 と `portRange`: [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:339](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:339)、[packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:377](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:377)
- 乱数で場面を作るプロパティテスト: [packages/ice/tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts:112](review-diff:packages/ice/tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts:112)

差分の読み順は [packages/ice/src/internal/turnTcpFallback.ts:39](review-diff:packages/ice/src/internal/turnTcpFallback.ts:39) → [packages/ice/src/internal/turnTcpFallback.ts:72](review-diff:packages/ice/src/internal/turnTcpFallback.ts:72) → [packages/ice/src/internal/turnTcpFallback.ts:98](review-diff:packages/ice/src/internal/turnTcpFallback.ts:98) → [packages/ice/src/internal/turnTcpFallback.ts:62](review-diff:packages/ice/src/internal/turnTcpFallback.ts:62) → [packages/ice/src/candidateGatherer.ts:1108](review-diff:packages/ice/src/candidateGatherer.ts:1108) です。

## 第3章 ICE restart と close での中止

指定時は、世代が終わると UDP と TCP の両方が直ちに止まります。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 250" role="img" aria-label="ICE restart と close の中止">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:716" tabindex="0">
<rect x="10" y="20" width="180" height="46" rx="6"/>
<text x="20" y="39">① restart()</text><text x="20" y="56">ice.ts:716</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2455" tabindex="0">
<rect x="10" y="120" width="180" height="46" rx="6"/>
<text x="20" y="139">② close()</text><text x="20" y="156">ice.ts:2455</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:320" tabindex="0">
<rect x="250" y="70" width="180" height="46" rx="6"/>
<text x="260" y="89">③ generationEnd</text><text x="260" y="106">ice.ts:320</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:70" tabindex="0">
<rect x="480" y="20" width="190" height="46" rx="6"/>
<text x="490" y="39">④ 競争を cancelled に</text><text x="490" y="56">turnTcpFallback.ts:70</text>
</g>
<g class="box">
<rect x="480" y="120" width="190" height="46" rx="6"/>
<text x="490" y="139">⑤ 旧世代の UDP 再送</text><text x="490" y="156">約 6.35 秒継続</text>
</g>
<path class="added" d="M190 43L250 83" marker-end="url(#arrow)"/>
<path class="added" d="M190 143L250 103" marker-end="url(#arrow)"/>
<path class="added" d="M430 83L480 53" marker-end="url(#arrow)"/>
<path class="removed" d="M190 30H360V10H450V143H480" marker-end="url(#arrow)"/>
<text x="270" y="162">restart では止まらなかった(旧)</text>
<g transform="translate(10 230)">
<line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
<line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路(指定時)</text>
<line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">足した経路</text>
</g>
</svg>

① [packages/ice/src/ice.ts:716](review-diff:packages/ice/src/ice.ts:716) が現世代の `AbortController` を abort し、新しいものに差し替えます。

② [packages/ice/src/ice.ts:2455](review-diff:packages/ice/src/ice.ts:2455) でも同じものを abort します。

③ [packages/ice/src/ice.ts:320](review-diff:packages/ice/src/ice.ts:320) の signal を [packages/ice/src/ice.ts:487](review-diff:packages/ice/src/ice.ts:487) から `GatherHost` 経由で渡します。

④ [packages/ice/src/internal/turnTcpFallback.ts:70](review-diff:packages/ice/src/internal/turnTcpFallback.ts:70) が競争を `cancelled` で確定し、両方の試行を abort します。呼び出し元は `TransactionCancelled` を投げるため、サーバーの失敗として通知しません([packages/ice/src/candidateGatherer.ts:1119](review-diff:packages/ice/src/candidateGatherer.ts:1119))。

⑤ 旧実装では、restart 後も旧世代の UDP 再送が続きました。未指定の経路ではこの再送は今も続きます(第5章)。

確認方法は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:457](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:457)(close でソケットとタイマーが残らない)と [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:504](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:504)(restart 後に旧世代が何も送らない)です。どちらも遅延待ちと並走中の2時点で実行します。

差分の読み順は [packages/ice/src/ice.ts:320](review-diff:packages/ice/src/ice.ts:320) → [packages/ice/src/ice.ts:487](review-diff:packages/ice/src/ice.ts:487) → [packages/ice/src/ice.ts:716](review-diff:packages/ice/src/ice.ts:716) → [packages/ice/src/candidateGatherer.ts:1116](review-diff:packages/ice/src/candidateGatherer.ts:1116) → [packages/ice/src/internal/turnTcpFallback.ts:70](review-diff:packages/ice/src/internal/turnTcpFallback.ts:70) です。

## 第4章 明示した TCP URL との重複回避

指定時、同じサーバーを `transport: "tcp"` でも設定していれば、UDP 項目は TCP を試しません。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 260" role="img" aria-label="明示 TCP がある UDP 項目">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1098" tabindex="0">
<rect x="10" y="70" width="190" height="46" rx="6"/>
<text x="20" y="89">① UDP の項目</text><text x="20" y="106">candidateGatherer:1098</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1115" tabindex="0">
<rect x="250" y="10" width="190" height="46" rx="6"/>
<text x="260" y="29">② UDP だけで競争</text><text x="260" y="46">candidateGatherer:1115</text>
</g>
<g class="box">
<rect x="250" y="140" width="190" height="46" rx="6"/>
<text x="260" y="159">③ 自動 TCP fallback</text><text x="260" y="176">同じサーバーへ 2 本目</text>
</g>
<g class="box">
<rect x="480" y="10" width="190" height="46" rx="6"/>
<text x="490" y="29">④ TCP の項目</text><text x="490" y="46">turnServers の別要素</text>
</g>
<path class="added" d="M105 70V33H250" marker-end="url(#arrow)"/>
<path class="removed" d="M105 116V163H250" marker-end="url(#arrow)"/>
<path class="same" d="M575 56V100" marker-end="url(#arrow)"/>
<text x="110" y="25">同じ address・認証</text>
<text x="110" y="185">削除(指定時のみ)</text>
<text x="520" y="118">TCP の relay</text>
<g transform="translate(10 240)">
<line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
<line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路(指定時)</text>
<line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">足した経路</text>
</g>
</svg>

① [packages/ice/src/candidateGatherer.ts:1098](review-diff:packages/ice/src/candidateGatherer.ts:1098) で、アドレス、ポート、username、password がすべて一致する TCP 項目を探します。

② 一致すれば [packages/ice/src/candidateGatherer.ts:1115](review-diff:packages/ice/src/candidateGatherer.ts:1115) で遅延を `undefined` にします。UDP 項目は UDP だけを試します。

③ 従来あった同じサーバーへの2本目の TCP 接続は、指定時には作りません。

④ 明示した TCP 項目の処理は変えていません。

UDP が届かない網では、UDP の URL に 701 が通知されます。また、gathering 完了は UDP の失敗を待ちます。早く完了させたい場合は、TCP の URL を併記せず UDP の URL とこのオプションを使います。

確認方法は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:130](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:130) です。差分の読み順は [packages/ice/src/candidateGatherer.ts:1098](review-diff:packages/ice/src/candidateGatherer.ts:1098) → [packages/ice/src/candidateGatherer.ts:1115](review-diff:packages/ice/src/candidateGatherer.ts:1115) です。

## 第5章 置き換え済み世代の TCP fallback をやめる(指定なしの経路)

結果が必ず破棄される TCP の試行を始めないようにしました。

<style>
.flow{width:100%;max-width:680px}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 680 220" role="img" aria-label="置き換え済み世代の TCP fallback">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:999" tabindex="0">
<rect x="10" y="60" width="190" height="46" rx="6"/>
<text x="20" y="79">① UDP 失敗</text><text x="20" y="96">candidateGatherer:999</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1003" tabindex="0">
<rect x="250" y="60" width="190" height="46" rx="6"/>
<text x="260" y="79">② stale() の確認</text><text x="260" y="96">candidateGatherer:1003</text>
</g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1006" tabindex="0">
<rect x="480" y="10" width="190" height="46" rx="6"/>
<text x="490" y="29">③ TCP fallback</text><text x="490" y="46">candidateGatherer:1006</text>
</g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1004" tabindex="0">
<rect x="480" y="110" width="190" height="46" rx="6"/>
<text x="490" y="129">④ 例外を返して終了</text><text x="490" y="146">candidateGatherer:1004</text>
</g>
<path class="same" d="M200 83H250" marker-end="url(#arrow)"/>
<path class="same" d="M440 75L480 40" marker-end="url(#arrow)"/>
<path class="removed" d="M440 83H510V60" marker-end="url(#arrow)"/>
<path class="added" d="M440 95L480 125" marker-end="url(#arrow)"/>
<text x="380" y="30">現世代</text>
<text x="515" y="82">旧世代でも(旧)</text>
<text x="390" y="150">旧世代</text>
<g transform="translate(10 200)">
<line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text>
<line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路(指定時)</text>
<line class="added" x1="330" y1="10" x2="354" y2="10"/><text x="360" y="14">足した経路</text>
</g>
</svg>

① UDP の失敗は従来どおり [packages/ice/src/candidateGatherer.ts:999](review-diff:packages/ice/src/candidateGatherer.ts:999) で記録します。

② [packages/ice/src/candidateGatherer.ts:1003](review-diff:packages/ice/src/candidateGatherer.ts:1003) の条件に `stale()` を加えました。

③ 現世代の UDP 項目は、従来どおり [packages/ice/src/candidateGatherer.ts:1006](review-diff:packages/ice/src/candidateGatherer.ts:1006) で TCP を試します。

④ 置き換え済みの世代は [packages/ice/src/candidateGatherer.ts:1004](review-diff:packages/ice/src/candidateGatherer.ts:1004) で UDP の例外を返します。

確認方法は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:152](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:152) です。差分の読み順は [packages/ice/src/candidateGatherer.ts:999](review-diff:packages/ice/src/candidateGatherer.ts:999) → [packages/ice/src/candidateGatherer.ts:1003](review-diff:packages/ice/src/candidateGatherer.ts:1003) です。

## 具体例の通し追跡

入力は `turn:turn.example.com`(UDP のみ)と `iceTurnTcpFallbackDelayMs: 500` で、UDP が遮断され TCP は通る網とします。

| 時刻の目安 | 通る場所 | 起きること |
| --- | --- | --- |
| 設定時 | 第1章 ①②④ | 500 が `IceOptions` に入り、新しい経路を選ぶ |
| 開始時 | 第4章 ① | 明示 TCP の項目はないので、遅延は 500 のまま |
| 0ms | 第2章 ①② | UDP を送り、タイマーを掛ける |
| 500ms | 第2章 ③ | TCP を始める |
| TCP 成功時 | 第2章 ④⑤ | relay 候補を1件追加し、UDP を中止する |

採用後の `configuredTransport` は設定値の `"udp"` のままです。ICE restart 時の照合に使うためです。

## 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 自動 TCP を遅延開始する | 正常な UDP では TCP 接続を増やさずに済む | UDP と TCP の URL 併記(Allocation が2件になり、gathering 完了は UDP の失敗を待つ) |
| オプトインにする | 未指定の利用者の挙動を保つ | 既定値の変更 |
| 推奨値を 500ms にする | 認証付き Allocate は最低2往復で、往復 200ms の UDP を維持できた | 250ms(往復 200ms で TCP が選ばれた) |
| 競争処理を別モジュールにする | 試行関数と signal を引数で受け取り、ソケットなしで検査できる | `candidateGatherer.ts` 内への直接実装 |
| 判定は Allocate の完了だけを見る | 条件を単純に保つ | 401 などの応答があれば遅延を延ばす(対象外) |

## レビュアーが確認すべき点とリスク

- **公開 API。** `PeerConfig` と `IceOptions` に項目が1つずつ増えます。`Required<PeerConfig>` の既定値にも追加しています。
- **UDP に戻らない。** TCP を採用した後は、次の ICE restart まで TCP 中継です。往復時間の2倍が遅延より長い網では、UDP が使えても TCP になり得ます。
- **サーバー側の Allocation が残り得る。** 中止した側は LIFETIME=0 を送りません。往復 200ms・遅延 250ms の測定では、サーバーに2件残りました(期限の要求値は600秒、#978 関連)。
- **重複判定は文字列一致。** ホスト名と IP で書き分けた同一サーバーは検出しません。
- **restart 時の挙動は経路で異なる。** 指定時は進行中の試行を即座に中止します。未指定では進行中の試行を続け、TCP fallback だけを始めません。
- **指定時は両方失敗の完了も早くなる。** 両方無応答の gathering 完了は、未指定の約 12.7 秒に対し、指定時は約 6.4〜6.9 秒でした。
- **競合。** チケットは、未マージの PR #983 が同じファイルを変更していると記録しています。先にマージされた場合は、UDP の試行へのバッファサイズ指定の引き継ぎが必要です(PR の現状は未確認です)。

## 検証結果

このドキュメントの作成では、テストを実行していません。以下は記録の引用です。

**レビュー担当(`a5dd3bf0e` を承認)**

- ICE と WebRTC の型検査とテスト、ICE の `pbt:deep`、ルートの `type`・`test:small`・`doc:check`、WebRTC のビルド、import-test の `test:types` が成功しました。
- 追加の develop 相互接続試験は160件成功、1件失敗でした。失敗は `packages/webrtc/tests/interop/develop/peerConnection.interop.test.ts:497`(SPED、ClientHello 損失)で、基点 `09e274a6d` でも再現したため既存の問題と判断しています。

**実装担当**

- 全パッケージのテスト、型チェック、Sans-I/O チェックが成功したと報告しています。
- 実装を5通りに壊し、いずれも新しいテストが失敗することを確認したと報告しています。
- 所要時間、接続数、Allocation 数の表は、チケット末尾の「実装後の測定結果」にあります: [docs/tickets/TICKET-ticket-b2466b88-27d1-4443-a8d5-2f7180b26214.md](review-file:docs/tickets/TICKET-ticket-b2466b88-27d1-4443-a8d5-2f7180b26214.md)

**未完了・未実施**

- CI は、この文書の作成時点で `queued`(`pending`)です。
- 任意の `test:coturn` / `test:pion-turn` は未実施です。
- PR は未作成です。作成時に測定結果と coturn / pion 未実施の転記が必要です。

利用者向けの説明は [packages/webrtc/README.md:322](review-diff:packages/webrtc/README.md:322)、[packages/ice/README.md:27](review-diff:packages/ice/README.md:27)、[changelog.md:35](review-diff:changelog.md:35) にあります。
