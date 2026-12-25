---
ide:
  viewer: review-document
  version: 1
  title: "ICE: connectivity check の固定間隔送信と triggered check"
  dock: right
  baseCommit: "3479e57c956667c29a9d64d7578393aca99b2731"
  lineBase:
    ".": "103f7ab0ea8846cb449216374b4a32925c93c827"
---
# ICE: UDP connectivity check の固定間隔送信と triggered check

## 1. 概要

UDP の connectivity check は、5 回の送信を最初の 0.75 秒に詰め込み、1.55 秒で失敗していました。高 RTT や初期の損失バーストがあると、使える経路でも落ちていました。いまは libwebrtc や pion と同じように**固定間隔(1 pair につき 200 ms ごと)で送り、7.5 秒応答がなければ失敗**とします。相手の check が届いた In-Progress の pair は、次の送信を待たずに**すぐ check し直します**。

引き換えに、到達できない経路の失敗判定は遅くなり、その間の送信数も増えます。regular nomination の応答がすべて失われた場合、`connect()` の reject は約 4.65 秒から約 22.5 秒に延びます。

対象は `develop`(分岐点 `3479e57c9`)との差分で、head は `103f7ab0e` です。

### 1.1 前回の解説より後に入った修正

この文書の前の版は `cb42d9b96` 時点の内容でした。その後に入った修正は次のとおりです。古くなった記述も、いまのコードに合わせて直しました。

| 修正 | 何が変わったか | 解説 |
| --- | --- | --- |
| 固定間隔の送信 | 500 ms から倍々に待つ再送をやめ、200 ms ごとに送る | 章 3 |
| 1 送信 = 1 トランザクション | どの送信への応答かが分かり、RTT を常に測れる | 章 3、章 4 |
| 設定名と公開 API | `connectivityCheckRto` を `connectivityCheckTiming` に置き換え、内部の定数と関数を非公開にした | 章 6 |
| replay cache の保持期間 | 約 224 日から 90 秒に短縮した | 章 6 |
| 負荷で失敗するテスト | テストの待ち条件を直した。製品の動作は正しかった | 章 5.3 |

文中の「初版」は、この branch で先に実装した倍々の再送(0 / 0.5 / 1.5 / 3.5 / 5.5 秒)を指します。リリースはされていません。

## 2. 全体マップ

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 250" width="100%" role="img" aria-label="変更したコンポーネントの関係">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">webrtc PeerConfig</text><text x="20" y="56">章 6</text></g>
<g class="box"><rect x="260" y="20" width="200" height="46" rx="6"/><text x="270" y="39">Connection (ice.ts)</text><text x="270" y="56">章 3 5</text></g>
<g class="box"><rect x="510" y="20" width="200" height="46" rx="6"/><text x="520" y="39">ProvisionalChecklist</text><text x="520" y="56">章 4</text></g>
<g class="box new"><rect x="385" y="106" width="200" height="46" rx="6"/><text x="395" y="125">PairCheck (新規)</text><text x="395" y="142">章 3 4</text></g>
<g class="box new"><rect x="135" y="106" width="200" height="46" rx="6"/><text x="145" y="125">送信間隔の決定 (新規)</text><text x="145" y="142">章 3</text></g>
<g class="box"><rect x="260" y="192" width="200" height="46" rx="6"/><text x="270" y="211">Transaction</text><text x="270" y="228">章 3</text></g>
<path class="added" d="M210 43H260" marker-end="url(#m0)"/>
<path class="added" d="M320 66L250 106" marker-end="url(#m0)"/>
<path class="added" d="M400 66L450 106" marker-end="url(#m0)"/>
<path class="added" d="M580 66L520 106" marker-end="url(#m0)"/>
<path class="added" d="M460 152L400 192" marker-end="url(#m0)"/>
<path class="same" d="M260 152L320 192" marker-end="url(#m0)"/>
</svg>

緑の枠と線が、追加した部品と経路です。

## 3. UDP の check を固定間隔で送る

**結論:** 1 つの pair に 200 ms ごとに新しい check を送り、7.5 秒のあいだ応答がなければ失敗にします。live と provisional の checklist が同じ規則を使います。

### 3.1 なぜ倍々の再送をやめたか

