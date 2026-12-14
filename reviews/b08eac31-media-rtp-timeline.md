---
ide:
  viewer: review-document
  version: 1
  title: "src/media の変更解説: ソース切り替え時の RTP timestamp"
  dock: right
  baseCommit: ea40ffd2281d31e60827b609c3927b703a800a8f
---
# `packages/webrtc/src/media` の変更解説（RTP timestamp をソース切り替えの前後で実時間に沿わせる仕組み）

## 1. 結論

`src/media` の変更は 3 ファイルだけです。目的は 1 つで、**ソースを切り替えても（シーク、pause → play、ループ、`replaceSource`）、相手に届く RTP timestamp を書き手（再生エンジン）が測った実時間どおりに進めること**です。

| ファイル | 変更 | 役割 |
| --- | --- | --- |
| [packages/webrtc/src/media/track.ts:75](review-file:packages/webrtc/src/media/track.ts:75) | `notifySourceChanged(header, { timestampStep })` を追加 | 書き手が「境界でどれだけ時間が進んだか」を sender に伝える公開 API。範囲外は `RangeError` |
| [packages/webrtc/src/media/sender/writtenTimeline.ts:1](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:1) | 新規 `WrittenRtpTimeline` | 「最後に**書き込んだ**パケットは出力でいくつの timestamp か」を覚える小さな状態機械 |
| [packages/webrtc/src/media/rtpSender.ts:869](review-file:packages/webrtc/src/media/rtpSender.ts:869) | `switchSourceFromWritten`、`sendRtp` / `sendRtpInternal` のフック | 上の 2 つをつなぎ、既存の `RtpContinuity`（seq / timestamp の書き換え器）へ正しい基準を渡す |

解決した問題は 3 段階です（3〜5 章で 1 つずつ図にします）。

1. **step が 1 固定**: 従来の `notifySourceChanged(header)` は境界で timestamp を 1 tick しか進めず、シークや pause の間の実時間が RTP 上で消えていた。
2. **基準が「最後に送った」パケット**: step を渡せても、`RtpContinuity` は「最後に**送った**」パケットから数える。境界で送信キュー（pacing）に残っていたパケットは捨てられるので、その分だけ RTP が実時間より遅れる（音声 2 パケットなら 40 ms）。音声と映像でキューの深さが違うので、ずれ方もトラックごとに違う。
3. **切り替え直後の 1 件目が送信前に落ちる**: 新ソースの最初の書き込みが送られずに落ちると（送信しない方向、pacing 待ち中の estimator 差し替えなど）、最初に**送った** 2 件目が切り替え位置に置かれ、1 件分手前の timestamp になる。PBT 化の途中で見つけ、`rewriteFor` で直した。

公開 API `RTCRtpSender.replaceRTP(header, discontinuity, timestampStep)` と、options なしの `notifySourceChanged(header)` の意味（最後に送ったパケット + step、既定 1）は変えていません。

## 2. 前提: sender は「書き込まれた RTP」をどう出力に書き換えるか

`MediaStreamTrack.writeRtp` で書き込んだパケットは、そのトラックを持つ各 `RTCRtpSender` に配られ、送信キューを経て DTLS に書かれます。出力の seq / timestamp は既存の `RtpContinuity`（`packages/rtp`）が `出力 = 入力 + offset` で決め、offset はソース境界の後に**実際に送る最初のパケット**で「前の出力 + 1 / + step」になるよう計算し直されます。

下の図の緑の箱が今回追加したフックです。

