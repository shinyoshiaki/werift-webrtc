---
ide:
  viewer: review-document
  version: 1
  title: "TURNのTCP fallbackを早く始め、後からUDPへ移る"
  dock: right
  baseCommit: "a0573c73377dcabb0a7392d1dbf4929941946a03"
  lineBase:
    ".": "94a696bb8c6f70492018e44b006db889e050f0e6"
---
# TURN の TCP fallback を早く始め、後から UDP へ移る

## 概要

UDP が遮断された網で、`turn:` URL だけを設定した利用者が TCP 経由で繋がるまでの時間が、**約6.4秒から約0.5秒**になります。設定は不要です。

- **早く始める:** UDP の応答が500ms なければ、UDP を続けたまま TCP も始めます。
- **先に繋がった方を使う:** TCP が先なら、すぐ TCP で接続します。
- **後から UDP へ移る:** UDP も使えると分かれば、ICE restart なしで UDP 中継へ移ります。TCP は予備に残します。
- **届かない候補があっても移る:** 相手の候補に届かないアドレスが混ざっていても、後から来た UDP 中継を使えます(第4章)。
- **切れた経路から pion も移る:** 経路が途絶えて予備へ移るとき、pion/ice v4.2.3 以降も付いて来ます。TURN を使わない接続にも効きます(第5章)。
- **変えられる:** `iceTurnTcpFallbackDelayMs` で時間を変えられ、`false` で以前の動作に戻せます。

次の表は、中継だけで繋ぐ2端末を 127.0.0.1 で測った接続確立までの時間です(各3回)。

| 網の状態 | 以前(`false` 相当) | 今の既定(500ms) | 使う経路 |
| --- | ---: | ---: | --- |
| UDP が普通に通る | 43〜71ms | 42ms | UDP(変化なし) |
| UDP の往復が200ms | 1021〜1042ms | 1010〜1035ms | UDP(変化なし) |
| UDP が遮断、TCP は通る | 6413〜6414ms | **530ms** | TCP |

対象は Issue #986 です。この文書は、最終承認された `94a696bb8`(コードは `b50363a7d` と同じ。develop との分岐点は `a0573c733`)の内容を説明します。承認を妨げる問題はありません。承認時の軽微な指摘(併記時の説明、close 後の再利用など)には、その後のコミット前の変更で対応しました。内容は「検証結果」の最後の節にあります。行番号のリンクは `94a696bb8` のままです。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[turnTcpFallback.acceptance.test.ts](review-file:packages/webrtc/tests/transport/turnTcpFallback.acceptance.test.ts:1) は、実際の `RTCPeerConnection` 2つを実 TURN サーバーの中継で繋ぎ、UDP だけを止めたり通したりします。

| テスト（モード） | 確認すること |
| --- | --- |
| 既定、offer 側 / answer 側 / `0` を指定 | UDP が無応答でも、約6.4秒を待たずに TCP で接続する。UDP が通ると、再交渉なしで両端が UDP へ移り、データは欠けない |
| 5章C（UDP へ移った後の遮断） | 予備の TCP へ戻り、データは欠けない |
| `false` / `iceNomination: "regular"` で未指定 | 早期開始をせず、UDP の失敗後に TCP で接続する |

answer 側の件では、相手の候補に届かないアドレスを3件混ぜます。

実行: `cd packages/webrtc && npx vitest run tests/transport/turnTcpFallback.acceptance.test.ts`（約12〜14秒、10回連続で成功）。

既定値、指定値、`false`、regular の例外、設定の受け渡し、UDP の継続、優先度、追加の check、failover の9か所を1つずつ壊すと、どれも該当するテストが失敗します。変更前のコードでは、早期接続と UDP への移行に関わる4件が失敗します。詳細はチケットの「受け入れテスト」章にあります。

## 全体マップ

角括弧の数字は章番号です。緑枠は新しい部品か、役割が変わった部品です。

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
<svg class="flow" viewBox="0 0 680 380" role="img" aria-label="変更の全体マップ">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:310" tabindex="0"><rect x="10" y="10" width="170" height="46" rx="6"/><text x="19" y="29">[1] 設定値</text><text x="19" y="46">peerConfig.ts:310</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:14" tabindex="0"><rect x="255" y="10" width="170" height="46" rx="6"/><text x="264" y="29">[1] 待ち時間を決める</text><text x="264" y="46">turnTcpFallback.ts:14</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1385" tabindex="0"><rect x="500" y="10" width="170" height="46" rx="6"/><text x="509" y="29">[8] 併記の確認</text><text x="509" y="46">…Gatherer.ts:1385</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:64" tabindex="0"><rect x="500" y="110" width="170" height="46" rx="6"/><text x="509" y="129">[2] UDP/TCPの競争</text><text x="509" y="146">turnTcpFallback.ts:64</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1322" tabindex="0"><rect x="255" y="110" width="170" height="46" rx="6"/><text x="264" y="129">[3] relay候補の追加</text><text x="264" y="146">…Gatherer.ts:1322</text></g>
<g class="box" data-review-link="review-file:packages/ice/src/ice.ts:1313" tabindex="0"><rect x="10" y="110" width="170" height="46" rx="6"/><text x="19" y="129">[6] gathering完了</text><text x="19" y="146">ice.ts:1313</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:315" tabindex="0"><rect x="500" y="210" width="170" height="46" rx="6"/><text x="509" y="229">[7] 中止の合図</text><text x="509" y="246">ice.ts:315</text></g>
<path class="added" d="M180 33H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 33H500" marker-end="url(#arrow)"/>
<path class="added" d="M585 56V110" marker-end="url(#arrow)"/>
<path class="added" d="M500 133H425" marker-end="url(#arrow)"/>
<path class="same" d="M255 133H180" marker-end="url(#arrow)"/>
<path class="added" d="M585 210V156" marker-end="url(#arrow)"/>
<text x="432" y="28">ミリ秒</text>
<text x="432" y="128">成功</text>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4632" tabindex="0"><rect x="255" y="280" width="170" height="46" rx="6"/><text x="264" y="299">[4] 後の中継をcheck</text><text x="264" y="316">ice.ts:4632</text></g>
<g class="box"><rect x="10" y="280" width="170" height="46" rx="6"/><text x="19" y="299">経路の途絶</text><text x="19" y="316">予備へ移る</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:3658" tabindex="0"><rect x="500" y="280" width="170" height="46" rx="6"/><text x="509" y="299">[5] NOMINATION指名</text><text x="509" y="316">ice.ts:3658</text></g>
<path class="added" d="M340 156V280" marker-end="url(#arrow)"/>
<path class="added" d="M95 326V346H585V326" marker-end="url(#arrow)"/>
<g transform="translate(10 355)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