初版は RFC 8445 に沿って 500 ms から倍々に待ちました。期限は 7.5 秒に延びましたが、送信は 5 回だけです。損失の直後に次の送信まで最大 2 秒空き、最後の 2 秒は何も送りません。次の図のように最初の 5.6 秒がすべて失われると、5 回とも損失の区間に入り、経路が復旧しても失敗します。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
.f .burst{fill:var(--review-danger);opacity:.12}
</style>
<svg class="f" viewBox="0 0 720 232" width="100%" role="img" aria-label="1 pair の送信時刻を develop、初版、現在で比べた時間軸">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<rect class="burst" x="100" y="24" width="425.6" height="160"/>
<text x="108" y="18">例: 最初の 5.6 秒はすべて損失</text>
<text x="8" y="54">develop</text><text x="8" y="69">5 回</text><path class="same" d="M100 56H217.8" marker-end="url(#m1)"/><path style="stroke:var(--review-danger);stroke-width:2" d="M100.0 47V65"/><path style="stroke:var(--review-danger);stroke-width:2" d="M103.8 47V65"/><path style="stroke:var(--review-danger);stroke-width:2" d="M111.4 47V65"/><path style="stroke:var(--review-danger);stroke-width:2" d="M126.6 47V65"/><path style="stroke:var(--review-danger);stroke-width:2" d="M157.0 47V65"/><text x="224" y="60">1.55 s で失敗</text>
<text x="8" y="108">初版</text><text x="8" y="123">5 回</text><path class="same" d="M100 110H670.0" marker-end="url(#m1)"/><path style="stroke:var(--review-danger);stroke-width:2" d="M100.0 101V119"/><path style="stroke:var(--review-danger);stroke-width:2" d="M138.0 101V119"/><path style="stroke:var(--review-danger);stroke-width:2" d="M214.0 101V119"/><path style="stroke:var(--review-danger);stroke-width:2" d="M366.0 101V119"/><path style="stroke:var(--review-danger);stroke-width:2" d="M518.0 101V119"/><text x="600" y="96">7.5 s で失敗</text>
<text x="8" y="162">現在</text><text x="8" y="177">200 ms ごと</text><path class="same" d="M100 164H670.0" marker-end="url(#m1)"/><path class="added" d="M100.0 155V173"/><path class="added" d="M115.2 155V173"/><path class="added" d="M130.4 155V173"/><path class="added" d="M145.6 155V173"/><path class="added" d="M160.8 155V173"/><path class="added" d="M176.0 155V173"/><path class="added" d="M191.2 155V173"/><path class="added" d="M206.4 155V173"/><path class="added" d="M221.6 155V173"/><path class="added" d="M236.8 155V173"/><path class="added" d="M252.0 155V173"/><path class="added" d="M267.2 155V173"/><path class="added" d="M282.4 155V173"/><path class="added" d="M297.6 155V173"/><path class="added" d="M312.8 155V173"/><path class="added" d="M328.0 155V173"/><path class="added" d="M343.2 155V173"/><path class="added" d="M358.4 155V173"/><path class="added" d="M373.6 155V173"/><path class="added" d="M388.8 155V173"/><path class="added" d="M404.0 155V173"/><path class="added" d="M419.2 155V173"/><path class="added" d="M434.4 155V173"/><path class="added" d="M449.6 155V173"/><path class="added" d="M464.8 155V173"/><path class="added" d="M480.0 155V173"/><path class="added" d="M495.2 155V173"/><path class="added" d="M510.4 155V173"/><path class="added" d="M525.6 155V173"/><path class="added" d="M540.8 155V173"/><path class="added" d="M556.0 155V173"/><path class="added" d="M571.2 155V173"/><path class="added" d="M586.4 155V173"/><path class="added" d="M601.6 155V173"/><path class="added" d="M616.8 155V173"/><path class="added" d="M632.0 155V173"/><path class="added" d="M647.2 155V173"/><path class="added" d="M662.4 155V173"/><text x="600" y="150">損失が終わると届く</text>
<text x="96" y="206">0</text><text x="172" y="206">1</text><text x="248" y="206">2</text><text x="324" y="206">3</text><text x="400" y="206">4</text><text x="476" y="206">5</text><text x="552" y="206">6</text><text x="628" y="206">7</text><text x="654" y="206">秒</text>
<text x="8" y="226">縦線 = 1 回の送信。赤 = 以前の送信、緑 = 現在の送信、赤い面 = 損失の区間</text>
</svg>

固定間隔なら、経路が開いてから長くても 1 間隔ほどで次の check が届きます。既定値、仮想時計での比較です(チケットの記録、比較元は初版の `5df18d470`)。

| 条件 | 初版 | 現在 |
| --- | ---: | ---: |
| 初期損失 1.6 秒: 損失が終わってから接続まで | 1,920 ms | 20 ms |
| 初期損失 5.6 秒 / 7 秒 | 失敗 | 20 ms |
| ランダム損失 30%、RTT 100 ms: 接続までの p50 | 150 ms | 200 ms |
| 同上の p90 / p99 | 2,150 ms / 20 秒以内に接続せず | 650 / 1,790 ms |
| ランダム損失 50%、同上の p50 / p90 | 1,700 ms / 20 秒以内に接続せず | 600 / 1,800 ms |

30% 損失の p50 だけは 50 ms 遅くなりました。改善しているのは、時間がかかる側の接続です。