<div>
<svg viewBox="0 0 860 300" width="100%" role="img" aria-label="writeRtp から DTLS までの送信パイプラインと、WrittenRtpTimeline のフック位置">
<style>
.mp-box{fill:var(--review-surface);stroke:var(--review-border)}
.mp-new{fill:var(--review-surface);stroke:var(--review-success);stroke-width:2}
.mp-drop{fill:none;stroke:var(--review-danger);stroke-dasharray:4 3}
.mp-t{fill:var(--review-fg);font-family:var(--review-font);font-size:12px}
.mp-s{fill:var(--review-muted);font-family:var(--review-font);font-size:11px}
.mp-g{fill:var(--review-success);font-family:var(--review-font);font-size:11px}
.mp-r{fill:var(--review-danger);font-family:var(--review-font);font-size:11px}
.mp-a{stroke:var(--review-muted);fill:none;marker-end:url(#mpArrow)}
</style>
<defs><marker id="mpArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="var(--review-muted)"/></marker></defs>
<rect class="mp-box" x="10" y="20" width="140" height="56" rx="6"/>
<text class="mp-t" x="80" y="42" text-anchor="middle">再生エンジン</text>
<text class="mp-s" x="80" y="60" text-anchor="middle">track.writeRtp(pkt)</text>
<rect class="mp-box" x="190" y="20" width="150" height="56" rx="6"/>
<text class="mp-t" x="265" y="42" text-anchor="middle">sender.sendRtp</text>
<text class="mp-s" x="265" y="60" text-anchor="middle">stopped なら何もしない</text>
<rect class="mp-new" x="190" y="100" width="150" height="50" rx="6"/>
<text class="mp-g" x="265" y="120" text-anchor="middle">written(入力 ts)</text>
<text class="mp-s" x="265" y="138" text-anchor="middle">送られなくても記録</text>
<rect class="mp-box" x="380" y="20" width="140" height="56" rx="6"/>
<text class="mp-t" x="450" y="42" text-anchor="middle">送信キュー</text>
<text class="mp-s" x="450" y="60" text-anchor="middle">pacing / probe 待ち</text>
<rect class="mp-box" x="560" y="20" width="150" height="56" rx="6"/>
<text class="mp-t" x="635" y="42" text-anchor="middle">sendRtpInternal</text>
<text class="mp-s" x="635" y="60" text-anchor="middle">continuity.assign</text>
<rect class="mp-new" x="560" y="100" width="150" height="70" rx="6"/>
<text class="mp-g" x="635" y="120" text-anchor="middle">① rewriteFor(入力 ts)</text>
<text class="mp-s" x="635" y="137" text-anchor="middle">→ 境界の書き換えを補正</text>
<text class="mp-g" x="635" y="158" text-anchor="middle">② sent(入力, 出力)</text>
<rect class="mp-box" x="750" y="20" width="100" height="56" rx="6"/>
<text class="mp-t" x="800" y="52" text-anchor="middle">DTLS / 相手</text>
<path class="mp-a" d="M150,48H188"/><path class="mp-a" d="M340,48H378"/><path class="mp-a" d="M520,48H558"/><path class="mp-a" d="M710,48H748"/>
<path class="mp-a" d="M265,76V98"/><path class="mp-a" d="M635,76V98"/>
<rect class="mp-drop" x="370" y="190" width="170" height="92" rx="6"/>
<text class="mp-r" x="455" y="210" text-anchor="middle">ここで落ちうる（送られない）</text>
<text class="mp-s" x="455" y="230" text-anchor="middle">・送信しない方向（sendSuppressed）</text>
<text class="mp-s" x="455" y="248" text-anchor="middle">・境界でキュー待ちを破棄</text>
<text class="mp-s" x="455" y="266" text-anchor="middle">・estimator 差し替え中の待ち</text>
<path class="mp-a" d="M450,76V188" stroke-dasharray="3 3"/>
<rect class="mp-box" x="10" y="200" width="320" height="82" rx="6"/>
<text class="mp-t" x="20" y="222">notifySourceChanged(header, {timestampStep})</text>
<text class="mp-s" x="20" y="242">→ onSourceChanged(header, options) で全 sender へ</text>
<text class="mp-s" x="20" y="260">→ step あり: switchSourceFromWritten（新）</text>
<text class="mp-s" x="20" y="276">→ step なし: replaceRTP（従来どおり）</text>
</svg>
</div>

- `written` は送信キューに入る**前**（`sendSuppressed` で捨てる判定よりも前）に呼ばれます。「送られたか」ではなく「書き手が書いたか」を数えるためです: [packages/webrtc/src/media/rtpSender.ts:918](review-file:packages/webrtc/src/media/rtpSender.ts:918)。`stopped` の判定は `written` より前に移しました（止まった sender は何も記録しない）。
- `rewriteFor` と `sent` は、seq / timestamp を確定する `continuity.assign` の直前と直後です: [packages/webrtc/src/media/rtpSender.ts:1215](review-file:packages/webrtc/src/media/rtpSender.ts:1215)。
- 境界の振り分け（options の有無）: [packages/webrtc/src/media/rtpSender.ts:634](review-file:packages/webrtc/src/media/rtpSender.ts:634)。

## 3. 問題 1: 境界で timestamp が 1 tick しか進まない

シークや pause の間、書き手は何も書きません。再開後の最初のパケットは実時間では数百 ms〜数秒後に出ますが、従来の `notifySourceChanged(header)` は `replaceRTP(header)`（step = 1）を呼ぶだけでした。受信側は RTP timestamp の差を「メディア上の経過時間」として扱うので、「到着時刻 − RTP 時刻」が境界のたびに飛びます。飛ぶ量は音声と映像で違う（最後のパケットの時刻やキューの深さがトラックごとに違う）ため、A/V の相対位置も崩れます。

<div>
<style>
.mp1-wrap{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.mp1-card{flex:1;min-width:300px;border:1px solid var(--review-border);border-radius:6px;padding:8px 12px;background:var(--review-surface)}
.mp1-before{border-left:4px solid var(--review-danger)}
.mp1-after{border-left:4px solid var(--review-success)}
.mp1-card h4{margin:0 0 4px;color:var(--review-fg);font-size:14px}
.mp1-card p{margin:2px 0 6px;color:var(--review-muted);font-size:12px}
.mp1-l{fill:var(--review-fg);font-family:var(--review-font);font-size:11px}
.mp1-m{fill:var(--review-muted);font-family:var(--review-font);font-size:11px}
.mp1-ax{stroke:var(--review-border)}
.mp1-old{fill:var(--review-accent)}
.mp1-new{fill:var(--review-warning)}
.mp1-bad{stroke:var(--review-danger);stroke-width:2}
.mp1-ok{stroke:var(--review-success);stroke-width:2}
</style>
<div class="mp1-wrap">
<div class="mp1-card mp1-before">
<h4>Before: <code>notifySourceChanged(header)</code> のみ</h4>
<p>実時間 300 ms の空白が RTP では 1 tick に潰れる</p>
<svg viewBox="0 0 360 130" width="100%" role="img" aria-label="before: 実時間の空白が RTP では潰れる">
<text class="mp1-m" x="4" y="28">実時間</text><line class="mp1-ax" x1="60" y1="24" x2="350" y2="24"/>
<rect class="mp1-old" x="70" y="16" width="14" height="16"/><rect class="mp1-old" x="90" y="16" width="14" height="16"/>
<rect class="mp1-new" x="260" y="16" width="14" height="16"/><rect class="mp1-new" x="280" y="16" width="14" height="16"/>
<text class="mp1-m" x="150" y="48">シーク / pause（300 ms）</text>
<text class="mp1-m" x="4" y="98">RTP ts</text><line class="mp1-ax" x1="60" y1="94" x2="350" y2="94"/>
<rect class="mp1-old" x="70" y="86" width="14" height="16"/><rect class="mp1-old" x="90" y="86" width="14" height="16"/>
<rect class="mp1-new" x="105" y="86" width="14" height="16"/><rect class="mp1-new" x="125" y="86" width="14" height="16"/>
<line class="mp1-bad" x1="267" y1="34" x2="112" y2="84"/>
<text class="mp1-l" x="150" y="122" fill="var(--review-danger)">+1 tick。到着 − RTP 時刻が 300 ms 飛ぶ</text>
</svg>
</div>
<div class="mp1-card mp1-after">
<h4>After: <code>notifySourceChanged(header, { timestampStep })</code></h4>
<p>書き手が測った経過時間 × clockRate を step として渡す</p>
<svg viewBox="0 0 360 130" width="100%" role="img" aria-label="after: RTP も実時間どおりに空く">
<text class="mp1-m" x="4" y="28">実時間</text><line class="mp1-ax" x1="60" y1="24" x2="350" y2="24"/>
<rect class="mp1-old" x="70" y="16" width="14" height="16"/><rect class="mp1-old" x="90" y="16" width="14" height="16"/>
<rect class="mp1-new" x="260" y="16" width="14" height="16"/><rect class="mp1-new" x="280" y="16" width="14" height="16"/>
<text class="mp1-m" x="150" y="48">シーク / pause（300 ms）</text>
<text class="mp1-m" x="4" y="98">RTP ts</text><line class="mp1-ax" x1="60" y1="94" x2="350" y2="94"/>
<rect class="mp1-old" x="70" y="86" width="14" height="16"/><rect class="mp1-old" x="90" y="86" width="14" height="16"/>
<rect class="mp1-new" x="260" y="86" width="14" height="16"/><rect class="mp1-new" x="280" y="86" width="14" height="16"/>
<line class="mp1-ok" x1="267" y1="34" x2="267" y2="84"/>
<text class="mp1-l" x="150" y="122" fill="var(--review-success)">step = 300 ms × 48000 = 14400</text>
</svg>
</div>
</div>
</div>

- 公開 API と検証: [packages/webrtc/src/media/track.ts:451](review-file:packages/webrtc/src/media/track.ts:451)。`timestampStep` が `[0, 2^32 - 1]` の整数でなければ `RangeError`（`NaN`、小数、負数、`2^32` 以上を `RTCRtpSender` に届く前に止める）。
- options は `TrackBroadcastSource.deliverSourceChanged` から `onSourceChanged` の第 2 引数として全 sender に届きます: [packages/webrtc/src/media/track.ts:148](review-file:packages/webrtc/src/media/track.ts:148)。第 2 引数は省略可能なので、既存の購読者はそのまま動きます。
- step を計算するのは書き手（`nonstandard` の `wallclockTimestampStep`、「前のパケットの予定時刻から次のパケットの予定時刻まで × clockRate」）で、`src/media` は渡された step をそのまま使うだけです。

## 4. 問題 2: 「最後に送った」から数えると、キューで捨てた分だけ遅れる

step を渡せるようにしただけでは足りません。既存の `RtpContinuity` は「最後に**送った**」パケットの出力から数えます。ところが書き手の step は「最後に**書いた**」パケットの予定時刻から測っています。境界では、送信キューに残っている旧ソースのパケットは `invalidateQueuedSource` で捨てられる（古い映像を送らないため）ので、両者の基準が食い違います。

具体例（48 kHz 音声、20 ms = 960 ticks、[tests/media/rtpSender.test.ts:1351](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1351) と同じ数値。#1 の出力を 7000 とする）:

<div>
<style>
.mp2-wrap{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.mp2-card{flex:1;min-width:330px;border:1px solid var(--review-border);border-radius:6px;padding:8px 12px;background:var(--review-surface)}
.mp2-before{border-left:4px solid var(--review-danger)}
.mp2-after{border-left:4px solid var(--review-success)}
.mp2-card h4{margin:0 0 4px;color:var(--review-fg);font-size:14px}
.mp2-card p{margin:2px 0 6px;color:var(--review-muted);font-size:12px}
.mp2-l{fill:var(--review-fg);font-family:var(--review-mono);font-size:10px}
.mp2-m{fill:var(--review-muted);font-family:var(--review-font);font-size:11px}
.mp2-ax{stroke:var(--review-border)}
.mp2-sent{fill:var(--review-accent)}
.mp2-drop{fill:none;stroke:var(--review-danger);stroke-dasharray:3 2}
.mp2-new{fill:var(--review-warning)}
.mp2-ghost{fill:none;stroke:var(--review-success);stroke-dasharray:3 2}
</style>
<div class="mp2-wrap">
<div class="mp2-card mp2-before">
<h4>Before: 基準 = 最後に送った #1</h4>
<p>#2・#3 は境界で捨てられ、その 40 ms が RTP から消える</p>
<svg viewBox="0 0 360 120" width="100%" role="img" aria-label="before: 新ソースが 7960 に置かれ 1920 ticks 遅れる">
<line class="mp2-ax" x1="20" y1="60" x2="350" y2="60"/>
<rect class="mp2-sent" x="30" y="44" width="40" height="18"/><text class="mp2-l" x="50" y="40" text-anchor="middle">#1 7000</text>
<rect class="mp2-drop" x="100" y="44" width="40" height="18"/><text class="mp2-l" x="120" y="40" text-anchor="middle">#2 7960</text>
<rect class="mp2-drop" x="170" y="44" width="40" height="18"/><text class="mp2-l" x="190" y="40" text-anchor="middle">#3 8920</text>
<rect class="mp2-ghost" x="240" y="44" width="40" height="18"/><text class="mp2-l" x="260" y="40" text-anchor="middle">意図 9880</text>
<rect class="mp2-new" x="100" y="66" width="40" height="18"/><text class="mp2-l" x="120" y="98" text-anchor="middle">新 7960</text>
<text class="mp2-m" x="20" y="116" fill="var(--review-danger)">7000 + 960 = 7960。意図より 1920 ticks（40 ms）手前 = RTP が実時間より遅れる</text>
</svg>
</div>
<div class="mp2-card mp2-after">
<h4>After: 基準 = 最後に書いた #3</h4>
<p>捨てた #3 の「出力ならいくつだったか」から step を数える</p>
<svg viewBox="0 0 360 120" width="100%" role="img" aria-label="after: 新ソースが 9880 に置かれる">
<line class="mp2-ax" x1="20" y1="60" x2="350" y2="60"/>
<rect class="mp2-sent" x="30" y="44" width="40" height="18"/><text class="mp2-l" x="50" y="40" text-anchor="middle">#1 7000</text>
<rect class="mp2-drop" x="100" y="44" width="40" height="18"/><text class="mp2-l" x="120" y="40" text-anchor="middle">#2 7960</text>
<rect class="mp2-drop" x="170" y="44" width="40" height="18"/><text class="mp2-l" x="190" y="40" text-anchor="middle">#3 8920</text>
<rect class="mp2-new" x="240" y="66" width="40" height="18"/><text class="mp2-l" x="260" y="98" text-anchor="middle">新 9880</text>
<text class="mp2-m" x="20" y="116" fill="var(--review-success)">8920 + 960 = 9880。seq は #1 + 1（欠番なし）</text>
</svg>
</div>
</div>
</div>

仕組み（[packages/webrtc/src/media/rtpSender.ts:869](review-file:packages/webrtc/src/media/rtpSender.ts:869) `switchSourceFromWritten`）:

1. `from = writtenTimeline.lastOutput()`: 最後に書いた #3 の入力 timestamp（2920）に、#1 を送ったときに学んだ offset（7000 − 1000 = 6000）を足して 8920。
2. `invalidateQueuedSource()` で #2・#3 を捨て（従来どおり）、`continuity.schedule(step, { sequenceNumber: 最後に送った seq, timestamp: from })`。`RtpContinuity.schedule` の既存の `from` 引数を使うので、`packages/rtp` は変えていません。
3. `writtenTimeline.switchFrom(from, step)` で新ソース用に状態を切り替える。

**seq は「送った」、timestamp は「書いた」から数える**のが要点です。seq に欠番を作ると、相手は存在しないパケットを損失とみなして NACK します。timestamp はメディア上の時刻なので、送らなかった区間の分だけ進めても問題ありません。

`from` が分からないとき（境界の後に何も送っていない、`reset` 直後など）は、従来の `scheduleRtpContinuity(step)`（最後に送ったパケット + step）に戻ります。

## 5. 問題 3: 切り替え直後の 1 件目が送信前に落ちる

4 章の仕組みは、`RtpContinuity` の書き換えを「境界の後に最初に**送った**パケット」に適用します。新ソースの 1 件目が送信前に落ちると（送信しない方向、pacing 待ち中の estimator 差し替え、DTLS 保留中の切り替えなど）、2 件目が `from + step` に置かれ、1 件分（20 ms）手前にずれます。この差分の途中版にあった不具合で、PBT（任意の書き込み・切り替え・抑止・DTLS 保留の手順）で見つけました（修正前は 20 seed 中 13 seed が失敗）。

<div>
<style>
.mp3-wrap{display:flex;gap:12px;flex-wrap:wrap;font-family:var(--review-font)}
.mp3-card{flex:1;min-width:330px;border:1px solid var(--review-border);border-radius:6px;padding:8px 12px;background:var(--review-surface)}
.mp3-before{border-left:4px solid var(--review-danger)}
.mp3-after{border-left:4px solid var(--review-success)}
.mp3-card h4{margin:0 0 4px;color:var(--review-fg);font-size:14px}
.mp3-card p{margin:2px 0 6px;color:var(--review-muted);font-size:12px}
.mp3-l{fill:var(--review-fg);font-family:var(--review-mono);font-size:10px}
.mp3-m{fill:var(--review-muted);font-family:var(--review-font);font-size:11px}
.mp3-ax{stroke:var(--review-border)}
.mp3-old{fill:var(--review-accent)}
.mp3-drop{fill:none;stroke:var(--review-danger);stroke-dasharray:3 2}
.mp3-new{fill:var(--review-warning)}
.mp3-ghost{fill:none;stroke:var(--review-success);stroke-dasharray:3 2}
</style>
<div class="mp3-wrap">
<div class="mp3-card mp3-before">
<h4>Before（途中版）: 最初に送った B を from + step に置く</h4>
<p>A（入力 50000）が落ち、B（入力 50960）が最初に送られる</p>
<svg viewBox="0 0 360 120" width="100%" role="img" aria-label="before: B が 9880 に置かれ 960 ticks 早い">
<line class="mp3-ax" x1="20" y1="60" x2="350" y2="60"/>
<rect class="mp3-old" x="30" y="44" width="40" height="18"/><text class="mp3-l" x="50" y="40" text-anchor="middle">from 8920</text>
<rect class="mp3-drop" x="110" y="44" width="40" height="18"/><text class="mp3-l" x="130" y="40" text-anchor="middle">A 落ちた</text>
<rect class="mp3-ghost" x="190" y="44" width="40" height="18"/><text class="mp3-l" x="210" y="40" text-anchor="middle">意図 10840</text>
<rect class="mp3-new" x="110" y="66" width="40" height="18"/><text class="mp3-l" x="130" y="98" text-anchor="middle">B 9880</text>
<text class="mp3-m" x="20" y="116" fill="var(--review-danger)">B は書き手の時計より 960 ticks（20 ms）手前</text>
</svg>
</div>
<div class="mp3-card mp3-after">
<h4>After: 最初に書いた A を from + step に置く位置で書き換える</h4>
<p>B の出力 = A の位置 + (B − A) = 9880 + 960</p>
<svg viewBox="0 0 360 120" width="100%" role="img" aria-label="after: B が 10840 に置かれる">
<line class="mp3-ax" x1="20" y1="60" x2="350" y2="60"/>
<rect class="mp3-old" x="30" y="44" width="40" height="18"/><text class="mp3-l" x="50" y="40" text-anchor="middle">from 8920</text>
<rect class="mp3-drop" x="110" y="44" width="40" height="18"/><text class="mp3-l" x="130" y="40" text-anchor="middle">A 9880</text>
<rect class="mp3-new" x="190" y="66" width="40" height="18"/><text class="mp3-l" x="210" y="98" text-anchor="middle">B 10840</text>
<text class="mp3-m" x="20" y="116" fill="var(--review-success)">rewriteFor(50960) → { from: 8920, step: 1920 }</text>
</svg>
</div>
</div>
</div>

仕組み:

- `written` は境界の後で最初に書かれたパケットについて、`provisionalOffset = (from + step) − 入力` を記録します（「A が送られていたら出力はここ」）: [packages/webrtc/src/media/sender/writtenTimeline.ts:19](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:19)。
- 実際に送る直前に `rewriteFor(入力)` が「この入力を `provisionalOffset` で写した位置になる step」を返し、`sendRtpInternal` が `continuity.schedule` をその step で上書きします: [packages/webrtc/src/media/sender/writtenTimeline.ts:37](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:37)、[packages/webrtc/src/media/rtpSender.ts:1215](review-file:packages/webrtc/src/media/rtpSender.ts:1215)。A がそのまま送られる通常の場合、返る step は元の step と同じなので結果は変わりません。
- 送った時点で `sent` が本当の offset を確定し、以後 `rewriteFor` は `undefined` を返します: [packages/webrtc/src/media/sender/writtenTimeline.ts:55](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:55)。

## 6. `WrittenRtpTimeline` の状態の動き

4 章と 5 章を 1 本の手順でつなげたものです。図の配置は固定で、各ステップで変わるのはパケットの状態（送った / キュー待ち / 落ちた）と 4 つのフィールドだけです。

各ステップの要点:

1. 旧ソース #1（入力 1000）を書く → `lastInput = 1000`。まだ送っていないので出力は分からない。
2. #1 を出力 7000 で送る → `offset = 6000` を学ぶ。
3. #2（1960）、#3（2920）を書く。送信キューで待つ → `lastInput = 2920`。
4. `notifySourceChanged(…, { timestampStep: 960 })` → `from = 2920 + 6000 = 8920`。#2・#3 は破棄。状態は `pending = { from: 8920, step: 960 }` だけになる。
5. 新ソース A（50000）を書く → `provisionalOffset` は「A → 9880」。
6. A が送信前に落ちる。状態は変わらない。
7. B（50960）を書く → `lastInput = 50960`。
8. B を送る → `rewriteFor(50960)` が `{ from: 8920, step: 1920 }` を返し、B は 10840 で出る。`sent` で `offset` を確定し、`pending` を消す。
9. 次の切り替え（step 960）→ `from = lastOutput() = 10840`。次のソースは 11800 から。

<div class="mp6">
<style>
.mp6{font-family:var(--review-font);color:var(--review-fg)}
.mp6 .ax{stroke:var(--review-border)}
.mp6 .lbl{fill:var(--review-fg);font-family:var(--review-mono);font-size:10px}
.mp6 .sub{fill:var(--review-muted);font-size:11px;font-family:var(--review-font)}
.mp6 .pk{stroke-width:1.5}
.mp6 .st-hidden{display:none}
.mp6 .st-written{fill:none;stroke:var(--review-muted);stroke-dasharray:2 2}
.mp6 .st-queued{fill:none;stroke:var(--review-warning);stroke-width:2}
.mp6 .st-sent{fill:var(--review-accent);stroke:var(--review-accent)}
.mp6 .st-dropped{fill:none;stroke:var(--review-danger);stroke-dasharray:4 2}
.mp6 .st-target{fill:none;stroke:var(--review-success);stroke-dasharray:4 2}
.mp6 table{border-collapse:collapse;margin-top:6px;font-size:12px}
.mp6 td,.mp6 th{border:1px solid var(--review-border);padding:2px 8px;text-align:left}
.mp6 td.chg{background:var(--review-surface);color:var(--review-accent);font-weight:bold}
.mp6 .ctl{margin-top:6px;display:flex;gap:8px;align-items:center}
.mp6 button{border:1px solid var(--review-border);background:var(--review-surface);color:var(--review-fg);padding:2px 10px;cursor:pointer}
.mp6 .msg{color:var(--review-muted);font-size:12px}
</style>
<svg viewBox="0 0 760 130" width="100%" role="img" aria-label="出力 timestamp 軸上のパケットの状態">
<line class="ax" x1="20" y1="70" x2="740" y2="70"/>
<text class="sub" x="20" y="124">出力 RTP timestamp →（旧ソース #1〜#3、新ソース A・B、次のソースの先頭 N）</text>
<g data-pk="p1"><rect class="pk" x="40" y="54" width="44" height="18"/><text class="lbl" x="62" y="46" text-anchor="middle">#1 7000</text></g>
<g data-pk="p2"><rect class="pk" x="120" y="54" width="44" height="18"/><text class="lbl" x="142" y="46" text-anchor="middle">#2 7960</text></g>
<g data-pk="p3"><rect class="pk" x="200" y="54" width="44" height="18"/><text class="lbl" x="222" y="46" text-anchor="middle">#3 8920</text></g>
<g data-pk="pA"><rect class="pk" x="300" y="54" width="44" height="18"/><text class="lbl" x="322" y="46" text-anchor="middle">A 9880</text></g>
<g data-pk="pB"><rect class="pk" x="380" y="54" width="44" height="18"/><text class="lbl" x="402" y="46" text-anchor="middle">B 10840</text></g>
<g data-pk="pN"><rect class="pk" x="460" y="54" width="44" height="18"/><text class="lbl" x="482" y="46" text-anchor="middle">N 11800</text></g>
<g font-size="10" font-family="var(--review-font)">
<rect x="560" y="8" width="12" height="10" class="st-sent"/><text class="sub" x="578" y="17">送った</text>
<rect x="640" y="8" width="12" height="10" class="st-queued"/><text class="sub" x="658" y="17">キュー待ち</text>
<rect x="560" y="24" width="12" height="10" class="st-dropped"/><text class="sub" x="578" y="33">落ちた</text>
<rect x="640" y="24" width="12" height="10" class="st-written"/><text class="sub" x="658" y="33">書いただけ</text>
<rect x="560" y="40" width="12" height="10" class="st-target"/><text class="sub" x="578" y="49">次の開始位置</text>
</g>
</svg>
<table>
<tr><th>lastInput</th><th>offset</th><th>provisionalOffset</th><th>pending</th><th>lastOutput()</th></tr>
<tr><td data-f="lastInput"></td><td data-f="offset"></td><td data-f="prov"></td><td data-f="pending"></td><td data-f="out"></td></tr>
</table>
<div class="ctl"><button data-d="-1">前へ</button><button data-d="1">次へ</button><span class="msg" aria-live="polite"></span></div>
</div>

<script>
(() => {
  const root = document.querySelector(".mp6");
  const u = "—";
  const steps = [
    { m: "0/9 初期状態", pk: {}, f: { lastInput: u, offset: u, prov: u, pending: u, out: "undefined" } },
    { m: "1/9 #1（入力 1000）を書く。出力はまだ分からない", pk: { p1: "written" }, f: { lastInput: "1000", offset: u, prov: u, pending: u, out: "undefined" } },
    { m: "2/9 #1 を 7000 で送る → offset 6000 を学ぶ", pk: { p1: "sent" }, f: { lastInput: "1000", offset: "+6000", prov: u, pending: u, out: "7000" } },
    { m: "3/9 #2・#3 を書く。送信キューで待つ", pk: { p1: "sent", p2: "queued", p3: "queued" }, f: { lastInput: "2920", offset: "+6000", prov: u, pending: u, out: "8920" } },
    { m: "4/9 step 960 で切り替え: from = 8920。#2・#3 は破棄", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "target" }, f: { lastInput: u, offset: u, prov: u, pending: "{8920, 960}", out: "8920" } },
    { m: "5/9 A（50000）を書く → A は 9880 の予定", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "queued" }, f: { lastInput: "50000", offset: u, prov: "50000→9880", pending: "{8920, 960}", out: "9880" } },
    { m: "6/9 A が送信前に落ちる（状態は変わらない）", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "dropped" }, f: { lastInput: "50000", offset: u, prov: "50000→9880", pending: "{8920, 960}", out: "9880" } },
    { m: "7/9 B（50960）を書く", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "dropped", pB: "queued" }, f: { lastInput: "50960", offset: u, prov: "50000→9880", pending: "{8920, 960}", out: "10840" } },
    { m: "8/9 B を送る: rewriteFor → {8920, 1920}、B = 10840。offset 確定", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "dropped", pB: "sent" }, f: { lastInput: "50960", offset: "−40120", prov: u, pending: u, out: "10840" } },
    { m: "9/9 次の切り替え（step 960）: from = 10840 → N は 11800", pk: { p1: "sent", p2: "dropped", p3: "dropped", pA: "dropped", pB: "sent", pN: "target" }, f: { lastInput: u, offset: u, prov: u, pending: "{10840, 960}", out: "10840" } },
  ];
  let cur = 0;
  let prev = steps[0].f;
  const render = () => {
    const s = steps[cur];
    root.querySelectorAll("[data-pk]").forEach((g) => {
      const st = s.pk[g.dataset.pk];
      g.setAttribute("class", st ? "" : "st-hidden");
      g.querySelector("rect").setAttribute("class", "pk st-" + (st ?? "hidden"));
    });
    root.querySelectorAll("[data-f]").forEach((td) => {
      const k = td.dataset.f;
      td.textContent = s.f[k];
      td.className = cur > 0 && prev[k] !== s.f[k] ? "chg" : "";
    });
    root.querySelector(".msg").textContent = s.m;
  };
  root.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    const next = Math.min(steps.length - 1, Math.max(0, cur + Number(b.dataset.d)));
    prev = steps[Math.max(0, next - 1)].f;
    cur = next;
    render();
  }));
  render();
})();
</script>