設定値から待ち時間を決め([1])、同じサーバーが TCP でも設定されていないか確かめ([8])、UDP と TCP を競わせます([2])。成功した側を候補に加え([3])、gathering を終えます([6])。restart と close は競争を外から止めます([7])。後から来た中継は、相手が経路を決める側でも check を送って使えるようにします([4])。選択中の経路が途絶えたときは、指名の方法を変えて予備へ移ります([5])。

## 第1章 設定なしでも500ms後に TCP を始める

以前は UDP の失敗を必ず待ちました。今は500ms だけ待ちます。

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
<svg class="flow" viewBox="0 0 680 200" role="img" aria-label="待ち時間の決まり方">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/api/peerConfig.ts:310" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① 設定値</text><text x="19" y="56">peerConfig.ts:310</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:14" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">② 待ち時間を決める</text><text x="264" y="56">turnTcpFallback.ts:14</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1247" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">③ 早めにTCP開始</text><text x="509" y="56">…Gatherer.ts:1247</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1253" tabindex="0"><rect x="500" y="120" width="170" height="46" rx="6"/><text x="509" y="139">④ UDP失敗後にTCP</text><text x="509" y="156">…Gatherer.ts:1253</text></g>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 43H500" marker-end="url(#arrow)"/>
<path class="removed" d="M380 66V130H500" marker-end="url(#arrow)"/>
<path class="same" d="M300 66V156H500" marker-end="url(#arrow)"/>
<text x="432" y="38">500ms</text>
<text x="388" y="105">以前の未指定</text>
<text x="310" y="174">false / regular で未指定</text>
<g transform="translate(10 170)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① 公開 API は [packages/webrtc/src/api/peerConfig.ts:309](review-diff:packages/webrtc/src/api/peerConfig.ts:310) です。型は `number | false | undefined` で、[packages/webrtc/src/secureTransportManager.ts:259](review-diff:packages/webrtc/src/secureTransportManager.ts:348) が ICE 側の `turnTcpFallbackDelayMs`([packages/ice/src/iceBase.ts:709](review-diff:packages/ice/src/iceBase.ts:712))へ渡します。

② [packages/ice/src/internal/turnTcpFallback.ts:14](review-diff:packages/ice/src/internal/turnTcpFallback.ts:14) が値を待ち時間に変えます。

| 設定値 | 通常 | `iceNomination: "regular"` |
| --- | --- | --- |
| 指定なし、または無効な値(負数、`NaN` など) | 500ms 後に始める | 早く始めない |
| 数値(`0` は同時) | その時間で始める | その時間で始める |
| `false` | 早く始めない | 早く始めない |

`"regular"` は、werift が経路を決める側のとき、一度選んだ経路を変えない設定です。相手が決める側なら、相手の指名に従って移ります。交渉済みの `iceRenomination` を併用した場合も移れます。どちらも候補を集め始める時点では決まっていません。往復300ms の網で500ms を当てはめると、UDP が使えるのに TCP のままになりました。そのため自動では適用しません。

③ 待ち時間があれば [packages/ice/src/candidateGatherer.ts:1247](review-diff:packages/ice/src/candidateGatherer.ts:1247) から第2章の競争に入ります。

④ なければ [packages/ice/src/candidateGatherer.ts:1253](review-diff:packages/ice/src/candidateGatherer.ts:1253) で、以前と同じく UDP の失敗後に TCP を試します。

**確認方法:** 500ms の既定は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:208](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:208)、`false` と `"regular"` は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:54](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:54)、設定値の受け渡しは [packages/webrtc/tests/transport/ice.test.ts:597](review-diff:packages/webrtc/tests/transport/ice.test.ts:597) で確かめます。

**差分の読み順:** [packages/webrtc/src/api/peerConfig.ts:309](review-diff:packages/webrtc/src/api/peerConfig.ts:310) → [packages/webrtc/src/secureTransportManager.ts:259](review-diff:packages/webrtc/src/secureTransportManager.ts:348) → [packages/ice/src/internal/turnTcpFallback.ts:14](review-diff:packages/ice/src/internal/turnTcpFallback.ts:14) → [packages/ice/src/candidateGatherer.ts:1241](review-diff:packages/ice/src/candidateGatherer.ts:1241) → [packages/ice/src/candidateGatherer.ts:1247](review-diff:packages/ice/src/candidateGatherer.ts:1247)

## 第2章 先に繋がった方で接続し、後から UDP へ移る

TCP が先に成功しても UDP をやめず、成功したら2つ目の候補として加えます。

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
<svg class="flow" viewBox="0 0 680 230" role="img" aria-label="TCP で接続してから UDP へ移る流れ">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:159" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① UDP Allocate</text><text x="19" y="56">turnTcpFallback.ts:159</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:151" tabindex="0"><rect x="10" y="140" width="170" height="46" rx="6"/><text x="19" y="159">② TCP Allocate</text><text x="19" y="176">turnTcpFallback.ts:151</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1302" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">④ UDP relayを追加</text><text x="264" y="56">…Gatherer.ts:1302</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:118" tabindex="0"><rect x="255" y="140" width="170" height="46" rx="6"/><text x="264" y="159">③ TCP relayで接続</text><text x="264" y="176">turnTcpFallback.ts:118</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1449" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">⑤ UDPへ移る</text><text x="509" y="56">…Gatherer.ts:1449</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:122" tabindex="0"><rect x="500" y="140" width="170" height="46" rx="6"/><text x="509" y="159">⑥ TCPは予備に残る</text><text x="509" y="176">turnTcpFallback.ts:122</text></g>
<path class="removed" d="M60 66V140" marker-end="url(#arrow)"/>
<path class="added" d="M110 66V140" marker-end="url(#arrow)"/>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="same" d="M180 163H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 43H500" marker-end="url(#arrow)"/>
<path class="added" d="M380 140V103H585V66" marker-end="url(#arrow)"/>
<path class="added" d="M425 163H500" marker-end="url(#arrow)"/>
<text x="16" y="108">失敗後</text>
<text x="118" y="108">500ms 後</text>
<text x="185" y="37">UDP 成功</text>
<text x="185" y="157">TCP 成功</text>
<text x="400" y="97">使う経路が替わる</text>
<g transform="translate(10 200)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① [packages/ice/src/internal/turnTcpFallback.ts:159](review-diff:packages/ice/src/internal/turnTcpFallback.ts:159) で UDP を始めます。500ms より早く成功すれば、TCP は始めません。