### 3.2 処理の流れ

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 270" width="100%" role="img" aria-label="通常の check と指名が送信される流れの Before と After">
<defs><marker id="m5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:3482" tabindex="0"><rect x="10" y="20" width="200" height="46" rx="6"/><text x="20" y="39">① checkTiming</text><text x="20" y="56">ice.ts:3482</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/connectivityCheck.ts:61" tabindex="0"><rect x="10" y="110" width="200" height="46" rx="6"/><text x="20" y="129">② 間隔と期限を決める</text><text x="20" y="146">connectivityCheck.ts:61</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:157" tabindex="0"><rect x="270" y="20" width="200" height="46" rx="6"/><text x="280" y="39">③ PairCheck.send</text><text x="280" y="56">pairCheck.ts:157</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:164" tabindex="0"><rect x="510" y="20" width="200" height="46" rx="6"/><text x="520" y="39">④ PairCheck.request</text><text x="520" y="56">pairCheck.ts:164</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:3502" tabindex="0"><rect x="270" y="110" width="200" height="46" rx="6"/><text x="280" y="129">⑤ 指名の設定</text><text x="280" y="146">ice.ts:3502</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/stun/transaction.ts:331" tabindex="0"><rect x="510" y="110" width="200" height="46" rx="6"/><text x="520" y="129">⑥ Transaction.retry</text><text x="520" y="146">transaction.ts:331</text></g>
<path class="added" d="M110 66V110" marker-end="url(#m5)"/>
<path class="added" d="M210 43H270" marker-end="url(#m5)"/>
<path class="added" d="M470 43H510" marker-end="url(#m5)"/>
<path class="added" d="M210 62L270 118" marker-end="url(#m5)"/>
<path class="added" d="M470 133H510" marker-end="url(#m5)"/>
<path class="added" d="M430 20V8H310V20" marker-end="url(#m5)"/>
<text x="478" y="12">200 ms ごとに新しい request</text>
<path class="removed" d="M110 156V196H610V156" marker-end="url(#m5)"/>
<text x="150" y="214">通常の check も同じ request を倍々の間隔で再送(削除)</text>
<path class="same" d="M10 244H34"/><text x="40" y="248">変わらない</text>
<path class="removed" d="M150 244H174"/><text x="180" y="248">消えた経路</text>
<path class="added" d="M290 244H314"/><text x="320" y="248">足した経路</text>
</svg>

① `checkTiming` は、checklist の Waiting と In-Progress の pair 数を数え、利用者の設定と一緒に②へ渡します。送信のたびに呼ばれるので、確認が済んだ pair が増えると間隔も縮みます。[packages/ice/src/ice.ts:3482](review-diff:packages/ice/src/ice.ts:3482)

② 間隔は `max(200 ms, 20 ms × 確認中の pair 数)` です。pair が 100 個なら 2 秒間隔になり、checklist 全体の繰り返しは毎秒約 50 回に収まります。期限の 7.5 秒は pair 数や RTT で変わりません。TCP は従来どおり 1 回送って 3 秒待ちます。[packages/ice/src/connectivityCheck.ts:61](review-diff:packages/ice/src/connectivityCheck.ts:61)

③ `send` は check を 1 つ送り、次の送信を予約します。次の request は送る直前に組み立て直すので、USE-CANDIDATE と ICE の role は、その時点の状態に合います。[packages/ice/src/pairCheck.ts:157](review-diff:packages/ice/src/pairCheck.ts:157)

④ 各 request は独立したトランザクションで、再送しません。応答がどの送信に対するものか分かるため、RTT を常に正確に測れます。先に送った request も check が終わるまで応答を受け付けるので、RTT が 200 ms より長い経路でも接続できます。[packages/ice/src/pairCheck.ts:164](review-diff:packages/ice/src/pairCheck.ts:164)

⑤ 指名だけは別の扱いです。相手に複数の指名と見せないため、1 つのトランザクションのまま同じ request を繰り返します。3 トランザクションで諦める規則は変えていません。[packages/ice/src/ice.ts:3502](review-diff:packages/ice/src/ice.ts:3502)

⑥ `retransmitInterval` を渡すと、`responseTimeout` を全体の期限として一定間隔で送り直します。渡さなければ従来の倍々の再送なので、gathering、TURN、consent の動きは変わりません。[packages/ice/src/stun/transaction.ts:331](review-diff:packages/ice/src/stun/transaction.ts:331)

### 3.3 libwebrtc、pion との比較

| | 送信間隔 | 失敗まで |
| --- | --- | --- |
| werift(現在) | pair ごとに 200 ms。checklist 全体の繰り返しは約 20 ms に 1 回まで | 7.5 秒 |
| libwebrtc | 接続が弱いあいだ、channel 全体で 48 ms に 1 回 | 15 秒 |
| pion/ice | pair ごとに 200 ms | 8 回送った後、約 1.6 秒 |

libwebrtc(`525b2f448`)と pion/ice(`e406bd55a`)の値は、ソースを読んで得たもので、実測ではありません。

**確認方法:** 既定の送信時刻と失敗時刻は [packages/ice/tests/ice/connectivity-check-timing.test.ts:114](review-file:packages/ice/tests/ice/connectivity-check-timing.test.ts:114)、間隔・期限・pair 数・RTT・損失・中断の組み合わせは [packages/ice/tests/pbt/checkTiming/checkTimingProperty.test.ts:156](review-file:packages/ice/tests/pbt/checkTiming/checkTimingProperty.test.ts:156)、遅延 answer や損失バーストの再現は [packages/ice/tests/ice/connectivity-check-scenarios.test.ts](review-file:packages/ice/tests/ice/connectivity-check-scenarios.test.ts) です。

**差分の読み順:** ② → ① → ③ → ④ → ⑤ → ⑥。

## 4. In-Progress の pair に triggered check を実装した

**結論:** 相手の check を受けたら、次の定期送信を待たずに新しい check を送ります。

