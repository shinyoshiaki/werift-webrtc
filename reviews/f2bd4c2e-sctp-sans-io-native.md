---
ide:
  viewer: review-document
  version: 1
  title: "SCTP の Sans-I/O 化とネイティブ対応 レビュー解説"
  dock: right
  baseCommit: "a05d1807ec26d92ec03d7792b1879592a7a29f2a"
  lineBase:
    ".": "de4108bcb644ec1512b8fcd984e5099bc33a2740"
---
# SCTP の Sans-I/O 化とネイティブ対応（計画の第 7 段階）
## 1. 概要

`werift-sctp` のプロトコル処理を、I/O を持たない状態機械 `SctpAssociation` にまとめ、JS の `SCTP` はそれを包む I/O 層にしました。同じ状態機械をネイティブライブラリ（C ABI と Rust の `SctpSession`）からも使います。目的は、プロトコルの判断を 1 か所に書き、言語ごとの実装を I/O だけにすることです。

載せ替えにあわせて、接続前の送信の消失、ストリームのリセット中の送信の消失、dcSCTP（Chrome）の応答でリセットが終わらない問題なども直しています。そのため「挙動を変えない純粋なリファクタリング」ではありません。

比較の基点は `a05d1807e` です。チケットの base ブランチ（c0308a14 のワーカープール）は未マージで、この文書が扱うのはその上に積んだ差分だけです。最後の 2 コミット（`[Agent Hook]`）より前の `fb145a611` が最後のコード変更です。

計画書は、古い記述を直し、主線の順番を SCTP → ICE → DTLS に変えています（[docs/design/sans-io-followup-plan.md](review-diff:docs/design/sans-io-followup-plan.md)）。

## 2. 全体マップ

箱の番号は章番号に対応します。

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .box.new rect{stroke:var(--review-success);stroke-width:2}
.map .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.map .same{stroke:var(--review-muted);fill:none}
.map .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 720 230" width="100%" role="img" aria-label="変更の全体構成">
<defs><marker id="mapa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box "><rect x="10" y="20" width="200" height="46" rx="6"/><text x="18" y="39">webrtc transport</text><text x="18" y="57">公開 API は同じ</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/socket.ts:128" tabindex="0"><rect x="260" y="20" width="200" height="46" rx="6"/><text x="268" y="39">③ SCTP</text><text x="268" y="57">socket.ts</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:466" tabindex="0"><rect x="260" y="120" width="200" height="46" rx="6"/><text x="268" y="139">①②③ SctpAssociation</text><text x="268" y="157">sctp.ts</text></g>
<g class="box new" data-review-link="review-diff:native/slices/sctp.mts:46" tabindex="0"><rect x="10" y="120" width="200" height="46" rx="6"/><text x="18" y="139">④ slices/sctp.mts</text><text x="18" y="157">Rust SctpSession</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/chunk.ts:503" tabindex="0"><rect x="510" y="120" width="200" height="46" rx="6"/><text x="518" y="139">⑤ chunk.ts</text><text x="518" y="157">FifoQueue</text></g>
<g class="box new" data-review-link="review-diff:tools/sans-io/scriptc.mjs:626" tabindex="0"><rect x="510" y="20" width="200" height="46" rx="6"/><text x="518" y="39">⑤ sans-io:scriptc</text><text x="518" y="57">C から実行して検査</text></g>
<path class="same" d="M210 43H258" marker-end="url(#mapa)"/>
<path class="added" d="M360 66V118" marker-end="url(#mapa)"/>
<text x="368" y="96">入力 / 出力</text>
<path class="added" d="M210 143H258" marker-end="url(#mapa)"/>
<path class="added" d="M460 143H508" marker-end="url(#mapa)"/>
<path class="added" d="M610 66V118" marker-end="url(#mapa)"/>
<text x="618" y="96">検査</text>
<text x="10" y="210">緑枠は今回足した、または作り替えた部品</text>
</svg>

箱から開く差分: [packages/sctp/src/socket.ts:128](review-diff:packages/sctp/src/socket.ts:128) / [packages/sctp/src/sctp.ts:466](review-diff:packages/sctp/src/sctp.ts:466) / [native/slices/sctp.mts:46](review-diff:native/slices/sctp.mts:46) / [packages/sctp/src/chunk.ts:503](review-diff:packages/sctp/src/chunk.ts:503) / [tools/sans-io/scriptc.mjs:626](review-diff:tools/sans-io/scriptc.mjs:626)