`offset` の「−40120」は `10840 − 50960` を uint32 で持った値（実体は `2^32 − 40120`）です。`lastOutput()` は `lastInput + (offset ?? provisionalOffset)` で、境界の後に何も書いていなければ `pending.from` を返します（書き込みのない切り替えが続いても基準を引き継ぐ）。

各メソッドの対応:

| メソッド | 呼ぶ場所 | 意味 |
| --- | --- | --- |
| `written` | `sendRtp` の入口 | 書き手が書いた（送られるかは問わない） |
| `rewriteFor` / `sent` | `sendRtpInternal` の `continuity.assign` 前後 | 境界後の最初の送信の書き換え補正 / offset 確定 |
| `lastOutput` / `switchFrom` | `switchSourceFromWritten` | 境界の基準を求める / 新ソース用に切り替える |
| `reset` | `scheduleRtpContinuity`（`replaceRTP`、送信済みの sender の `replaceTrack`）、`detachTrack` | 「最後に送った」基準の境界では書き込み基準を捨てる |

リンク: [packages/webrtc/src/media/sender/writtenTimeline.ts:64](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:64)（`lastOutput`）、[packages/webrtc/src/media/sender/writtenTimeline.ts:73](review-file:packages/webrtc/src/media/sender/writtenTimeline.ts:73)（`switchFrom`）、[packages/webrtc/src/media/rtpSender.ts:861](review-file:packages/webrtc/src/media/rtpSender.ts:861)（`scheduleRtpContinuity` の `reset`）、[packages/webrtc/src/media/rtpSender.ts:709](review-file:packages/webrtc/src/media/rtpSender.ts:709)（`detachTrack` の `reset`）。