相手の check が届いたことは、相手側の NAT が開いた合図です。develop は In-Progress の pair ではこの合図を使わず、送信が尽きた後なら失敗を待つだけでした。固定間隔でも最大 1 間隔(200 ms、pair が多いとそれ以上)待つので、合図を受けた時点で送ります。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 200" width="100%" role="img" aria-label="相手の check を受けたときの Before と After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:3931" tabindex="0"><rect x="10" y="70" width="190" height="46" rx="6"/><text x="20" y="89">① 相手の check を受信</text><text x="20" y="106">ice.ts:3931</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:123" tabindex="0"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">② PairCheck.trigger</text><text x="275" y="56">pairCheck.ts:123</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:144" tabindex="0"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">③ 新しい request</text><text x="530" y="56">pairCheck.ts:144</text></g>
<g class="box"><rect x="265" y="130" width="190" height="46" rx="6"/><text x="275" y="149">次の再送を待つ</text><text x="275" y="166">0.75 s で送信終了</text></g>
<path class="added" d="M200 80L265 50" marker-end="url(#m2)"/>
<path class="added" d="M455 43H520" marker-end="url(#m2)"/>
<path class="removed" d="M200 106L265 146" marker-end="url(#m2)"/>
<text x="470" y="100">先に送った request の応答も受ける</text>
<text x="10" y="194">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① live と provisional の両方で、pair が In-Progress なら `pair.triggerCheck` を呼びます。[packages/ice/src/ice.ts:3931](review-diff:packages/ice/src/ice.ts:3931)、[packages/ice/src/provisional.ts:713](review-diff:packages/ice/src/provisional.ts:713)

② 連続する trigger は間隔を空けます(20 ms から倍々、上限は定期送信の間隔)。trigger のたびに期限は 7.5 秒延びますが、最初の 7.5 秒を過ぎたら新しい trigger は受けません。相手の check だけが届き続ける pair も、15 秒以内に失敗します。TCP は対象外です。[packages/ice/src/pairCheck.ts:123](review-diff:packages/ice/src/pairCheck.ts:123)

③ 予約済みの定期送信を置き換えて、すぐに次の request を送ります。初版は、旧トランザクションの再送だけを止める専用の仕組み(`stopRetransmissions`)と、再送時に RTT を記録しない規則を必要としました。1 送信 = 1 トランザクションになり、どちらも不要になったので削除しました。[packages/ice/src/pairCheck.ts:144](review-diff:packages/ice/src/pairCheck.ts:144)

**実測**(実ソケット、offerer 側に NAT フィルタ、answer 適用から DataChannel が開くまで、3 回の中央値。develop と初版は 12 月 22 日、現在は 12 月 24 日の記録):

| answer の適用時刻 | develop | 初版 | 現在 |
| ---: | ---: | ---: | ---: |
| 100 ms | 68 ms | 39 ms | 51 ms |
| 1,000 ms | 2,510 ms | 29 ms | 46 ms |
| 1,600 ms | 29 ms | 28 ms | 30 ms |
| 7,000 ms | 28 ms | 28 ms | 30 ms |

この条件では、初版の時点で triggered check が効いていたので、固定間隔による改善はありません。固定間隔の効果は章 3.1 の損失がある条件で出ます。

**確認方法:** [packages/ice/tests/ice/triggered-check.test.ts:37](review-file:packages/ice/tests/ice/triggered-check.test.ts:37) と [packages/ice/tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts](review-file:packages/ice/tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts)。

**差分の読み順:** [ice.ts の呼び出し](review-diff:packages/ice/src/ice.ts:3235) → [provisional.ts の呼び出し](review-diff:packages/ice/src/provisional.ts:466) → [PairCheck.run](review-diff:packages/ice/src/pairCheck.ts:84)。

## 5. 付随して直した 3 件

### 5.1 閉じたソケットで check を繰り返す無限ループ

**結論:** 閉じた TURN allocation では check を始めず、ソケットだけが閉じた check は失敗にします。

ICE restart 中に届いた相手の `USE-CANDIDATE` が旧 allocation に残り、閉じたソケットで check が即時終了と再開を繰り返して、メモリを使い切っていました。不具合は develop にもありますが、triggered check で踏みやすくなりました。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 190" width="100%" role="img" aria-label="閉じたソケットの扱いの Before と After">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2041" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① early check を再生</text><text x="20" y="56">ice.ts:2041</text></g>
<g class="box"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">check を開始</text><text x="275" y="56">即 Cancelled</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:3290" tabindex="0"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">② pair を FAILED</text><text x="530" y="56">ice.ts:3290</text></g>
<path class="same" d="M200 43H265" marker-end="url(#m3)"/>
<path class="added" d="M455 43H520" marker-end="url(#m3)"/>
<path class="removed" d="M360 66V100H290V66" marker-end="url(#m3)"/>
<text x="265" y="118">待たずに再開(削除)</text>
<path class="added" d="M105 66V140H265" marker-end="url(#m3)"/>
<text x="272" y="144">閉じたソケットなら check せず、アドレスだけ学ぶ</text>
<text x="10" y="180">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① 今の世代が使っていないソケットの early check は再生しません。今の相手世代の relay 宛てなら、相手のアドレスだけを学びます。[packages/ice/src/ice.ts:2041](review-diff:packages/ice/src/ice.ts:2041)

② 中断扱いは `signal.aborted` のときだけにしました。ICE-lite 向けの指名も同じ扱いです。[packages/ice/src/ice.ts:3290](review-diff:packages/ice/src/ice.ts:3290)、[packages/ice/src/ice.ts:3404](review-diff:packages/ice/src/ice.ts:3404)

**確認方法:** [packages/ice/tests/ice/turn-restart.test.ts:298](review-file:packages/ice/tests/ice/turn-restart.test.ts:298)。

### 5.2 応答のない指名が failover を止める