## 3. 主要変更 ① プロトコルと I/O の分割

**結論:** 状態・判断・timer の期限はすべて `SctpAssociation` にあり、`SCTP` は送受信、`Event`、Promise、Node の timer だけを持ちます。

<style>
.c1 text{font:12px var(--review-mono);fill:currentColor}
.c1 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c1 .box.new rect{stroke:var(--review-success);stroke-width:2}
.c1 .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.c1 .same{stroke:var(--review-muted);fill:none}
.c1 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c1 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c1 [data-review-link]{cursor:pointer}
.c1 [data-review-link]:hover rect,.c1 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c1" viewBox="0 0 720 330" width="100%" role="img" aria-label="分割の Before / After">
<defs><marker id="c1a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box "><rect x="10" y="40" width="190" height="46" rx="6"/><text x="18" y="59">Transport</text><text x="18" y="77">onData / send</text></g>
<g class="box old"><rect x="260" y="40" width="200" height="46" rx="6"/><text x="268" y="59">旧 SCTP</text><text x="268" y="77">sctp.ts に全部</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/socket.ts:459" tabindex="0"><rect x="260" y="140" width="200" height="46" rx="6"/><text x="268" y="159">② SCTP</text><text x="268" y="177">socket.ts:459</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:466" tabindex="0"><rect x="260" y="240" width="200" height="46" rx="6"/><text x="268" y="259">① SctpAssociation</text><text x="268" y="277">sctp.ts:466</text></g>
<g class="box " data-review-link="review-diff:packages/sctp/src/socket.ts:480" tabindex="0"><rect x="510" y="140" width="200" height="46" rx="6"/><text x="518" y="159">③ Event / Promise</text><text x="518" y="177">socket.ts:480</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/socket.ts:632" tabindex="0"><rect x="510" y="240" width="200" height="46" rx="6"/><text x="518" y="259">④ 期限と Node timer</text><text x="518" y="277">socket.ts:632</text></g>
<path class="removed" d="M200 63H258" marker-end="url(#c1a)"/>
<path class="added" d="M105 86V163H258" marker-end="url(#c1a)"/>
<text x="112" y="156">パケット</text>
<path class="added" d="M330 186V238" marker-end="url(#c1a)"/>
<text x="210" y="218">receive / send</text>
<path class="added" d="M400 240V188" marker-end="url(#c1a)"/>
<text x="408" y="218">pollEvent / pollPacket</text>
<path class="same" d="M460 163H508" marker-end="url(#c1a)"/>
<path class="added" d="M460 180L520 238" marker-end="url(#c1a)"/>
<path class="same" d="M10 316H34"/><text x="40" y="320">変わらない</text><path class="removed" d="M140 316H164"/><text x="170" y="320">消えた経路</text><path class="added" d="M270 316H294"/><text x="300" y="320">足した経路</text>
</svg>

① **状態機械。** 入力は `receive`、`send`、`start`、`resetStreams`、`handleTimeout`、`close`、`packetSent`、`packetFailed` です。出力は `pollEvent`、`pollPacket`、`nextTimeoutAt` です。パケットは取り出す時点の状態から 1 つずつ組み立てます。[packages/sctp/src/sctp.ts:466](review-diff:packages/sctp/src/sctp.ts:466) / [packages/sctp/src/sctp.ts:763](review-diff:packages/sctp/src/sctp.ts:763) / [packages/sctp/src/sctp.ts:792](review-diff:packages/sctp/src/sctp.ts:792)

② **出力の取り出し。** `takeOutputs` は、イベントをすべて配ってからパケットを 1 つ送ります。この順序のため、`connected` の購読者が送った DATA は COOKIE ACK と同じパケットに入ります。下位層の送信が保留なら、完了後に次を組み立てます。[packages/sctp/src/socket.ts:459](review-diff:packages/sctp/src/socket.ts:459) / [packages/sctp/src/socket.ts:557](review-diff:packages/sctp/src/socket.ts:557)

③ **通知。** 状態機械のイベントを `Event` と Promise に変換します。購読者の例外は、呼び出し元に渡せる最初の 1 件を保持し、残りはログに出します。[packages/sctp/src/socket.ts:480](review-diff:packages/sctp/src/socket.ts:480)