② [packages/ice/src/internal/turnTcpFallback.ts:151](review-diff:packages/ice/src/internal/turnTcpFallback.ts:151) が TCP を始めます。きっかけは500ms の経過か UDP の失敗の早い方で、1つのサーバーにつき1回だけです。

③ [packages/ice/src/internal/turnTcpFallback.ts:118](review-diff:packages/ice/src/internal/turnTcpFallback.ts:118) は、TCP が先に成功し UDP がまだ動いている場合の分岐です。TCP の候補をすぐ返し、UDP の続きも一緒に渡します。

④ [packages/ice/src/candidateGatherer.ts:1302](review-diff:packages/ice/src/candidateGatherer.ts:1302) が続きの UDP を受け取り、成功したら候補を追加します。後から失敗しても、サーバーは TCP で使えているためエラーを通知しません。

⑤ 追加した UDP の候補は [packages/ice/src/candidateGatherer.ts:1449](review-diff:packages/ice/src/candidateGatherer.ts:1449) により優先度が高いので、使う経路が UDP へ替わります(第3章)。

⑥ [packages/ice/src/internal/turnTcpFallback.ts:122](review-diff:packages/ice/src/internal/turnTcpFallback.ts:122) で返した TCP の割り当ては閉じません。UDP が途中で切れたら TCP へ戻ります。

### 成功の順番が違う場合

TCP を始めた後に UDP が**先に**成功した場合は、UDP だけを使います。TCP は [packages/ice/src/internal/turnTcpFallback.ts:96](review-diff:packages/ice/src/internal/turnTcpFallback.ts:96) で中止し、行き違いで成功した分は [packages/ice/src/internal/turnTcpFallback.ts:112](review-diff:packages/ice/src/internal/turnTcpFallback.ts:112) で解放します。`"regular"` で数値を指定した場合も、先に成功した1つだけを使います([packages/ice/src/candidateGatherer.ts:1408](review-diff:packages/ice/src/candidateGatherer.ts:1408))。両方失敗したときだけ、エラーを1回通知します。

**確認方法:**

- 両端が UDP へ移り、前後のデータがすべて届く: [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:65](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:65)
- 移った後に UDP を遮断すると TCP へ戻る: [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:118](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:118)
- `"regular"` は先着1つのまま: [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:285](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:285)
- 同時に成功しても余りが残らない: [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:346](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:346)
- 成否と時刻を乱数で変えるプロパティテスト: [packages/ice/tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts:142](review-diff:packages/ice/tests/pbt/turnTcpFallback/turnTcpFallbackProperty.test.ts:142)
- `RTCPeerConnection` を通した確認: [packages/webrtc/tests/integrate/turnTcpThenUdp.test.ts:18](review-diff:packages/webrtc/tests/integrate/turnTcpThenUdp.test.ts:18)

**差分の読み順:** [packages/ice/src/internal/turnTcpFallback.ts:64](review-diff:packages/ice/src/internal/turnTcpFallback.ts:64) → [packages/ice/src/internal/turnTcpFallback.ts:151](review-diff:packages/ice/src/internal/turnTcpFallback.ts:151) → [packages/ice/src/internal/turnTcpFallback.ts:110](review-diff:packages/ice/src/internal/turnTcpFallback.ts:110) → [packages/ice/src/internal/turnTcpFallback.ts:118](review-diff:packages/ice/src/internal/turnTcpFallback.ts:118) → [packages/ice/src/candidateGatherer.ts:1404](review-diff:packages/ice/src/candidateGatherer.ts:1404) → [packages/ice/src/candidateGatherer.ts:1302](review-diff:packages/ice/src/candidateGatherer.ts:1302)

## 第3章 中継の優先度を UDP > TCP > TLS にする

第2章で UDP へ移れるのは、中継の候補に優先度の差を付けたからです。以前は、どの方式でサーバーに繋いでも同じ優先度でした。処理の流れは変わらず値だけが変わるため、表で示します。

| サーバーまでの方式 | 以前の local preference | 今の値 | foundation の方式名 |
| --- | ---: | ---: | --- |
| UDP | 65535 | 65535 | `udp` |
| TCP | 65535 | **32767** | `udp/tcp` |
| TLS | 65535 | **16383** | `udp/tls` |

- 値の定義は [packages/ice/src/candidateGatherer.ts:1449](review-diff:packages/ice/src/candidateGatherer.ts:1449)、候補を加える [packages/ice/src/candidateGatherer.ts:1322](review-diff:packages/ice/src/candidateGatherer.ts:1322) の中の [packages/ice/src/candidateGatherer.ts:1351](review-diff:packages/ice/src/candidateGatherer.ts:1351) で使います。設定値ではなく、実際に繋いだ方式で決めます。
- 中継どうしの順位だけが変わります。host など他の種類の候補との上下は同じです。
- `?transport=tcp` や `turns:` を自分で設定した場合にも効きます。`false` でも変わりません。

### RFC との関係

計算式は RFC 8445 5.1.2.1 の推奨式そのままです([packages/ice/src/candidate.ts:263](review-file:packages/ice/src/candidate.ts:263))。