**結論:** 指名中の pair が書き込み不能で別の backup が書き込み可能なら、指名を中断して切り替えます。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 160" width="100%" role="img" aria-label="指名中の failover の Before と After">
<defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:4230" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① evaluateFailover</text><text x="20" y="56">ice.ts:4230</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4231" tabindex="0"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">② 指名を中断</text><text x="275" y="56">ice.ts:4231</text></g>
<g class="box"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">backup を指名</text><text x="530" y="56">selection.nominate</text></g>
<path class="added" d="M200 43H265" marker-end="url(#m4)"/>
<path class="added" d="M455 43H520" marker-end="url(#m4)"/>
<path class="removed" d="M105 66V100H265" marker-end="url(#m4)"/>
<text x="272" y="104">指名中なら何もせず終了(削除)</text>
<text x="10" y="148">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① 「指名中なら戻る」という早期 return を外しました。[packages/ice/src/ice.ts:4230](review-diff:packages/ice/src/ice.ts:4230)

② 切替先がない、切替先が指名中の pair と同じ、指名中の pair がまだ書き込み可能、のいずれかなら指名を続けます。[packages/ice/src/ice.ts:4231](review-diff:packages/ice/src/ice.ts:4231)、[packages/ice/src/nomination/selectionReplacement.ts:452](review-diff:packages/ice/src/nomination/selectionReplacement.ts:452)

**確認方法:** [packages/ice/tests/ice/failover.test.ts](review-diff:packages/ice/tests/ice/failover.test.ts) と `failoverMatrix` PBT。

### 5.3 負荷がかかると失敗するテスト

**結論:** 製品ではなくテストの待ち条件が誤っていました。「pair がちょうど 2 個」ではなく「両方の経路が成功した」ことを待ちます。

ICE restart の前に相手が経路 A、B、A の順に指名し直し、最後の A が選ばれることを確かめるテストです。固定間隔への変更を検証する全体実行で 1 回失敗しました。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 720 214" width="100%" role="img" aria-label="テストの待ち条件の Before と After">
<defs><marker id="m6" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="60" width="200" height="46" rx="6"/><text x="20" y="79">b の check</text><text x="20" y="96">経路 A と経路 B</text></g>
<g class="box"><rect x="260" y="20" width="200" height="46" rx="6"/><text x="270" y="39">期待した pair</text><text x="270" y="56">A と B の 2 個</text></g>
<g class="box"><rect x="260" y="110" width="200" height="46" rx="6"/><text x="270" y="129">追加の pair</text><text x="270" y="146">a の別ソケットに到着</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:339" tabindex="0"><rect x="510" y="20" width="200" height="46" rx="6"/><text x="520" y="39">① 両経路の成功を待つ</text><text x="520" y="56">テストの待ち条件</text></g>
<g class="box"><rect x="510" y="110" width="200" height="46" rx="6"/><text x="520" y="129">pair 数が 2 か</text><text x="520" y="146">3 個なので時間切れ</text></g>
<path class="same" d="M210 74L260 48" marker-end="url(#m6)"/>
<path class="same" d="M210 94L260 128" marker-end="url(#m6)"/>
<path class="added" d="M460 43H510" marker-end="url(#m6)"/>
<path class="removed" d="M460 133H510" marker-end="url(#m6)"/>
<path class="same" d="M10 190H34"/><text x="40" y="194">変わらない</text>
<path class="removed" d="M150 190H174"/><text x="180" y="194">消えた待ち条件</text>
<path class="added" d="M310 190H334"/><text x="340" y="194">足した待ち条件</text>
</svg>

① 負荷が高いと、相手の check が a の別のソケットにも届き、pair が 3 個になることがあります。経路の選択は正しいのに、テストは 2 個になるのを待ち続けて時間切れになっていました。いまは pair の数を問わず、両方の経路に成功した pair があることを待ちます。「最後に指名された A を選ぶ」という検証は変えていません。[packages/ice/tests/ice/restart-early-checks.test.ts:339](review-diff:packages/ice/tests/ice/restart-early-checks.test.ts:339)

同じ高負荷をかけた結果です。固定間隔にする前のコードでも失敗していたので、この変更が原因ではありません。

| コード | 失敗した回数 |
| --- | ---: |
| 固定間隔にする前(`5df18d470`) | 72 回中 19 回 |
| 固定間隔、待ち条件は元のまま | 72 回中 13 回 |
| 固定間隔、待ち条件を修正 | 96 回中 0 回 |

## 6. 設定項目、公開 API、replay cache

**結論:** 設定は「間隔」と「期限」の 2 つになりました。SPED の replay cache の保持期間は 90 秒です。

| | 初版 | 現在 |
| --- | --- | --- |
| ice の設定 | `connectivityCheckRto` | `connectivityCheckTiming` |
| webrtc の設定 | `iceConnectivityCheckRto` | `iceConnectivityCheckTiming` |
| 項目 | `initialMs` / `maxMs` / `retransmissions` | `intervalMs`(既定 200)/ `timeoutMs`(既定 7500)。どちらも上限 60 秒 |
| トランザクションの設定 | `maxResponseTimeout` / `stopRetransmissions` | `retransmitInterval` |
| ice から公開するもの | 計算用の関数と定数も公開 | `ConnectivityCheckTimingOptions` 型だけ |
| replay cache の保持 | 約 224 日 | 90 秒 |