④ **時間。** 6 種類の timer は期限の時刻になりました。同じ時刻に満了した場合は T1、T2、RE-CONFIG、T3、送信期限、heartbeat の順です。`SCTP` は Node の timer を 1 本と、端数の SACK 用の `setImmediate` を持ちます。[packages/sctp/src/sctp.ts:1019](review-diff:packages/sctp/src/sctp.ts:1019) / [packages/sctp/src/sctp.ts:939](review-diff:packages/sctp/src/sctp.ts:939) / [packages/sctp/src/socket.ts:632](review-diff:packages/sctp/src/socket.ts:632)

受信では、1 パケットに複数メッセージがある場合、`receive` が途中で中断して残りを返します。I/O 層は microtask を回してから `resumeReceive` します。ネイティブは中断せずに続けます。[packages/sctp/src/sctp.ts:1104](review-diff:packages/sctp/src/sctp.ts:1104) / [packages/sctp/src/socket.ts:723](review-diff:packages/sctp/src/socket.ts:723)

**確認方法:** [packages/sctp/tests/layering.test.ts:32](review-file:packages/sctp/tests/layering.test.ts:32) は `socket.ts` が chunk / param / bundle を実行時に import しないことを検査します。[packages/sctp/tests/pbt/associationOracle/associationOracleProperty.test.ts:19](review-file:packages/sctp/tests/pbt/associationOracle/associationOracleProperty.test.ts:19) は、固定した変更前の複製（[packages/sctp/tests/baseline/sctp.ts:1](review-file:packages/sctp/tests/baseline/sctp.ts:1)）と、パケットのバイト列、イベント、`send()` の結果を比べます。

**差分の読み順:** [packages/sctp/src/sctp.ts:466](review-diff:packages/sctp/src/sctp.ts:466) → [packages/sctp/src/sctp.ts:1104](review-diff:packages/sctp/src/sctp.ts:1104) → [packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508) → [packages/sctp/src/socket.ts:692](review-diff:packages/sctp/src/socket.ts:692) → [packages/sctp/src/socket.ts:459](review-diff:packages/sctp/src/socket.ts:459) → [packages/sctp/src/socket.ts:632](review-diff:packages/sctp/src/socket.ts:632) → [packages/sctp/src/index.ts](review-diff:packages/sctp/src/index.ts)

## 4. 主要変更 ② ストリームのリセット（DataChannel の close）

**結論:** リセット応答待ちの stream への送信は保留し、他の SCTP 実装の応答でもリセットが終わるようにしました。

<style>
.c2 text{font:12px var(--review-mono);fill:currentColor}
.c2 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c2 .box.new rect{stroke:var(--review-success);stroke-width:2}
.c2 .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.c2 .same{stroke:var(--review-muted);fill:none}
.c2 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c2 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c2 [data-review-link]{cursor:pointer}
.c2 [data-review-link]:hover rect,.c2 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c2" viewBox="0 0 720 340" width="100%" role="img" aria-label="リセットの Before / After">
<defs><marker id="c2a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box "><rect x="10" y="30" width="200" height="46" rx="6"/><text x="18" y="49">send()</text><text x="18" y="67">リセット応答待ち</text></g>
<g class="box old"><rect x="260" y="30" width="200" height="46" rx="6"/><text x="268" y="49">すぐに TSN と SSN</text><text x="268" y="67">相手は配信できない</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:2508" tabindex="0"><rect x="260" y="110" width="200" height="46" rx="6"/><text x="268" y="129">① heldMessages</text><text x="268" y="147">sctp.ts:2508</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:1822" tabindex="0"><rect x="510" y="110" width="200" height="46" rx="6"/><text x="518" y="129">② completeOutgoingReset</text><text x="518" y="147">SSN 0 から送る</text></g>
<g class="box "><rect x="10" y="220" width="200" height="46" rx="6"/><text x="18" y="239">In progress 応答</text><text x="18" y="257">相手が保留中</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:1751" tabindex="0"><rect x="260" y="220" width="200" height="46" rx="6"/><text x="268" y="239">③ DeferredByPeer</text><text x="268" y="257">sctp.ts:1751</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:1802" tabindex="0"><rect x="510" y="220" width="200" height="46" rx="6"/><text x="518" y="239">④ renumber</text><text x="518" y="257">新しい要求番号</text></g>
<path class="removed" d="M210 53H258" marker-end="url(#c2a)"/>
<path class="added" d="M110 76V133H258" marker-end="url(#c2a)"/>
<text x="150" y="126">保留</text>
<path class="added" d="M460 133H508" marker-end="url(#c2a)"/>
<path class="same" d="M210 243H258" marker-end="url(#c2a)"/>
<path class="added" d="M460 243H508" marker-end="url(#c2a)"/>
<text x="440" y="212">DATA 確認済み</text>
<path class="removed" d="M360 266V290H110V268" marker-end="url(#c2a)"/>
<text x="150" y="305">同じ番号を再送し続ける</text>
<path class="same" d="M10 326H34"/><text x="40" y="330">変わらない</text><path class="removed" d="M140 326H164"/><text x="170" y="330">消えた経路</text><path class="added" d="M270 326H294"/><text x="300" y="330">足した経路</text>
</svg>