## 7. 判断理由

- **`RtpContinuity`（`packages/rtp`）を変えず、sender 側に小さなクラスを足した**: `RtpContinuity` は `RtpTimelineRewriter` などからも使う汎用部品で、「送ったパケット」しか知りません。書き込みと送信のずれは `RTCRtpSender` の送信キューと抑止に固有なので、sender の中で解き、`RtpContinuity` の既存の `schedule(step, from)` に正しい `from` を渡す形にしました。
- **`replaceRTP` の意味を変えない**: `replaceRTP(header, discontinuity, timestampStep)` は公開 API で、「最後に送ったパケット + step」と文書化されています。書き込み基準は新しい `notifySourceChanged` の options だけが使います（[tests/media/rtpSender.test.ts:1459](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1459) で固定）。
- **options なしの `notifySourceChanged(header)` も従来どおり**: polyfill の register のループ（`restart` タイムライン）は develop と同じくこちらを使います。
- **step は track に渡す**: 1 つのトラックを複数の sender が持てるため、書き手は sender を知りません。各 sender は同じ書き込みを受け取り、自分の送信履歴から自分の `from` を求めます。

## 8. リスク・制約

- 書き込みから出力への offset は「境界の後に最初に送ったパケット」で確定します。境界の後に何も送らないまま `reset`（`replaceRTP` / `replaceTrack` / `detachTrack`）が来ると基準は捨てられ、次の境界は従来の「最後に送ったパケット + step」になります。
- `written` は `Buffer` の書き込みでは先頭 8 バイト以上あるときだけ timestamp を読みます。timestamp の位置（4〜7 バイト目）に届かない短い `Buffer` は記録しません。
- `notifySourceChanged` の `timestampStep` 付き経路は werift の外のアプリも使える公開 API です（changelog の Features に記載）。2^31 を超える step も受け付けますが、受信側で timestamp が戻ったように見える値です。`nonstandard` の書き手は step を `2^31 − 1` 以下に抑え、削った分を次の境界へ持ち越しています。