置き換えた設定はどれも未リリースなので、利用者の移行は不要です。

- 設定の定義: [packages/ice/src/iceBase.ts:644](review-diff:packages/ice/src/iceBase.ts:644)
- `PeerConfig` から ice への受け渡し: [packages/webrtc/src/api/peerConfig.ts:304](review-diff:packages/webrtc/src/api/peerConfig.ts:304) → [packages/webrtc/src/secureTransportManager.ts:258](review-diff:packages/webrtc/src/secureTransportManager.ts:258)
- 公開範囲: [packages/ice/src/index.ts:4](review-diff:packages/ice/src/index.ts:4)

**保持期間を 90 秒にできた理由:** replay cache は、同じ request が繰り返されたときに同じ応答を返すためのものです。いま同じ request を繰り返すのは指名だけで、設定できる最長の期限は 60 秒です。これに 30 秒の余裕を足しました。相手の設定は受信側から分からないため、自分の設定からは計算しません。件数の上限は従来どおり 32 件です。[packages/ice/src/connectivityCheck.ts:89](review-diff:packages/ice/src/connectivityCheck.ts:89)

**確認方法:** [packages/ice/tests/sped/response-cache-lifetime.test.ts](review-file:packages/ice/tests/sped/response-cache-lifetime.test.ts)。

## 7. 具体例: offerer が NAT の背後で、answer の適用が 1 秒遅れる

1. answerer が先に check を送ります。offerer の NAT は、offerer がまだ送っていない宛先なので落とします。
2. answerer は 200 ms ごとに新しい check を送り続け、pair は In-Progress のままです(章 3)。develop では 0.75 秒で送信が尽きていました。
3. offerer が 1 秒後に answer を適用して check を送ります。これで NAT が開き、check は answerer に届きます。
4. answerer は `triggerCheck` で、定期送信を待たずに check を送ります(章 4)。この合図を逃しても、200 ms 以内に次の定期送信があります。
5. 双方の pair が成功します。実測では answer の適用から約 46 ms で DataChannel が開きます。

## 8. 判断理由

| 判断 | 採用しなかった案と理由 |
| --- | --- |
| 固定間隔で送る | RFC 8445 の倍々の再送。損失の後に次の送信まで最大 2 秒空く |
| 間隔を 200 ms にし、pair 数に応じて延ばす | pair 数を見ない固定値。pair が 100 個なら毎秒 500 回の送信になる |
| 通常の check は毎回新しいトランザクションにする | 同じ request の再送。どの送信への応答か分からず、RTT を測れない |
| 指名は 1 トランザクションで繰り返す | 毎回新しい指名。相手に複数の指名と見え、3 回で諦める規則も変わる |
| 指名にも同じ間隔と期限を使う | 指名専用の短い期限。応答が失われても相手は経路を選択済みの可能性があり、別の pair へ移ると両端の選択が食い違う |
| `RETRY_RTO` / `RETRY_MAX` は変えない | gathering、TURN、ice-server が共用している |
| replay cache の保持期間は固定値 | 受信側の設定から計算する値。相手の設定は独立している |

詳細は [docs/design/connectivity-check-timing.md](review-file:docs/design/connectivity-check-timing.md) にあります。

## 9. レビュアーが確認すべき点・リスク

**挙動の互換性**(変更内容は [changelog.md:25](review-diff:changelog.md:25))

| 状況 | develop | 本変更 |
| --- | ---: | ---: |
| 到達できない UDP pair 1 つ(低負荷・低 RTT) | 1.55 s | 7.5 s |
| regular nomination の応答が全損 | 4.65 s | 22.5 s |
| 最初の指名だけ全損 | 1.55 s | 7.5 s |
| 受理済み provisional 経路の再 check が失敗 | 1.55 s | 7.5 s(相手の check が届き続けると最大 15 s) |
| 復旧した代替経路の再発見(失敗する check の開始から) | 17.55 s | 23.5 s |
| 応答しない pair 1 つへの送信数 | 5 回 | 38 回 |

秒数が延びる原因と仕組みは章 9.1 で説明します。

- **RFC との差:** 200 ms は、RFC 8445 §14.3 が求める最小 500 ms を意図して下回ります。ネットワークを守る「checklist 全体の送信頻度の上限」は、pair 数に応じて間隔を延ばすことで守ります。
- **通信量:** 応答しない pair には、1 つあたり毎秒約 5 個の小さな datagram を送ります。
- `incomingCheckTimeout: 0` の利用者は、失敗の通知がそのまま遅くなります。指名の失敗は grace を待たずに `connect()` が reject します。
- TURN 経由の UDP check にも新しい間隔と期限が適用されます。

**公開 API**

- 追加: `connectivityCheckTiming`、`iceConnectivityCheckTiming`、`TransactionRequestOptions.retransmitInterval`、`ConnectivityCheckTimingOptions` 型。
- 不正な値(0 以下や有限でない数)は既定値になり、60 秒を超える値は 60 秒に丸めます。エラーにはしません。

**テストの範囲の変化**

- develop の倍々の送信は設定で再現できなくなりました。S2(両側 NAT + 損失)と S4(0.8 秒の損失)が「develop では失敗する」ことを確かめるテストは削除し、実測の記録だけを設計文書に残しています。S1、S3、S4(2 秒と 4 秒)は、期限を 1.55 秒にした対照テストに置き換えました。