`priority = 2^24 × 種類の優先度 + 2^8 × local preference + (256 − component)`

- **種類の優先度:** 中継は RFC の推奨値 0 のままです。
- **local preference:** 0〜65535 の範囲で実装が選ぶ値です。RFC は、遅延や損失などを考慮してよいとしています(5.1.2.2)。UDP > TCP > TLS の順は libwebrtc と pion も同じですが、32767 と 16383 という数値は werift が決めたものです。
- **foundation:** 方式が違えば分けます。libwebrtc も中継の方式を foundation に含めます。
- **check の PRIORITY:** 中継から送る check にも同じ順位を付けます(RFC 8445 7.1.1)。以前は TCP の中継からでも UDP と同じ値でした。候補を知らされず check だけで中継を知る相手も、UDP を上と判断できます([packages/ice/src/internal/checkMessages.ts:75](review-diff:packages/ice/src/internal/checkMessages.ts:75)、[packages/ice/src/internal/checkMessages.ts:97](review-diff:packages/ice/src/internal/checkMessages.ts:97))。
- **残る差:** RFC は、同じ種類の候補の優先度を互いに違う値にするよう求めています(MUST)。同じサーバーの UDP と TCP は今回から別の値になりました。複数の TURN サーバーを同じ方式で使うと、今回の変更前と同じく同じ値になります。

### 他の実装との互換性

TCP で先に繋がり、後から UDP が使えるようになる場面を、実物を相手に動かしました(2026-12-30)。どの組み合わせでも接続でき、移行の前後でデータの欠落はありませんでした。

| 相手 | werift が controlling | werift が controlled | 移行後に UDP が切れたとき |
| --- | --- | --- | --- |
| Chrome 159 | UDP へ移る | UDP へ移る | 両端が TCP へ戻る |
| Firefox 159 | UDP へ移る | UDP へ移る | **相手が TCP へ戻らない** |
| pion/ice v4.4.11(v4.2.3 以降) | UDP へ移る | TCP のまま(正常に通信) | 両端が TCP へ戻る(第5章の NOMINATION による。controlling で確認) |
| pion/ice v4.0.0、v2.3.38(v4.2.2 以前) | UDP へ移る | TCP のまま(正常に通信) | **相手が TCP へ戻らない**(v4.0.0 などで確認。v2.3.38 は未測定) |
| werift 0.29.4(公開版) | UDP へ移る | UDP へ移る | 両端が TCP へ戻る |

- **優先度の差は pion に必要です。** controlled の pion は、今より優先度が高い経路にだけ移ります。以前の同じ値のままなら UDP へ移りません。
- **pion が controlling なら TCP のままです。** pion は既定では、一度決めた経路を替えません。
- **Firefox と古い pion は TCP へ戻りません。** 優先度の低い経路への指名に従わない相手だからです。UDP と TCP の URL を併記した場合も同じで、fallback に固有の問題ではありません。

**確認方法:** 3方式の順位と foundation は [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:548](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:548) で確かめます。

**差分の読み順:** [packages/ice/src/candidateGatherer.ts:1449](review-diff:packages/ice/src/candidateGatherer.ts:1449) → [packages/ice/src/candidateGatherer.ts:1351](review-diff:packages/ice/src/candidateGatherer.ts:1351)

## 第4章 届かない候補があっても後の UDP 中継へ移る