## 9. テスト

| 確認すること | テスト |
| --- | --- |
| キューで捨てたパケットも基準に含める（問題 2、+1920 + 960） | [tests/media/rtpSender.test.ts:1351](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1351) |
| 切り替え直後の 1 件目が落ちても 2 件目は書き手の時計どおり（問題 3） | [tests/media/rtpSender.test.ts:1384](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1384) |
| 送信しない方向の間の書き込みも基準に含める | [tests/media/rtpSender.test.ts:1433](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1433) |
| `replaceRTP` の明示 step は従来どおり「最後に送った」から | [tests/media/rtpSender.test.ts:1459](review-file:packages/webrtc/tests/media/rtpSender.test.ts:1459) |
| 任意の書き込み・切り替え・抑止・DTLS 保留の手順で、送った全パケットの timestamp が書き手の時計どおり、seq は切り替えで 1 だけ進む（PBT） | [tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:36](review-file:packages/webrtc/tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:36) |
| `WrittenRtpTimeline` 単体（6 章の各状態） | [tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:153](review-file:packages/webrtc/tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:153) |
| `timestampStep` の範囲検証と受け渡し（PBT） | [tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts:25](review-file:packages/webrtc/tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts:25) |

## 10. この文書の作成時に行った検証

- 文書中の数値（6 章の各ステップ、4・5 章の例）は、`WrittenRtpTimeline` と `RtpContinuity` のコードとテストの期待値から計算しました。6 章の 8〜9 ステップに相当するテストは [tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:168](review-file:packages/webrtc/tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts:168)（基準の値は違う）です。
- HEAD `ea40ffd22` で `cd packages/webrtc && npx vitest run tests/media/rtpSender.test.ts tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts` を実行し、3 ファイル 338 件が成功しました。
- コードは変えていないため、これ以外の検証（型検査、全テスト、E2E）はこの文書のためには実行していません。