**残る不確実性**

- 12 月 22 日の `pbt:deep` で、`ipAddress` のシャードが終了コード 1 になることがありました。原因は未特定です。12 月 24 日の実行では失敗の記録はありません。
- 固定間隔への変更について、チケットの「確認レビューで承認されている」は未記入です。

### 9.1 待ち時間が延びる原因とメカニズム

**結論:** 原因はすべて同じで、「応答がない」と判断するまでの期限を 1.55 秒から 7.5 秒に延ばしたことです。状況ごとの差は、**その期限を何回続けて待つか**で決まります。送信を固定間隔にしたことは、待ち時間を延ばしていません。

応答がないとき、経路が使えないのか、遅れているだけなのかは区別できません。長く待てば遅い経路を救えますが、本当に使えない経路を見切るのも遅くなります。表の秒数はその代償です。

<style>
.f text{font:12px var(--review-mono);fill:currentColor}
.f .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.f .same{stroke:var(--review-muted);fill:none}
.f .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.f .added{stroke:var(--review-success);stroke-width:2;fill:none}
.f .new rect{stroke:var(--review-success);stroke-width:2}
.f [data-review-link]{cursor:pointer}
.f [data-review-link]:hover rect,.f [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="f" viewBox="0 0 740 330" width="100%" role="img" aria-label="5 つの状況の待ち時間の内訳を develop と本変更で比べた時間軸">
<defs><marker id="m7" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<text x="8" y="40">1 到達できない pair</text>
<path class="removed" d="M200 24H231" marker-end="url(#m7)"/>
<text x="237" y="28">1.55 s</text>
<path class="added" d="M200 46H350" marker-end="url(#m7)"/>
<text x="356" y="50">7.5 s</text>
<text x="8" y="94">2 指名の応答が全損</text>
<path class="removed" d="M200 78H231" marker-end="url(#m7)"/>
<path class="removed" d="M231 78H262" marker-end="url(#m7)"/>
<path class="removed" d="M262 78H293" marker-end="url(#m7)"/>
<text x="299" y="82">4.65 s</text>
<path class="added" d="M200 100H350" marker-end="url(#m7)"/>
<path class="added" d="M350 100H500" marker-end="url(#m7)"/>
<path class="added" d="M500 100H650" marker-end="url(#m7)"/>
<text x="656" y="104">22.5 s</text>
<text x="8" y="148">3 最初の指名だけ全損</text>
<path class="removed" d="M200 132H231" marker-end="url(#m7)"/>
<text x="237" y="136">1.55 s</text>
<path class="added" d="M200 154H350" marker-end="url(#m7)"/>
<text x="356" y="158">7.5 s</text>
<text x="8" y="202">4 provisional の再 check</text>
<path class="removed" d="M200 186H231" marker-end="url(#m7)"/>
<text x="237" y="190">1.55 s</text>
<path class="added" d="M200 208H350" marker-end="url(#m7)"/>
<path class="added" d="M350 208H500" marker-end="url(#m7)"/>
<text x="506" y="212">7.5〜15 s</text>
<text x="8" y="256">5 代替経路の再発見</text>
<path class="removed" d="M200 240H231" marker-end="url(#m7)"/>
<path class="same" d="M231 240H551" marker-end="url(#m7)"/>
<text x="557" y="244">17.55 s</text>
<path class="added" d="M200 262H350" marker-end="url(#m7)"/>
<path class="same" d="M350 262H670" marker-end="url(#m7)"/>
<text x="676" y="266">23.5 s</text>
<text x="196" y="292">0</text>
<text x="296" y="292">5</text>
<text x="396" y="292">10</text>
<text x="496" y="292">15</text>
<text x="596" y="292">20</text>
<text x="620" y="292">秒</text>
<path class="removed" d="M8 314H36"/><text x="42" y="318">develop の check 1 回</text>
<path class="added" d="M230 314H258"/><text x="264" y="318">本変更の check 1 回</text>
<path class="same" d="M440 314H468"/><text x="474" y="318">再試行までの待ち(16 秒)</text>
</svg>

矢印 1 本が、期限いっぱい応答を待つ 1 回分です。4 の 2 本目は、相手の check で期限が延びた場合の最大です。

| 状況 | develop の内訳 | 本変更の内訳 | 延びた時間 |
| --- | --- | --- | ---: |
| 1. 到達できない pair | 1.55 | 7.5 | 約 6 秒 |
| 2. regular nomination の応答が全損 | 1.55 × 3 回 | 7.5 × 3 回 | 約 18 秒 |
| 3. 最初の指名だけ全損 | 1.55 × 1 回 | 7.5 × 1 回 | 約 6 秒 |
| 4. provisional 経路の再 check が失敗 | 1.55 | 7.5(期限の延長で最大 15) | 約 6〜13 秒 |
| 5. 代替経路の再発見 | 1.55 + 16 | 7.5 + 16 | 約 6 秒 |

2 から 4 は `iceNomination: "regular"` を指定したときだけの話です。既定の `"semi-aggressive"` に関係するのは 1 と 5 です。

#### 1. 到達できない pair

develop の 1.55 秒は、応答待ちの 50 + 100 + 200 + 400 + 800 ms の合計です。いまは 200 ms ごとに送り続け、最初の送信から 7.5 秒で失敗にします。[packages/ice/src/pairCheck.ts:113](review-diff:packages/ice/src/pairCheck.ts:113)

接続全体への影響は限られます。別の pair が成功すれば、既定の方式ではその pair をすぐ使い、`"regular"` でも優先度の高い pair を待つのは既定で 300 ms までです。全 pair が失敗しても、既定では `connect()` の開始から 30 秒は相手の check を待つので、reject の時刻は変わりません。早い失敗通知を期待する `incomingCheckTimeout: 0` の利用者には、延びた分がそのまま出ます。

#### 2. regular nomination の応答が全損

pair の確認は済み、「この経路を使う」という指名(USE-CANDIDATE)の応答だけが届かない状況です。送った側からは、次の 2 つを区別できません。

- 指名が相手に届いていない
- 相手は指名を受け取って経路を選び、応答だけが失われた

後者のときに別の pair を指名すると、両端が違う経路を選びます。そのため同じ pair への指名を 3 回まで繰り返し、すべて無応答なら諦めます。3 回は並行ではなく順番に行うので、延びた約 6 秒が 3 倍になります。回数は develop から変えていません。[packages/ice/src/nomination/regularNomination.ts:344](review-file:packages/ice/src/nomination/regularNomination.ts:344)

#### 3. 最初の指名だけ全損

2 と同じ仕組みで、1 回目の期限が切れた後、2 回目の指名がすぐ成功する場合です。待つのは 1 回分だけです。

ここでの「全損」は、1 回目の指名で繰り返し送った分の応答が**すべて**失われることです。応答が 1 個失われただけなら、200 ms 後の送り直しで続きます。

#### 4. 受理済み provisional 経路の再 check が失敗

ICE restart の途中(pranswer の段階)で相手が経路を受理していると、final answer の後に同じ経路をもう一度 check します。ほかの pair が成功していても、2 と同じ理由で切り替えず、この check の結果が出るまで待ちます。失敗すれば、30 秒の猶予を待たずに reject します。[packages/ice/src/nomination/regularNomination.ts:88](review-file:packages/ice/src/nomination/regularNomination.ts:88)

最大 15 秒になるのは、相手の check がこちらに届き続ける場合です。届くたびに check を送り直し、期限をその時点から 7.5 秒に延ばします(章 4)。延長できるのは最初の 7.5 秒間だけなので、7.5 + 7.5 で 15 秒が上限です。実ソケットのテストでは約 12.5 秒でした。[packages/ice/src/pairCheck.ts:131](review-diff:packages/ice/src/pairCheck.ts:131)

#### 5. 復旧した代替経路の再発見

いまの経路より優先度の高い pair が失敗すると、1、2、4、8、16 秒と待ちを延ばしながら check し直します。表の値は「失敗する check の開始」から「16 秒待った後の次の check」までで、16 秒の待ちは変わらず、手前の check だけが延びました。[packages/ice/src/nomination/selectionReplacement.ts:17](review-file:packages/ice/src/nomination/selectionReplacement.ts:17)

ただし、**経路が復旧した時点から数えると、最悪の場合でも遅くなっていません**。以下は送信時刻からの計算で、実測ではありません。

| 復旧した時点 | develop | 本変更 |
| --- | --- | --- |
| check の途中 | 0.75 秒までの送信に間に合えば見つかる | 7.4 秒までなら、次の送信(200 ms 以内)で見つかる |
| 最後の送信の直後(最悪) | 残り 0.8 + 16 = 約 16.8 秒後 | 残り 0.1 + 16 = 約 16.1 秒後 |

#### 短くしたい場合

`iceConnectivityCheckTiming.timeoutMs` を小さくすると、5 つとも check の部分が比例して短くなります。その代わり、応答がその期限より遅い経路や、期限より長い損失には耐えられなくなります。

**確認方法:** 2 から 4 の時間は、実ソケットのテスト [packages/ice/tests/ice/nomination.test.ts:598](review-file:packages/ice/tests/ice/nomination.test.ts:598) が確かめています。

## 10. 検証結果

この解説の更新では、テストもビルドも実行していません。以下はチケットの検証記録(2026-12-24、`5df18d470` + 固定間隔への変更)の転記です。

| 検証 | 結果 |
| --- | --- |
| ice の `npm test` 相当 | 連続 2 回とも 4,079 件成功、15 件スキップ、失敗 0 件 |
| ice の `pbt:deep`(全 15 スイート) | `checkTiming` 以外は失敗 0 件。`checkTiming` は 5,000 seed 中 3 件失敗し、応答と次の送信が同じミリ秒に重なる場合をテスト側のモデルが扱っていなかった。モデルの修正後は 32,000 seed で失敗 0 件 |
| webrtc の `npm test` | 7,432 件成功、218 件スキップ |
| `npm run type`、`sans-io:check`、`test:sans-io`、`test:types --workspace import-test` | 成功 |
| Chrome E2E | 94 件 + DTLS 43 件成功 |
| Firefox E2E | 85 件成功、9 件スキップ([実行記録](review-file:e2e/firefox-runs/20261224T045604Z-5df18d470-dirty.json)) |

この変更では `npm run wpt`、`examples:e2e`、`doc:check` と、変更していない common / dtls / sctp / rtp / ice-server のテストを実行していません。`doc:check` の代わりに `npm run doc` を 2 回実行し、出力が一致することを確かめています。