① **保留。** 応答待ちの要求に含まれる stream のメッセージは、TSN と SSN を割り当てずに保持します。`lifetime` は待つ間も進みます（`abandoned`）。association が先に終われば `discarded` です。他の stream は待ちません。[packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508)

② **完了。** 相手がリセットしたら SSN を消し、保留分を新しい順序で積みます。その後の FORWARD-TSN に古い SSN を載せないようにもします。[packages/sctp/src/sctp.ts:1822](review-diff:packages/sctp/src/sctp.ts:1822) / [packages/sctp/src/sctp.ts:1867](review-diff:packages/sctp/src/sctp.ts:1867)

③ **`In progress`。** SACK より前に出た可能性がある応答は、古いとみなして同じ番号で頼み直します。パケットの到着順ではなく、「境界の DATA が確認される前に送った要求の数」で判断します。[packages/sctp/src/sctp.ts:1751](review-diff:packages/sctp/src/sctp.ts:1751)

④ **番号の更新。** 相手が DATA を持っているのに `In progress` のままなら、新しい番号で頼み直します。dcSCTP m125 以降は、新しい番号の要求が来ないとリセットしないためです。[packages/sctp/src/sctp.ts:1802](review-diff:packages/sctp/src/sctp.ts:1802)

ほかに、dcSCTP m104 までの「Success - Nothing to do」は DATA 確認済みなら完了とみなします。相手が次の番号で頼み直した保留要求は置き換えます（[packages/sctp/src/sctp.ts:1954](review-diff:packages/sctp/src/sctp.ts:1954)）。応答が続かない場合は、再送の上限で association を閉じます（[packages/sctp/src/sctp.ts:3626](review-diff:packages/sctp/src/sctp.ts:3626)）。

**確認方法:** [packages/sctp/tests/reconfig.test.ts:519](review-file:packages/sctp/tests/reconfig.test.ts:519)、[packages/sctp/tests/pbt/associationOps/dialect.ts:16](review-file:packages/sctp/tests/pbt/associationOps/dialect.ts:16)（相手実装の方言）、[native/rust/tests/sctp.rs:304](review-file:native/rust/tests/sctp.rs:304)。**dcSCTP の挙動はソースの読解に基づく模擬で、実物に応答の損失を起こす試験はしていません。**

**差分の読み順:** [packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508) → [packages/sctp/src/sctp.ts:1751](review-diff:packages/sctp/src/sctp.ts:1751) → [packages/sctp/src/sctp.ts:1802](review-diff:packages/sctp/src/sctp.ts:1802) → [packages/sctp/src/sctp.ts:1822](review-diff:packages/sctp/src/sctp.ts:1822) → [packages/sctp/src/sctp.ts:1954](review-diff:packages/sctp/src/sctp.ts:1954)

## 5. 主要変更 ③ 接続前と停止後の挙動

**結論:** 接続前に送ったメッセージは、接続するまで待って送ります。以前は `send()` が `sent` を返したのに届かない場合がありました。