相手が経路を決める側でも、werift は上位の中継ペアへ自分から check を送ります。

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
<svg class="flow" viewBox="0 0 680 220" role="img" aria-label="後から来た中継への check">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4644" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① 上位の中継ペア</text><text x="19" y="56">ice.ts:4644</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4632" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">② 順番に並べる</text><text x="264" y="56">ice.ts:4632</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4655" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">③ 20msごとにcheck</text><text x="509" y="56">ice.ts:4655</text></g>
<g class="box"><rect x="255" y="120" width="170" height="46" rx="6"/><text x="264" y="139">予備の確認</text><text x="264" y="156">1ペアずつ</text></g>
<g class="box"><rect x="500" y="120" width="170" height="46" rx="6"/><text x="509" y="139">④ permissionができる</text><text x="509" y="156">相手のcheckが通る</text></g>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 43H500" marker-end="url(#arrow)"/>
<path class="added" d="M585 66V120" marker-end="url(#arrow)"/>
<path class="removed" d="M95 66V143H255" marker-end="url(#arrow)"/>
<path class="removed" d="M425 143H500" marker-end="url(#arrow)"/>
<text x="105" y="137">以前はこれだけ</text>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

TURN サーバーは、werift が一度でも送信した IP からの通信だけを通します(permission)。以前は新しい中継から1ペアずつしか確認せず、届かない候補が先に並ぶと、届くアドレスの順番が来ませんでした。

① [packages/ice/src/ice.ts:4644](review-diff:packages/ice/src/ice.ts:4644) が対象を選びます。中継のペアで、まだ一度も check しておらず、選択中の経路より優先度が高いものです。下位の中継には送りません。

② [packages/ice/src/ice.ts:4632](review-diff:packages/ice/src/ice.ts:4632) は、相手が経路を決める側で、選択が済んでいるときだけ動きます。ペアの追加(3940行)、役割の変化(2961行)、選択時の打ち切り(3171行)の後に呼ばれます。

③ [packages/ice/src/ice.ts:4655](review-diff:packages/ice/src/ice.ts:4655) が20ms 間隔で1ペアずつ送ります。restart と close は、未送信の分を取り消します。

④ check を送ると相手の IP の permission ができ、相手の check が新しい中継を通れます。UDP の候補を知らされていない相手は、この check で中継を知ります。permission だけを作る案は、このために採りませんでした。

| 相手の届かない候補 | 修正前(werift が controlled) | 修正後 |
| ---: | --- | --- |
| 0件 | すぐ移る | すぐ移る |
| 1件 | 6.6秒 | 1.5秒以内 |
| 2件 | 13.2秒 | 1.5秒以内 |
| 3〜4件 | 45秒でも移らない | 1.5秒以内 |

修正前はレビューでの測定、修正後は仮想ネットワークのテストの上限です。

werift が経路を決める側の不具合も、乱数テストで1つ見つかりました。届かない候補が UDP の中継の直前に届くと、届くペアの確認が約7.5秒止まっていました。[packages/ice/src/failover.ts:713](review-diff:packages/ice/src/failover.ts:713) で、そのペアを失敗扱いにせず待機へ戻します。

**確認方法:** 仮想と実物の TURN サーバーを使う [packages/ice/tests/ice/turn-late-relay.test.ts:66](review-diff:packages/ice/tests/ice/turn-late-relay.test.ts:66) と、役割、候補、時期を乱数で変える [packages/ice/tests/pbt/lateRelay/lateRelayProperty.test.ts:86](review-diff:packages/ice/tests/pbt/lateRelay/lateRelayProperty.test.ts:86) です。

**差分の読み順:** [packages/ice/src/ice.ts:4632](review-diff:packages/ice/src/ice.ts:4632) → [packages/ice/src/ice.ts:4644](review-diff:packages/ice/src/ice.ts:4644) → [packages/ice/src/ice.ts:4655](review-diff:packages/ice/src/ice.ts:4655) → [packages/ice/src/failover.ts:713](review-diff:packages/ice/src/failover.ts:713)

## 第5章 切れた経路から離れるときは NOMINATION も付ける

予備へ移る指名に増加する値を付け、pion も付いて来るようにします。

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
<svg class="flow" viewBox="0 0 680 220" role="img" aria-label="経路が切れたときの指名">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:4415" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① 経路の途絶</text><text x="19" y="56">ice.ts:4415</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:3658" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">② 値を使い始める</text><text x="264" y="56">ice.ts:3658</text></g>
<g class="box new" data-review-link="review-file:packages/ice/src/nomination/selectionReplacement.ts:363" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">③ 予備を指名</text><text x="509" y="56">…Replacement.ts:363</text></g>
<g class="box"><rect x="255" y="120" width="170" height="46" rx="6"/><text x="264" y="139">USE-CANDIDATEのみ</text><text x="264" y="156">pionは移らない</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/nomination/selectionReplacement.ts:410" tabindex="0"><rect x="500" y="120" width="170" height="46" rx="6"/><text x="509" y="139">④ 相手も予備へ移る</text><text x="509" y="156">無応答なら戻す</text></g>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 43H500" marker-end="url(#arrow)"/>
<path class="added" d="M585 66V120" marker-end="url(#arrow)"/>
<path class="removed" d="M95 66V143H255" marker-end="url(#arrow)"/>
<text x="105" y="137">以前の指名</text>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

以前の werift は USE-CANDIDATE だけを送りました。pion は今より優先度の低い経路へは移らないため、werift だけが TCP へ移り、pion は切れた UDP へ送り続けていました。

① 応答の途絶([packages/ice/src/ice.ts:4415](review-diff:packages/ice/src/ice.ts:4415))と受信の途絶([packages/ice/src/ice.ts:480](review-diff:packages/ice/src/ice.ts:480))の両方が入口です。RTT だけを理由とする切り替えは対象外です。

② [packages/ice/src/ice.ts:3658](review-diff:packages/ice/src/ice.ts:3658) が、離れる経路に値1を与えます。新しい経路は2以上になるので、切り替え中に旧経路の確認が届いても相手は引き戻されません。以後は [packages/ice/src/ice.ts:3634](review-diff:packages/ice/src/ice.ts:3634) が真になります。この状態は ICE restart 後も残ります。

③ [packages/ice/src/nomination/selectionReplacement.ts:363](review-file:packages/ice/src/nomination/selectionReplacement.ts:363) が指名します。交渉していない相手には [packages/ice/src/ice.ts:4737](review-diff:packages/ice/src/ice.ts:4737) が USE-CANDIDATE も一緒に付けます。

④ 指名に応答がなければ、残る経路に次の値を与えます([packages/ice/src/nomination/selectionReplacement.ts:410](review-diff:packages/ice/src/nomination/selectionReplacement.ts:410))。相手だけが移った場合も戻せます。

- 切り替えが起きるまでの指名、`"regular"`、交渉済みの renomination は変わりません。
- 最初の切り替えの後は、選択のたびに指名の確認が1往復増えます。ICE restart 後の最初の選択も同じです。
- 交渉なしで送る点は、renomination の仕様草案から外れます。知らない相手はこの属性を無視します。

**確認方法:** UDP を20秒遮断した測定(各1回)では、pion v4.2.3、v4.2.4、v4.4.11 が約4秒で両方向とも復旧しました。自動テストは [packages/ice/tests/ice/failover-renomination.test.ts:72](review-diff:packages/ice/tests/ice/failover-renomination.test.ts:72) です。

**差分の読み順:** [packages/ice/src/ice.ts:3634](review-diff:packages/ice/src/ice.ts:3634) → [packages/ice/src/ice.ts:3658](review-diff:packages/ice/src/ice.ts:3658) → [packages/ice/src/ice.ts:4737](review-diff:packages/ice/src/ice.ts:4737) → [packages/ice/src/nomination/selectionReplacement.ts:363](review-file:packages/ice/src/nomination/selectionReplacement.ts:363) → [packages/ice/src/nomination/selectionReplacement.ts:410](review-diff:packages/ice/src/nomination/selectionReplacement.ts:410)

## 第6章 gathering は最初の候補で返る

TCP で繋がった時点で `gatherCandidates()` が返ります。`setLocalDescription()` が待つ時間も同じだけ短くなります。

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
<svg class="flow" viewBox="0 0 680 220" role="img" aria-label="gathering が返る時期">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-file:packages/ice/src/ice.ts:1308" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① relayを待つ</text><text x="19" y="56">ice.ts:1308</text></g>
<g class="box new" data-review-link="review-file:packages/ice/src/ice.ts:1313" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">② 呼び出し元へ戻る</text><text x="264" y="56">ice.ts:1313</text></g>
<g class="box new" data-review-link="review-file:packages/ice/src/ice.ts:1319" tabindex="0"><rect x="255" y="130" width="170" height="46" rx="6"/><text x="264" y="149">③ UDPは裏で続ける</text><text x="264" y="166">ice.ts:1319</text></g>
<g class="box" data-review-link="review-file:packages/ice/src/ice.ts:1324" tabindex="0"><rect x="500" y="130" width="170" height="46" rx="6"/><text x="509" y="149">④ 候補の終わり</text><text x="509" y="166">ice.ts:1324</text></g>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="added" d="M60 66V153H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 153H500" marker-end="url(#arrow)"/>
<path class="removed" d="M140 66V103H585V130" marker-end="url(#arrow)"/>
<text x="185" y="37">TCP 成功</text>
<text x="70" y="147">UDP は続行中</text>
<text x="430" y="147">UDP決着</text>
<text x="200" y="97">以前: 約6.4秒待ってから両方が終わる</text>
<g transform="translate(10 190)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

待つ側の [packages/ice/src/ice.ts:1303](review-file:packages/ice/src/ice.ts:1308) 以降のコードは変えていません。待つ対象から、続行中の UDP を [packages/ice/src/candidateGatherer.ts:1302](review-diff:packages/ice/src/candidateGatherer.ts:1302) で外しました。

① [packages/ice/src/ice.ts:1303](review-file:packages/ice/src/ice.ts:1308) が待つのは、サーバーごとに最初の成功か、両方の失敗までです。

② [packages/ice/src/ice.ts:1308](review-file:packages/ice/src/ice.ts:1313) で、まだ動いている仕事があるかを調べてから戻ります。

③ 続いている UDP は [packages/ice/src/ice.ts:1314](review-file:packages/ice/src/ice.ts:1319) が裏で待ちます。候補が増えれば `icecandidate` で届きます。

④ UDP の結果が出てから [packages/ice/src/ice.ts:1319](review-file:packages/ice/src/ice.ts:1324) で「候補の終わり」を1回だけ知らせます。

UDP が遮断された網では、接続は約0.5秒でも、`iceGatheringState` が `complete` になるのは約6.4秒後です。

**確認方法:** 終わりの通知が1回で、UDP の失敗後に来ることを [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:212](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:212) で確かめます。

**差分の読み順:** [packages/ice/src/candidateGatherer.ts:1298](review-diff:packages/ice/src/candidateGatherer.ts:1298) → [packages/ice/src/candidateGatherer.ts:1302](review-diff:packages/ice/src/candidateGatherer.ts:1302) → [packages/ice/src/ice.ts:1303](review-file:packages/ice/src/ice.ts:1308) → [packages/ice/src/ice.ts:1314](review-file:packages/ice/src/ice.ts:1319)

## 第7章 restart と close で両方をすぐ止める

競争中に ICE restart か close があれば、UDP と TCP の両方と、待ち時間のタイマーを直ちに止めます。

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
<svg class="flow" viewBox="0 0 680 210" role="img" aria-label="ICE restart と close での中止">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:764" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① restart()</text><text x="19" y="56">ice.ts:764</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2521" tabindex="0"><rect x="10" y="120" width="170" height="46" rx="6"/><text x="19" y="139">② close()</text><text x="19" y="156">ice.ts:2521</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:315" tabindex="0"><rect x="255" y="120" width="170" height="46" rx="6"/><text x="264" y="139">③ generationEnd</text><text x="264" y="156">ice.ts:315</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/internal/turnTcpFallback.ts:107" tabindex="0"><rect x="500" y="120" width="170" height="46" rx="6"/><text x="509" y="139">④ 両方を中止</text><text x="509" y="156">turnTcpFallback.ts:107</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1253" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">⑤ 旧世代が続く</text><text x="509" y="56">…Gatherer.ts:1253</text></g>
<path class="removed" d="M180 43H500" marker-end="url(#arrow)"/>
<path class="added" d="M95 66V93H340V120" marker-end="url(#arrow)"/>
<path class="same" d="M180 143H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 143H500" marker-end="url(#arrow)"/>
<text x="190" y="37">以前: 約6.4秒 再送が続く</text>
<text x="150" y="88">世代の終わり</text>
<g transform="translate(10 180)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① [packages/ice/src/ice.ts:753](review-diff:packages/ice/src/ice.ts:764) が今の世代の合図を出し、次の世代用に新しい合図を作ります。

② [packages/ice/src/ice.ts:2516](review-diff:packages/ice/src/ice.ts:2521) も同じ合図を出します。close は以前から試行を止めていました。

③ 合図の本体は [packages/ice/src/ice.ts:314](review-diff:packages/ice/src/ice.ts:315) の `generationEnd` です。[packages/ice/src/candidateGatherer.ts:1409](review-diff:packages/ice/src/candidateGatherer.ts:1409) で競争に渡します。

④ [packages/ice/src/internal/turnTcpFallback.ts:107](review-diff:packages/ice/src/internal/turnTcpFallback.ts:107) が競争を終わらせます。TCP で接続した後に続いている UDP も止まります。

⑤ 以前は [packages/ice/src/candidateGatherer.ts:1253](review-diff:packages/ice/src/candidateGatherer.ts:1253) の経路で、置き換えられた世代の UDP 再送が続きました。`false` では今も続きますが、結果を捨てるだけの TCP は始めなくなりました([packages/ice/src/candidateGatherer.ts:1261](review-diff:packages/ice/src/candidateGatherer.ts:1261))。

**close 後の再利用も止まります。** `94a696bb8` では、`werift-ice` の `Connection` を `close()` した後に `restart()` と `gatherCandidates()` を呼ぶと、中継が1つ残りました。`restart()` が close 済みでも新しい合図を作っていたためです。その後の修正で、close 済みなら作り直さないようにしました(「検証結果」の「承認後の修正」)。

**確認方法:** close で何も残らないことは [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:513](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:513) と [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:320](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:320)、restart で旧世代が止まることは [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:560](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:560) と [packages/ice/tests/ice/turn-tcp-then-udp.test.ts:367](review-diff:packages/ice/tests/ice/turn-tcp-then-udp.test.ts:367)、`false` の経路は [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:168](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:168) で確かめます。

**差分の読み順:** [packages/ice/src/ice.ts:314](review-diff:packages/ice/src/ice.ts:315) → [packages/ice/src/ice.ts:753](review-diff:packages/ice/src/ice.ts:764) → [packages/ice/src/ice.ts:2516](review-diff:packages/ice/src/ice.ts:2521) → [packages/ice/src/candidateGatherer.ts:1409](review-diff:packages/ice/src/candidateGatherer.ts:1409) → [packages/ice/src/internal/turnTcpFallback.ts:107](review-diff:packages/ice/src/internal/turnTcpFallback.ts:107)

## 第8章 同じサーバーを TCP でも設定していれば重ねない

`turn:host` と `turn:host?transport=tcp` を併記した場合、早期開始が有効なら、UDP の項目は自分では TCP を試しません。`false`、または `"regular"` で指定なしなら、以前と同じく UDP の失敗後に TCP を試します。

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
<svg class="flow" viewBox="0 0 680 210" role="img" aria-label="同じサーバーを TCP でも設定した場合">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1385" tabindex="0"><rect x="10" y="20" width="170" height="46" rx="6"/><text x="19" y="39">① UDP の項目</text><text x="19" y="56">…Gatherer.ts:1385</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1394" tabindex="0"><rect x="255" y="20" width="170" height="46" rx="6"/><text x="264" y="39">② 同じTCP項目を探す</text><text x="264" y="56">…Gatherer.ts:1394</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1407" tabindex="0"><rect x="500" y="20" width="170" height="46" rx="6"/><text x="509" y="39">③ UDPだけを試す</text><text x="509" y="56">…Gatherer.ts:1407</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1253" tabindex="0"><rect x="10" y="120" width="170" height="46" rx="6"/><text x="19" y="139">④ TCP の項目</text><text x="19" y="156">…Gatherer.ts:1253</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/candidateGatherer.ts:1220" tabindex="0"><rect x="500" y="120" width="170" height="46" rx="6"/><text x="509" y="139">⑤ TCPは1本だけ</text><text x="509" y="156">…Gatherer.ts:1220</text></g>
<path class="added" d="M180 43H255" marker-end="url(#arrow)"/>
<path class="added" d="M425 43H500" marker-end="url(#arrow)"/>
<path class="same" d="M180 143H500" marker-end="url(#arrow)"/>
<path class="removed" d="M140 66V95H585V120" marker-end="url(#arrow)"/>
<text x="432" y="37">見つかる</text>
<text x="190" y="89">以前: 2本目の TCP 接続</text>
<g transform="translate(10 180)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① UDP の項目は [packages/ice/src/candidateGatherer.ts:1385](review-diff:packages/ice/src/candidateGatherer.ts:1385) に入ります。

② [packages/ice/src/candidateGatherer.ts:1394](review-diff:packages/ice/src/candidateGatherer.ts:1394) で、アドレス、ポート、username、password がすべて同じ TCP の項目を探します。

③ 見つかれば [packages/ice/src/candidateGatherer.ts:1407](review-diff:packages/ice/src/candidateGatherer.ts:1407) で TCP を始めない設定にします。

④ TCP の項目は [packages/ice/src/candidateGatherer.ts:1253](review-diff:packages/ice/src/candidateGatherer.ts:1253) の経路で、以前と同じに動きます。

⑤ 接続は [packages/ice/src/candidateGatherer.ts:1220](review-diff:packages/ice/src/candidateGatherer.ts:1220) から作られ、TCP は1本で済みます。以前は UDP の失敗後に2本目ができました。早期開始が無効な場合(`false`、または `"regular"` で指定なし)は、今もそうなります。

併記した場合、gathering は UDP の失敗まで待ちます。UDP が遮断された網では、UDP の URL に 701 のエラーが新たに通知されます。

**確認方法:** [packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:146](review-diff:packages/ice/tests/ice/turn-tcp-fallback-delay.test.ts:146) で確かめます。

**差分の読み順:** [packages/ice/src/candidateGatherer.ts:1385](review-diff:packages/ice/src/candidateGatherer.ts:1385) → [packages/ice/src/candidateGatherer.ts:1394](review-diff:packages/ice/src/candidateGatherer.ts:1394) → [packages/ice/src/candidateGatherer.ts:1407](review-diff:packages/ice/src/candidateGatherer.ts:1407)

## 具体例の通し追跡

設定は `turn:turn.example.com` だけ、`iceTurnTcpFallbackDelayMs` は指定なしです。

**例1: UDP が遮断され、TCP は通る網**

| 時刻の目安 | 起きること | 図の場所 |
| --- | --- | --- |
| 0ms | 待ち時間が500ms に決まり、UDP を送る | 第1章 ②③、第2章 ① |
| 500ms | 応答がないので TCP も始める | 第2章 ② |
| 505ms | TCP の候補ができ、gathering が返る | 第2章 ③、第6章 ② |
| 530ms | TCP で接続が完了する | 第2章 ③ |
| 約6.35秒 | UDP が失敗する。エラーは出さず、候補の終わりを知らせる | 第6章 ④ |

**例2: UDP が遅いだけの網(往復300ms)**

1. UDP の割り当ては最低2往復、約600ms かかるため、500ms の時点で TCP も始まります。
2. 585ms で TCP により接続します。以前は1227ms かかりました。
3. その後 UDP も成功し、2つ目の候補になります。
4. 優先度の高い UDP へ経路が移り、TCP は予備に残ります。相手が経路を決める側なら、第4章の check で相手の check が通るようになります。

## 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| 既定で有効にする | 遮断網の利用者が、設定を知らなくても早く繋がる | 自分で指定した人だけ有効にする |
| 待ち時間を500ms にする | 往復がおよそ240ms までの網では、余分な TCP を作らない | 250ms(往復200ms で TCP が先になった) |
| 後から UDP へ移す | TCP は1つの損失で後続も待たされ、映像と音声に向かない | 先に成功した1つに固定する(旧版) |
| `"regular"` には自動で適用しない | 経路を変えない設定なので、TCP に固定される | 全員に500ms を適用する |
| `false` を用意する | 既定を有効にすると、以前の動作に戻す方法がなくなる | 数値だけにする |

自動で TCP に切り替えること自体は werift 独自の動作で、RFC も libwebrtc も求めていません。比較の詳細はチケットの6章にあります: [docs/tickets/TICKET-ticket-b2466b88-27d1-4443-a8d5-2f7180b26214.md](review-file:docs/tickets/TICKET-ticket-b2466b88-27d1-4443-a8d5-2f7180b26214.md)

## レビュアーが確認すべき点とリスク

- **既定の動作が変わります。** 設定していない利用者にも効きます。`?transport=udp` を明示した URL も対象です。
- **サーバーの割り当てが2つになることがあります。** 往復がおよそ250ms 以上の網では、UDP へ移った後も TCP の分が、接続の終了か ICE restart まで残ります。
- **UDP へ移らないことがあります。** 経路を決める側の相手が選択を変えない場合や、どちらかが ICE-lite の場合は、TCP のまま動きます。
- **予備の TCP が役に立たない相手があります。** Firefox と pion/ice v4.2.2 以前は、UDP が切れても TCP へ戻りません。相手からの通信が止まっても、werift は `connected` のままのことがあります。werift 側の状態だけで ICE restart を判断すると復旧が遅れます。
- **切り替え後の指名は、TURN を使わない接続でも変わります。** 切れた経路から離れた後は、交渉していない相手にも NOMINATION を送ります。
- **移る時点は両端で少しずれます。** 相手の選択に従う側は、UDP でデータを受けてから移ります。その間も両方の経路で受信します。
- **`"regular"` でも経路が替わる場合があります。** 交渉済みの `iceRenomination` を併用したときです。早期開始の判定は `nomination` だけを見るので、指定なしなら以前と同じく UDP の失敗を待ちます。
- **check が増えます。** 後から上位の中継が来ると、相手が経路を決める側の werift は、そのペアへ20ms 間隔で check を送ります。
- **`"regular"` の利用者は待ちが残ります。** 指定なしなら、UDP 遮断網で約6.4秒かかります。
- **中止した UDP の割り当てがサーバーに残り得ます。** 応答を処理する前に中止した場合だけで、期限(要求値600秒)まで残ります。
- **併記時に TCP の割り当てが2つになる場合があります。** `false` か、`"regular"` で指定なしのときです。UDP の項目も失敗後に TCP を試すためです(第8章)。
- **重複の判定は文字列の一致です。** ホスト名と IP アドレスで書き分けた同じサーバーは見つけられません。

## 検証結果

最終レビュー(2026-12-31、`94a696bb8`)は承認でした。次はレビュー担当が記録した結果です。この文書の作成では、テストを再実行していません。

| 確認 | 結果 |
| --- | --- |
| `npm run type` | 成功 |
| `npm run test:small` | **1件失敗**、他は成功(ice は4914件成功、1件失敗、19件スキップ) |
| 追加・関連テスト(ice 4ファイル、webrtc 2ファイル、`--retry=0`) | 成功 |
| webrtc の build と公開型の検査(`test:types`) | 成功 |
| `npm run doc:check`、`npm run sans-io:scriptc` | 成功 |
| Chrome E2E(33ファイル94件) | 成功 |
| `pbt:deep`(`lateRelay`、`turnTcpFallback`、failover 系2種、選択系3種) | 失敗0 |

**`test:small` の失敗1件:** `turn-credential-e2e.test.ts` の、認証情報を取り消した後の ChannelBind と CreatePermission を確かめるテスト(TLS)です。この変更が原因ではないと判定されています。

- HEAD の単独実行では8回中1回失敗しました。ファイル全体を繰り返すと、比較元481回、HEAD 477回のどちらも失敗0でした。
- このテストの間、今回加えた中継への check は1件も送られていません。TURN クライアントのコードも変えていません。
- 比較元でも、`send()` と同時に ICE の check を1つ送ると同じ内容で失敗しました。既存のテストの不備で、CI でまれに失敗する可能性があります。

チケットの CI 記録で最後に成功したのは `9cd6de473`(2026-12-30)です。その後の NOMINATION と第4章の修正を含むコードでは、CI を実行した成功記録がありません。

**未確認**

- `npm run ci` の一括実行、DTLS / SPED 用の E2E、Firefox E2E は実行していません。Firefox E2E は PR の CI で実行されるので、結果を確認してください。
- coturn、pion、Firefox を相手にした接続は、最終レビューでは実行していません。
- 交渉なしの NOMINATION と中継への追加 check は、pion と Firefox を相手にした自動テストがありません。第3章の相互接続の表と第5章の測定は、使い捨てのスクリプトによる確認です。第4章の修正の後の再確認はしていません。
- examples の smoke と WPT の実行記録はありません。

### 承認後の修正(2026-12-31、未コミット)

- **close 後の再利用:** `close()` の後に `restart()` と `gatherCandidates()` を呼んでも、中継が残らないようにしました(`packages/ice/src/ice.ts` の `restart()`)。
- **乱数テストの追加:** `packages/ice/tests/pbt/relayLifetime/` が、gathering、restart、close の順番と、UDP / TCP の成否と時刻を変えて漏れを調べます。上の修正を外すと300件中25件が失敗します。
- **説明の補足:** 併記時に TCP を省くのは早期開始が有効なときだけであること、`"regular"` と renomination の併用時の動作を、JSDoc、README、changelog に書きました。
- **不安定なテスト:** `turn-credential-e2e.test.ts` は、進行中の要求が終わるのを待ってから件数を比べます。

この状態で `test:small`(ice は5216件成功、19件スキップ)、`npm run type`、ice の `pbt:deep`、webrtc の build、`test:types` が成功しました。ブラウザの E2E と CI は、この修正の後は実行していません。

概要の測定値は、既定を変える前に `500` を指定して測ったものです。例2の値は各1回の測定です。

利用者向けの説明は [packages/webrtc/README.md:341](review-diff:packages/webrtc/README.md:341)、[packages/ice/README.md:31](review-diff:packages/ice/README.md:31)、[changelog.md:11](review-diff:changelog.md:11) にあります。