<style>
.c3 text{font:12px var(--review-mono);fill:currentColor}
.c3 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c3 .box.new rect{stroke:var(--review-success);stroke-width:2}
.c3 .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.c3 .same{stroke:var(--review-muted);fill:none}
.c3 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c3 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c3 [data-review-link]{cursor:pointer}
.c3 [data-review-link]:hover rect,.c3 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c3" viewBox="0 0 720 240" width="100%" role="img" aria-label="接続前の送信の Before / After">
<defs><marker id="c3a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box "><rect x="10" y="30" width="200" height="46" rx="6"/><text x="18" y="49">send() in CLOSED</text><text x="18" y="67">start() の前</text></g>
<g class="box old"><rect x="260" y="30" width="200" height="46" rx="6"/><text x="268" y="49">すぐに DATA を送信</text><text x="268" y="67">相手が捨てる</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:2508" tabindex="0"><rect x="260" y="120" width="200" height="46" rx="6"/><text x="268" y="139">① キューで待つ</text><text x="268" y="157">ESTABLISHED まで</text></g>
<g class="box new" data-review-link="review-diff:packages/sctp/src/sctp.ts:3981" tabindex="0"><rect x="510" y="120" width="200" height="46" rx="6"/><text x="518" y="139">② initialTsn</text><text x="518" y="157">最初の TSN を通知</text></g>
<path class="removed" d="M210 53H258" marker-end="url(#c3a)"/>
<path class="added" d="M110 76V143H258" marker-end="url(#c3a)"/>
<text x="150" y="136">待つ</text>
<path class="added" d="M460 143H508" marker-end="url(#c3a)"/>
<text x="466" y="136">接続</text>
<path class="same" d="M10 226H34"/><text x="40" y="230">変わらない</text><path class="removed" d="M140 226H164"/><text x="170" y="230">消えた経路</text><path class="added" d="M270 226H294"/><text x="300" y="230">足した経路</text>
</svg>

① **待機。** 接続前は DATA を送り出しません。`send()` の結果は接続後の受け渡しで返ります。[packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508)

② **Initial TSN。** 接続したことがない間、INIT / INIT ACK は最初の TSN を通知します。以前は後ろの TSN を通知したので、相手が再送を重複とみなし、以後のリセットもすべて拒否しました。[packages/sctp/src/sctp.ts:3981](review-diff:packages/sctp/src/sctp.ts:3981)

同じ系統の修正は次のとおりです（詳細は [changelog.md](review-diff:changelog.md)）。

| 場面 | 変更後 |
| --- | --- |
| 範囲外の `streamId` / `ppId` を指定した空の `send()` | reject（以前は `sent`） |
| CLOSED / COOKIE-WAIT で届いた DATA、FORWARD-TSN | 捨てる（以前は再組み立てで例外になった） |
| 接続前の `resetStreams` | 接続したときに送る |
| `stop()` の後の `start()` | 何もしない |
| 二重の close / stop | `closed` は 1 回だけ |
| `expiry: null` | 制限なし（以前は `abandoned`） |

**確認方法:** [packages/sctp/tests/associationTimers.test.ts:27](review-file:packages/sctp/tests/associationTimers.test.ts:27)、[packages/sctp/tests/publicLifecycle.test.ts:32](review-file:packages/sctp/tests/publicLifecycle.test.ts:32)、[packages/sctp/tests/sendInput.test.ts:166](review-file:packages/sctp/tests/sendInput.test.ts:166)

**差分の読み順:** [packages/sctp/src/socket.ts:768](review-diff:packages/sctp/src/socket.ts:768) → [packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508) → [packages/sctp/src/sctp.ts:3981](review-diff:packages/sctp/src/sctp.ts:3981)

## 6. 主要変更 ④ ネイティブの縦切り（任意）

**結論:** `--with-sctp`（Rust は feature `sctp`）を選んだときだけ SCTP が入ります。既定の archive は SCTP の module を含みません。

<style>
.c4 text{font:12px var(--review-mono);fill:currentColor}
.c4 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c4 .box.new rect{stroke:var(--review-success);stroke-width:2}
.c4 .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.c4 .same{stroke:var(--review-muted);fill:none}
.c4 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c4 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c4 [data-review-link]{cursor:pointer}
.c4 [data-review-link]:hover rect,.c4 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c4" viewBox="0 0 720 170" width="100%" role="img" aria-label="ネイティブの呼び出し経路">
<defs><marker id="c4a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:native/rust/src/sctp.rs:54" tabindex="0"><rect x="10" y="40" width="160" height="46" rx="6"/><text x="18" y="59">① SctpSession</text><text x="18" y="77">rust/src/sctp.rs</text></g>
<g class="box new" data-review-link="review-diff:native/include/werift_native.h" tabindex="0"><rect x="200" y="40" width="150" height="46" rx="6"/><text x="208" y="59">② C ABI</text><text x="208" y="77">werift_sctp_*</text></g>
<g class="box new" data-review-link="review-diff:native/slices/sctp.mts:145" tabindex="0"><rect x="380" y="40" width="150" height="46" rx="6"/><text x="388" y="59">③ run()</text><text x="388" y="77">slices/sctp.mts</text></g>
<g class="box " data-review-link="review-diff:packages/sctp/src/sctp.ts:466" tabindex="0"><rect x="560" y="40" width="150" height="46" rx="6"/><text x="568" y="59">SctpAssociation</text><text x="568" y="77">JS と共通</text></g>
<path class="added" d="M170 63H198" marker-end="url(#c4a)"/>
<path class="added" d="M350 63H378" marker-end="url(#c4a)"/>
<path class="added" d="M530 63H558" marker-end="url(#c4a)"/>
<path class="same" d="M10 156H34"/><text x="40" y="160">変わらない</text><path class="removed" d="M140 156H164"/><text x="170" y="160">消えた経路</text><path class="added" d="M270 156H294"/><text x="300" y="160">足した経路</text>
</svg>

① **Rust。** I/O も時計も持ちません。呼び出し側が受信パケットと単調時刻を渡し、入力のたびに `poll` が `None` を返すまで取り出します。`poll` は出力を session のバッファへコピーしてから closure に渡すので、closure から他の session を使えます。[native/rust/src/sctp.rs:96](review-diff:native/rust/src/sctp.rs:96) / [native/rust/src/sctp.rs:173](review-diff:native/rust/src/sctp.rs:173)

② **ABI。** export は `profile.json` と `schema.json` から生成します。`entry.sctp.mts` だけが SCTP を export します。[native/profile.json:4](review-diff:native/profile.json:4) / [native/entry.sctp.mts](review-diff:native/entry.sctp.mts) / [native/rust/build.rs:8](review-diff:native/rust/build.rs:8)

③ **facade。** 型の変換、セッション番号、例外を結果コードに変えることだけを担います。失敗した場合は、先に起きたイベントを報告してから `error` を出します。[native/slices/sctp.mts:72](review-diff:native/slices/sctp.mts:72) / [native/slices/sctp.mts:145](review-diff:native/slices/sctp.mts:145)

**確認方法:** [native/tests/pbt/sctpInterop/sctpInteropProperty.test.mts:3](review-file:native/tests/pbt/sctpInterop/sctpInteropProperty.test.mts:3)（ABI 越しに JS の `SCTP` と接続）、[native/rust/tests/sctp.rs:46](review-file:native/rust/tests/sctp.rs:46)

**差分の読み順:** [native/slices/sctp.mts:162](review-diff:native/slices/sctp.mts:162) → [native/slices/sctp.mts:145](review-diff:native/slices/sctp.mts:145) → [native/slices/sctp.mts:82](review-diff:native/slices/sctp.mts:82) → [native/rust/src/sctp.rs:54](review-diff:native/rust/src/sctp.rs:54) → [tools/native/build.mjs](review-diff:tools/native/build.mjs) → [native/include/werift_native.h](review-diff:native/include/werift_native.h)

## 7. 主要変更 ⑤ 前提の修正と検査

**結論:** `--lib` が通っても実行時に trap するコードがあったため、facade を C から実行する段を足しました。

<style>
.c5 text{font:12px var(--review-mono);fill:currentColor}
.c5 .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.c5 .box.new rect{stroke:var(--review-success);stroke-width:2}
.c5 .box.old rect{stroke:var(--review-danger);stroke-dasharray:6 4}
.c5 .same{stroke:var(--review-muted);fill:none}
.c5 .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.c5 .added{stroke:var(--review-success);stroke-width:2;fill:none}
.c5 [data-review-link]{cursor:pointer}
.c5 [data-review-link]:hover rect,.c5 [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="c5" viewBox="0 0 720 240" width="100%" role="img" aria-label="検査の Before / After">
<defs><marker id="c5a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box "><rect x="10" y="30" width="160" height="46" rx="6"/><text x="18" y="49">coverage</text><text x="18" y="67">static-only</text></g>
<g class="box "><rect x="200" y="30" width="160" height="46" rx="6"/><text x="208" y="49">build --lib</text><text x="208" y="67">ここで終わりだった</text></g>
<g class="box new" data-review-link="review-diff:tools/sans-io/scriptc.mjs:626" tabindex="0"><rect x="390" y="30" width="160" height="46" rx="6"/><text x="398" y="49">① C から実行</text><text x="398" y="67">run: true の export</text></g>
<g class="box old"><rect x="200" y="130" width="160" height="46" rx="6"/><text x="208" y="149">undefined as T</text><text x="208" y="167">SC4013 で停止</text></g>
<g class="box new" data-review-link="review-diff:packages/common/src/queue.ts:17" tabindex="0"><rect x="390" y="130" width="160" height="46" rx="6"/><text x="398" y="149">② T | undefined</text><text x="398" y="167">queue.ts:17</text></g>
<path class="same" d="M170 53H198" marker-end="url(#c5a)"/>
<path class="added" d="M360 53H388" marker-end="url(#c5a)"/>
<path class="removed" d="M280 76V128" marker-end="url(#c5a)"/>
<text x="288" y="106">shift()</text>
<path class="added" d="M360 153H388" marker-end="url(#c5a)"/>
<path class="same" d="M10 226H34"/><text x="40" y="230">変わらない</text><path class="removed" d="M140 226H164"/><text x="170" y="230">消えた経路</text><path class="added" d="M270 226H294"/><text x="300" y="230">足した経路</text>
</svg>

① **実行の検査。** 引数なしで文字列を返す export を C から呼び、JS と違えば失敗します。C コンパイラがなければ手元では飛ばし、CI では失敗します。[tools/sans-io/scriptc.mjs:626](review-diff:tools/sans-io/scriptc.mjs:626) / [tools/sans-io/scriptc/sctp.entry.mts:59](review-diff:tools/sans-io/scriptc/sctp.entry.mts:59)

② **`FifoQueue`。** クラスを要素にすると `shift()` と iterator の終わりで止まりました。公開の型と動作は変えていません。[packages/common/src/queue.ts:17](review-diff:packages/common/src/queue.ts:17) / [packages/common/src/queue.ts:46](review-diff:packages/common/src/queue.ts:46)

`chunk.ts` は、クラスの表を `createChunk` の `switch` に替えるなどしてマーカーを付けました（[packages/sctp/src/chunk.ts:503](review-diff:packages/sctp/src/chunk.ts:503)）。`connectivityCheck.ts` と `rtpHeaderExtensionMode.ts` にもマーカーを付けています（[packages/ice/src/connectivityCheck.ts:1](review-diff:packages/ice/src/connectivityCheck.ts:1) / [packages/webrtc/src/media/rtpHeaderExtensionMode.ts:1](review-diff:packages/webrtc/src/media/rtpHeaderExtensionMode.ts:1)）。

**確認方法:** [tools/sans-io/scriptc.test.mjs](review-file:tools/sans-io/scriptc.test.mjs)。修正前の `queue.ts` で実行の検査が失敗することは、チケットに記録されています。

## 8. 具体例の通し追跡

例: リセット応答待ちの stream 1 に、3000 バイトを `send()` します。

1. `SCTP.send` が引数を JS の値から変換します（[packages/sctp/src/socket.ts:768](review-diff:packages/sctp/src/socket.ts:768)、③）。
2. `SctpAssociation.send` が範囲を検査し、stream 1 がリセット中なので `heldMessages` に入れます（[packages/sctp/src/sctp.ts:2508](review-diff:packages/sctp/src/sctp.ts:2508)、②）。
3. 相手の成功応答を受けると、`completeOutgoingReset` が SSN を消し、複数の DATA chunk に分けて積みます（[packages/sctp/src/sctp.ts:1822](review-diff:packages/sctp/src/sctp.ts:1822)、②）。
4. `takeOutputs` が `pollPacket` で 1 パケットずつ取り出し、`Transport` へ渡します（[packages/sctp/src/socket.ts:459](review-diff:packages/sctp/src/socket.ts:459)、①）。
5. 送信の結果はイベントになり、`send()` の Promise が解決します（[packages/sctp/src/socket.ts:480](review-diff:packages/sctp/src/socket.ts:480)、①）。

ネイティブでは 1 が `SctpSession::send`、4 が `poll` に置き換わり、2 と 3 は同じコードです（[native/rust/src/sctp.rs:96](review-diff:native/rust/src/sctp.rs:96)、④）。

## 9. 判断理由

| 判断 | 理由 | 採らなかった案 |
| --- | --- | --- |
| SCTP を ICE / DTLS より先にする | 暗号の provider が不要で、単独で試験できる（ユーザーの決定） | 従来の ICE → DTLS → SCTP |
| JS も同じ状態機械に載せ替える | 判断を 1 か所にする（ユーザーの決定） | ネイティブ専用の SCTP |
| 状態機械を `sctp.ts` に残し、`SCTP` を移す | 未マージのチケットとの衝突を減らす | 状態機械を新ファイルにする |
| SCTP を任意の縦切りにする | 同じ archive に入れると TURN の中継が約 6% 遅くなる | 遅さを受け入れる |
| 境界までの SACK だけでは完了とみなさない | dcSCTP m125 以降はリセットしていない可能性がある | SACK で完了にする |
| CPU の比較で V8 の新世代を 16 MB にそろえる | ヒープの小差で 13 / 25 MB に分かれ、`dc-small` が約 25% 変わる（[benchmark/compare.ts:42](review-diff:benchmark/compare.ts:42)） | V8 に任せる |

DCEP、Kotlin / Swift の SCTP API、輻輳制御の変更、SCTP のセキュリティ修正は範囲外です。

## 10. レビュアーが確認すべき点とリスク

**互換性**

- `werift-sctp` の入口の export、イベント、パケット形式は変えていません。`SCTP` の定義は `socket.ts` に移ったので、`sctp.ts` を deep import して `SCTP` を取るコードは動かなくなります。`helper.ts` の `enumerate` / `Unpacked` と、chunk のクラス表も消えています。
- `Transport.send()` が保留になる場合は、状態遷移や次の処理が送信完了を待たなくなりました。`changelog.md` の順序の差を確認してください。
- 接続前の `send()` は、解決する時点が接続後に変わります。

**検証の読み方**

- 比較の oracle は「純粋な旧実装」ではありません。意図した修正は固定した複製にも入れています（[packages/sctp/tests/baseline/sctp.ts:1](review-file:packages/sctp/tests/baseline/sctp.ts:1)）。また、入力と比べ方には除外があります（[packages/sctp/tests/pbt/associationOracle/associationOracleProperty.test.ts:44](review-file:packages/sctp/tests/pbt/associationOracle/associationOracleProperty.test.ts:44)）。
- `associationOracle` は CI の範囲外のシードに不一致が記録されています（65928、69043、6000049、6000787、23001173、23004907、10001180）。`flush` の位置か、SACK が別パケットになるかの差とされ、一部は個別に調べていません。
- 多くの既存テストが内部の参照先を状態機械に付け替えています。検査が弱まっていないかは [packages/sctp/tests/utils.ts](review-diff:packages/sctp/tests/utils.ts) から追えます。

**性能**

- 最後の分割前との比較は、`dc-small` が +2.9% / +1.8%、`dc-bulk` が +0.7% / -4.5% です（新世代 16 MB）。それ以前の測定には 5% を超える回があり、測り方の変更後の値で合格と判定しています。
- SCTP を含む archive では TURN の中継が約 6% 遅く、終えた thread ごとに残るメモリは約 51 KiB から約 123 KiB になります。原因の仕組みは特定していません。

**残っている問題**

- `decodeParams` は長さ 0 のパラメータで先へ進みません（変更前から）。直るまで、ネイティブには DTLS で認証した相手のパケットだけを渡してください。
- dcSCTP が頼み直したリセットを、werift が 2 回通知する可能性があります（コードからの推定で、未再現）。
- その他の後続候補は計画書 6.2 にあります（[docs/design/sans-io-followup-plan.md](review-diff:docs/design/sans-io-followup-plan.md)）。

## 11. 検証結果

この文書の作成では、テストやビルドを実行していません。次の表はチケット 7 章の記録です。

| 検証 | 記録された結果 |
| --- | --- |
| `type`、`packages/sctp` の全テスト（`--retry=0`、3,235 件）、sctp の `pbt:deep` | 成功 |
| `associationOps` 12,000 件、`associationOracle` / `bundleOracle` / `sctpInterop` 各 4,000 シード | 失敗 0 件 |
| `sans-io:check`、`test:sans-io`、`sans-io:scriptc` | 成功 |
| `native:check`（541 件）、`native:smoke`（C・Rust・Kotlin） | 成功 |
| `cargo fmt --check`、`cargo clippy`（SCTP なし / あり） | 成功 |
| `doc:check`、webrtc の `build` と `test:types` | 成功 |
| webrtc の全テスト（7,826 件）、`common`・`ice`・`dtls`・`rtp`・`pbt`・`ice-server` | 成功 |
| `test:interop-develop`（161 件）、`npm run e2e`（137 件） | 成功 |

最終のコードに対して実行していないものは、Swift の smoke、`native:package -- android`、`native:bench`、`rtp` の `test:browser`、`examples` です（それ以前の版では、一部が成功しています）。
