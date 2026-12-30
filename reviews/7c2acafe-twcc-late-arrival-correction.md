---
ide:
  viewer: review-document
  version: 1
  title: "TWCC: 遅着 packet の未受信報告を訂正する (#1001)"
  dock: right
  baseCommit: "a0573c73377dcabb0a7392d1dbf4929941946a03"
  lineBase:
    ".": "c5cde81a1cc02f10b6867ab263113ccab4207e35"
---
# TWCC: 遅れて届いた packet の「未受信」報告を訂正する (#1001)

## 概要

受信側の TWCC feedback で「未受信」と報告した packet が後から届いた場合に、「受信」として **1 回だけ** 報告し直すようにしました。対象は直近 256 個の報告済み transport sequence number です。訂正をそのまま推定器に渡すと帯域が実際より大幅に低く出るため、送信側の 2 つの推定器も合わせて変えています。

差分の大半は送信側です。受信側の変更は小さく、レビューの重点は 3 章 (`lightweight`) と 4 章 (GCC) にあります。この差分は n0rt0nthec4t さんの #1001 を、#1012 の変更が入った `develop` (`a0573c733`) に合わせて拡張したものです。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/media/twcc.acceptance.test.ts:47](review-file:packages/webrtc/tests/media/twcc.acceptance.test.ts:47) の 5 件です。

| テスト | 確認すること |
|---|---|
| [目的](review-file:packages/webrtc/tests/media/twcc.acceptance.test.ts:52) | 実接続の 2 ピアで RTP を 1 個だけ遅らせると、送信側に「未受信」の後に「受信」が 1 回だけ届き、通常の報告は隙間も重複もなく続く |
| [推定値 (lightweight) × 2 条件](review-file:packages/webrtc/tests/media/twcc.acceptance.test.ts:112) | 1% の packet が遅れて訂正されても、公開値が実レートの 0.8〜1.1 倍に収まる (feedback 損失なし / 30% 損失) |
| [推定値 (lightweight) 大きなフレーム](review-file:packages/webrtc/tests/media/twcc.acceptance.test.ts:155) | 15 fps × 150 packet で feedback の 30% を失っても、0.9 倍を下回らない |
| [推定値 (GCC)](review-file:packages/webrtc/tests/media/twcc.acceptance.test.ts:174) | 開始直後の probe packet が 1 個遅れても、1 秒後の値が訂正なしの 0.8 倍以上 |

確認手順: `cd packages/webrtc && npx vitest run tests/media/twcc.acceptance.test.ts`（約 1.5 秒）。`develop` (`a0573c733`) では 5 件とも失敗します。実装を 8 か所、1 か所ずつ壊すと、すべていずれかの件が失敗しました（一覧はチケットの Acceptance test）。推定値の 4 件は模擬時計で動かします。GCC の件だけは、受信側も模擬です。

## 全体マップ

<style>
.map text{font:12px var(--review-mono);fill:currentColor}
.map .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.map .same{stroke:var(--review-muted);fill:none}
.map .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.map .added{stroke:var(--review-success);stroke-width:2;fill:none}
.map [data-review-link]{cursor:pointer}
.map [data-review-link]:hover rect,.map [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="map" viewBox="0 0 680 330" role="img" aria-label="変更の全体マップ">
<defs><marker id="map-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239" tabindex="0"><rect x="230" y="10" width="220" height="44" rx="6"/><text x="240" y="28">1章 ReceiverTWCC</text><text x="240" y="44">遅着を訂正して送る</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286" tabindex="0"><rect x="230" y="90" width="220" height="44" rx="6"/><text x="240" y="108">2章 TwccFeedbackAdapter</text><text x="240" y="124">late / correction を付ける</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118" tabindex="0"><rect x="60" y="180" width="240" height="44" rx="6"/><text x="70" y="198">3章 lightweight (既定)</text><text x="70" y="214">順に報告された分を測る</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580" tabindex="0"><rect x="380" y="180" width="240" height="44" rx="6"/><text x="390" y="198">4章 GCC</text><text x="390" y="214">訂正を遅延測定から外す</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:101" tabindex="0"><rect x="60" y="250" width="240" height="44" rx="6"/><text x="70" y="268">CumulativeResult</text><text x="70" y="284">欠落後は完結した単位</text></g>
<path class="added" d="M340 54V90" marker-end="url(#map-a)"/>
<path class="added" d="M290 134L200 180" marker-end="url(#map-a)"/>
<path class="added" d="M390 134L480 180" marker-end="url(#map-a)"/>
<path class="added" d="M180 224V250" marker-end="url(#map-a)"/>
<text x="350" y="77">RTCP feedback</text>
<g transform="translate(10 308)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

[packages/webrtc/src/media/receiver/receiverTwcc.ts:239](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239) → [packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286) → [packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118) / [packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580) → [packages/webrtc/src/media/sender/cumulativeResult.ts:101](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:101) の順につながります。

## 1. 受信側: 未受信と報告した番号の遅着を訂正する

**結論:** 未受信と報告した番号を覚え、その番号の遅着だけを 1 回通します。

<style>
.rx text{font:12px var(--review-mono);fill:currentColor}
.rx .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.rx .same{stroke:var(--review-muted);fill:none}
.rx .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.rx .added{stroke:var(--review-success);stroke-width:2;fill:none}
.rx [data-review-link]{cursor:pointer}
.rx [data-review-link]:hover rect,.rx [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="rx" viewBox="0 0 680 330" role="img" aria-label="受信側の変更前後">
<defs><marker id="rx-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239" tabindex="0"><rect x="230" y="10" width="230" height="44" rx="6"/><text x="240" y="28">① sendTWCC の選別</text><text x="240" y="44">:239</text></g>
<g class="box"><rect x="500" y="10" width="150" height="44" rx="6"/><text x="510" y="28">破棄</text><text x="510" y="44">重複・対象外</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271" tabindex="0"><rect x="230" y="90" width="230" height="44" rx="6"/><text x="240" y="108">② 訂正の区間分割</text><text x="240" y="124">:271</text></g>
<g class="box"><rect x="230" y="170" width="230" height="44" rx="6"/><text x="240" y="188">③ sendFeedbackWindow</text><text x="240" y="204">RTCP を送信</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:299" tabindex="0"><rect x="230" y="250" width="230" height="44" rx="6"/><text x="240" y="268">④ rememberMissing</text><text x="240" y="284">:299</text></g>
<path class="removed" d="M460 24H500" marker-end="url(#rx-a)"/>
<path class="same" d="M460 42H500" marker-end="url(#rx-a)"/>
<path class="same" d="M345 54V90" marker-end="url(#rx-a)"/>
<path class="added" d="M290 54V90" marker-end="url(#rx-a)"/>
<path class="same" d="M345 134V170" marker-end="url(#rx-a)"/>
<path class="same" d="M345 214V250" marker-end="url(#rx-a)"/>
<path class="added" d="M230 272H120V32H230" marker-end="url(#rx-a)"/>
<path class="added" d="M460 192H560V134" marker-end="url(#rx-a)"/>
<text x="120" y="77">未受信の番号の遅着</text>
<text x="10" y="160">欠番を参照</text>
<text x="510" y="129">cursor 維持</text>
<g transform="translate(10 308)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- **① 選別:** cursor より後ろの packet は `reportedMissing.delete(ext)` が成功した場合だけ残します。削除と判定が同じ操作なので、訂正は 1 番号につき 1 回です。[packages/webrtc/src/media/receiver/receiverTwcc.ts:239](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:239)
- **② 区間分割:** 訂正は番号が連続する区間ごとに 1 通です。間の番号を含めると、受信済みの packet が未受信に戻ります。約 8.19 秒を超える時刻差の分割は #1012 の仕組みを使います。[packages/webrtc/src/media/receiver/receiverTwcc.ts:271](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:271)
- **③ 送信:** 訂正の後は cursor も欠番の記録も更新しません。[packages/webrtc/src/media/receiver/receiverTwcc.ts:289](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:289)
- **④ 記録:** 通常の feedback のたびに、256 番号より古い欠番を捨てて今回の欠番を足します。[packages/webrtc/src/media/receiver/receiverTwcc.ts:299](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:299)
- **破棄条件:** SRTP の鍵が入れ替わったとき ([packages/webrtc/src/media/receiver/receiverTwcc.ts:196](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:196)) と `nextReportTsn` を代入したとき ([packages/webrtc/src/media/receiver/receiverTwcc.ts:157](review-diff:packages/webrtc/src/media/receiver/receiverTwcc.ts:157)) は記録を消します。旧鍵の欠番を新しい相手に報告しないためです。

**確認方法:** 周回、窓の境界、鍵の入れ替え、時刻差の分割の単体テスト ([packages/webrtc/tests/media/receiverTwcc.test.ts:91](review-diff:packages/webrtc/tests/media/receiverTwcc.test.ts:91)) と、各 packet の最終状態が実際の到着と一致することを見る PBT ([packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:274](review-diff:packages/webrtc/tests/pbt/receiver/receiverProperty.test.ts:274))。

## 2. 送信側の照合: 訂正を見分ける

**結論:** `TwccFeedbackAdapter` が各 packet に `late` と `correction` を付け、feedback の並びの情報を推定器に渡します。

<style>
.ad text{font:12px var(--review-mono);fill:currentColor}
.ad .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.ad .same{stroke:var(--review-muted);fill:none}
.ad .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.ad .added{stroke:var(--review-success);stroke-width:2;fill:none}
.ad [data-review-link]{cursor:pointer}
.ad [data-review-link]:hover rect,.ad [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="ad" viewBox="0 0 680 270" role="img" aria-label="送信側の照合の変更前後">
<defs><marker id="ad-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286" tabindex="0"><rect x="20" y="20" width="200" height="44" rx="6"/><text x="30" y="38">① onFeedback</text><text x="30" y="54">履歴と照合</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:333" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="270" y="38">② advanceOrder</text><text x="270" y="54">欠落と順序を追跡</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:390" tabindex="0"><rect x="260" y="110" width="200" height="44" rx="6"/><text x="270" y="128">③ sentBetween</text><text x="270" y="144">報告が欠けた packet</text></g>
<g class="box"><rect x="500" y="20" width="160" height="44" rx="6"/><text x="510" y="38">推定器</text><text x="510" y="54">3章・4章</text></g>
<path class="removed" d="M120 64V180H580V64" marker-end="url(#ad-a)"/>
<path class="added" d="M220 42H260" marker-end="url(#ad-a)"/>
<path class="added" d="M460 42H500" marker-end="url(#ad-a)"/>
<path class="added" d="M360 64V110" marker-end="url(#ad-a)"/>
<path class="added" d="M460 132H540V64" marker-end="url(#ad-a)"/>
<text x="130" y="198">packet だけを渡す (以前)</text>
<text x="370" y="92">欠落あり</text>
<g transform="translate(10 248)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- **① 照合:** 報告済みの番号以下なら `late`。未受信と報告済みか、並べ替えられていない feedback 内の `late` なら `correction` です。[packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:286)
- **② 順序の追跡:** 未受信の報告自体が失われると、訂正は通常の報告に見えます。`fbPktCount` の欠落があれば「未確定」とし、次の feedback が欠落なしに番号を飛ばした時点で訂正と判定します。[packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:333](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:333)
- **③ 欠けた区間:** 報告がない区間の packet は、送信記録の大きさと時刻を返します。[packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:390](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:390)

誤判定を避ける分岐が 2 つあります。番号だけが戻って報告が続く場合は受信側の数え直しとして扱います ([packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:309](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:309))。境界の損失を報告しない受信側 (werift 0.26 以前など) と分かった後は、番号の飛びを訂正とみなしません。

**確認方法:** [packages/webrtc/tests/media/twccFeedbackAdapter.test.ts:171](review-diff:packages/webrtc/tests/media/twccFeedbackAdapter.test.ts:171) から後のテスト。

## 3. `lightweight` 推定: 順に報告された分だけを測る

**結論:** 訂正は測定に入れません。feedback が欠けた後は、映像フレームなどの完結した単位だけを測ります。

<style>
.lw text{font:12px var(--review-mono);fill:currentColor}
.lw .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.lw .same{stroke:var(--review-muted);fill:none}
.lw .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.lw .added{stroke:var(--review-success);stroke-width:2;fill:none}
.lw [data-review-link]{cursor:pointer}
.lw [data-review-link]:hover rect,.lw [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="lw" viewBox="0 0 680 340" role="img" aria-label="lightweight 推定の変更前後">
<defs><marker id="lw-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118" tabindex="0"><rect x="20" y="20" width="190" height="44" rx="6"/><text x="30" y="38">① receiveTWCC</text><text x="30" y="54">late を除く</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:123" tabindex="0"><rect x="250" y="20" width="190" height="44" rx="6"/><text x="260" y="38">② 取り消し</text><text x="260" y="54">訂正と判明したら戻す</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:220" tabindex="0"><rect x="480" y="20" width="180" height="44" rx="6"/><text x="490" y="38">③ CumulativeResult</text><text x="490" y="54">完結した単位</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:178" tabindex="0"><rect x="480" y="120" width="180" height="44" rx="6"/><text x="490" y="138">④ publishBitrate</text><text x="490" y="154">100ms と 20 packet</text></g>
<g class="box"><rect x="480" y="220" width="180" height="44" rx="6"/><text x="490" y="238">availableBitrate</text><text x="490" y="254">公開値</text></g>
<path class="removed" d="M115 64V242H480" marker-end="url(#lw-a)"/>
<path class="added" d="M210 42H250" marker-end="url(#lw-a)"/>
<path class="added" d="M440 42H480" marker-end="url(#lw-a)"/>
<path class="added" d="M570 64V120" marker-end="url(#lw-a)"/>
<path class="same" d="M570 164V220" marker-end="url(#lw-a)"/>
<path class="added" d="M480 142H345V64" marker-end="url(#lw-a)"/>
<text x="125" y="260">全受信 packet の時間幅で割る (以前)</text>
<text x="300" y="165">時間切れ 1s / 3s</text>
<g transform="translate(10 318)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- **① 除外:** `late` な packet を捨てます。測定済み区間へ送信時間だけが伸び、値が実レートの約 0.3 倍まで下がるのを防ぎます。[packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:118)
- **② 取り消し:** 未確定の feedback は、公開してから印を付けて足します。訂正と分かれば印の状態へ戻します。[packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:123](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:123)、[packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:158](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:158)
- **③ 完結した単位:** 欠落がある計測では、バースト (送信間隔 5ms 超で区切る) の終わりから別の終わりまでか、途切れない送信の 100ms ごとの単位だけを数えます。[packages/webrtc/src/media/sender/cumulativeResult.ts:220](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:220)。欠けた分は、報告されたバイトの受信割合で数え、報告が 2 割未満なら値を出しません ([packages/webrtc/src/media/sender/cumulativeResult.ts:402](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:402))。
- **④ 公開と時間切れ:** 100ms 以上かつ 20 packet 以上で公開します ([packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:178](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:178))。時間切れは 1 秒で、欠落があり 20 packet 以上足していれば 3 秒です ([packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:134](review-diff:packages/webrtc/src/media/sender/estimators/lightweightBwe.ts:134))。欠落があった計測の時間切れ後も、完結した単位で測り続けます ([packages/webrtc/src/media/sender/cumulativeResult.ts:341](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:341))。

500ms を超える送信停止は数えません。公開後は、最後の完結した単位の続きから測ります ([packages/webrtc/src/media/sender/cumulativeResult.ts:321](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:321))。

**確認方法:** 単位の区切り方は [packages/webrtc/tests/media/cumulativeResult.test.ts:81](review-diff:packages/webrtc/tests/media/cumulativeResult.test.ts:81)、大きなフレームと持続的な feedback 損失の固定テストは [packages/webrtc/tests/media/senderBWE.test.ts:296](review-diff:packages/webrtc/tests/media/senderBWE.test.ts:296)。`develop` との比較は末尾の表です。

## 4. GCC: 訂正を遅延の測定に使わない

**結論:** 訂正は損失と受信済みレートにだけ使い、probe・遅延検出・RTT には使いません。

<style>
.gc text{font:12px var(--review-mono);fill:currentColor}
.gc .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.gc .same{stroke:var(--review-muted);fill:none}
.gc .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none;stroke-width:2}
.gc .added{stroke:var(--review-success);stroke-width:2;fill:none}
.gc [data-review-link]{cursor:pointer}
.gc [data-review-link]:hover rect,.gc [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="gc" viewBox="0 0 680 350" role="img" aria-label="GCC の変更前後">
<defs><marker id="gc-a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="20" y="20" width="200" height="44" rx="6"/><text x="30" y="38">① onFeedback</text><text x="30" y="54">損失・受信済みレート</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:809" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="270" y="38">② 保留</text><text x="270" y="54">未確定なら次まで待つ</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:618" tabindex="0"><rect x="260" y="120" width="200" height="44" rx="6"/><text x="270" y="138">③ releaseHeldPackets</text><text x="270" y="154">次の feedback で判定</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580" tabindex="0"><rect x="260" y="220" width="200" height="44" rx="6"/><text x="270" y="238">④ detectDelay</text><text x="270" y="254">訂正は飛ばす</text></g>
<g class="box"><rect x="500" y="220" width="160" height="44" rx="6"/><text x="510" y="238">目標レート</text><text x="510" y="254">AIMD / loss</text></g>
<path class="removed" d="M120 64V242H260" marker-end="url(#gc-a)"/>
<path class="added" d="M220 42H260" marker-end="url(#gc-a)"/>
<path class="added" d="M360 64V120" marker-end="url(#gc-a)"/>
<path class="added" d="M360 164V220" marker-end="url(#gc-a)"/>
<path class="same" d="M460 242H500" marker-end="url(#gc-a)"/>
<path class="added" d="M460 42H580V220" marker-end="url(#gc-a)"/>
<text x="20" y="270">全 packet を即時に測定 (以前)</text>
<text x="470" y="35">損失は即時</text>
<g transform="translate(10 328)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

- **① 集計:** 損失と受信済みレートは、訂正も含めて即時に数えます。
- **② 保留:** 訂正かどうか未確定の feedback は、probe・遅延検出・RTT を次の feedback まで待たせます。[packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:809](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:809)
- **③ 解放:** 訂正と分かれば捨てます。通常と分かれば全部に使います。不明なままなら RTT と遅延検出に使い、probe には使いません (輻輳の見落としを避けるため)。[packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:618](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:618)
- **④ 測定:** `correction` の packet を飛ばします。[packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:580)

訂正だけの feedback では AIMD を進めず ([packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:788](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:788))、保留中の probe 結果は次へ残します ([packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:854](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:854))。RTT の計算からも訂正を除きます ([packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:627](review-diff:packages/webrtc/src/media/sender/estimators/gcc/gccBwe.ts:627))。

**確認方法:** 3 秒超の遅着を RTT とみなさないこと ([packages/webrtc/tests/media/senderBWE.test.ts:192](review-diff:packages/webrtc/tests/media/senderBWE.test.ts:192))、未受信の報告が失われた訂正を RTT に数えないこと ([packages/webrtc/tests/media/senderBWE.test.ts:447](review-diff:packages/webrtc/tests/media/senderBWE.test.ts:447))。

## 具体例の通し追跡

101 番が遅れ、最初の feedback の後に 103 番と一緒に処理される場合です。

| 段階 | 変更前 | 変更後 |
|---|---|---|
| 1 回目の送信 (100, 102 が到着) | 100 ✓ / 101 ✗ / 102 ✓ | 同じ。`reportedMissing = {101}`、cursor = 103 |
| 101 と 103 が到着 (1 章) | 101 は破棄 | 101 は訂正対象として残り、記録から削除 |
| 2 回目の送信 | `[103 ✓]` | `[101 ✓]` と `[103 ✓]` の **2 通** |
| 送信側の照合 (2 章) | 101 は損失のまま | 101 に `late` と `correction` |
| `lightweight` (3 章) | 101 は測定外 | 101 を除外 |
| GCC (4 章) | 101 は損失 | 損失と受信済みレートに反映、遅延の測定には使わない |

101 番がもう一度届いても、記録にないため送りません。

## 判断理由

- **欠番だけを訂正する:** libwebrtc の `RemoteEstimatorProxy` は並べ替えられた位置から範囲全体を再送します。werift は訂正分だけを別の feedback で送ります (`GCC_KNOWN_DIFFERENCES` に記載)。
- **窓は 256 番号、時間制限なし:** 記録量を抑えます。低い packet レートでは数秒後の訂正もあります。
- **cursor を戻さない:** 通常の報告が前回の続きから始まる性質を保ちます。
- **訂正を測定から外す:** 遅着の遅れは並べ替えによるもので、経路の帯域や待ち行列を表さないためです。

## レビュアーが確認すべき点・リスク

1. **公開型の変更:** `TwccPacketFeedback` に必須の `late` と `correction` が増えました ([packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:37](review-diff:packages/webrtc/src/media/sender/estimators/twccFeedbackAdapter.ts:37))。この型の値を自分で作る TypeScript コードは修正が必要です。wire 形式は変えていません。
2. **受信側だけを更新した場合:** 旧 werift の送信側 (`lightweight`) は訂正を知らず、遅着のたびに推定値が一時的に下がります。changelog の模擬値 (1% が 150ms 遅着) では最小が 200 packets/s で実レートの 0.4 倍、500 packets/s で 0.2 倍です。libwebrtc の受信側でも同じです。
3. **公開の遅れ:** `lightweight` は失われる feedback が多いほど公開間隔が延び、報告が 2 割未満だと公開しません。GCC は未確定の間、probe と遅延検出が次の feedback まで遅れます。
4. **RTCP の増加:** 訂正の区間ごとに 1 通増えます。チケットには、約 117 万件の模擬到着で最大 11 通とあります (今回は再測定していません)。
5. **限界:** 窓より古い遅着は損失のままです。訂正の RTCP が失われても再送しません。GCC の確定済み損失区間は書き換わりません。
6. **未確認:** 追加の訂正 feedback が Chrome などの送信側に与える影響は確認していません。
7. **複雑さ:** 欠落時の測定は状態が多く ([packages/webrtc/src/media/sender/cumulativeResult.ts:42](review-diff:packages/webrtc/src/media/sender/cumulativeResult.ts:42))、条件の組み合わせを重点的に見てください。

利用者向けの説明は [changelog.md:18](review-diff:changelog.md:18) と [packages/webrtc/README.md:713](review-diff:packages/webrtc/README.md:713)、既知差分は [packages/webrtc/src/media/sender/estimators/gcc/constants.ts:443](review-diff:packages/webrtc/src/media/sender/estimators/gcc/constants.ts:443) です。`doc/` は再生成物です。

## `develop` との比較 (`lightweight`)

以前の版の文書に記録された測定値です。今回は再測定していません。同じ送信履歴と wire feedback 列を、`develop` (`a0573c733`) とこの差分の推定器に再生しています。seed は 1〜100 (等間隔は 1〜20)、比は送信中の実レートに対する保持値です。

| 条件 | 版 | 最小 | 中央 | 最大 | <0.5 の時間 | >2 の時間 | 公開数 (公開なしの run) | 追従 中央/最大 ms | score>1 の run (最大) |
|---|---|---|---|---|---|---|---|---|---|
| 5 fps × 200、報告 380 を損失 | develop | 5.03 | 5.03 | 5.04 | 0.00% | 100.00% | 30 (0) | - / - | 0 (1) |
| 5 fps × 200、報告 380 を損失 | この差分 | 1.00 | 5.03 | 5.03 | 0.00% | 78.53% | 28 (0) | - / - | 0 (1) |
| 10 fps × 100、報告 400 を損失 | develop | 5.06 | 5.06 | 5.09 | 0.00% | 100.00% | 60 (0) | - / - | 0 (1) |
| 10 fps × 100、報告 400 を損失 | この差分 | 1.00 | 5.06 | 5.06 | 0.00% | 71.92% | 58 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 10% | develop | 0.71 | 2.24 | 2.52 | 0.00% | 82.78% | 3597 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 10% | この差分 | 1.00 | 1.00 | 2.52 | 0.00% | 0.57% | 3113 (0) | - / - | 0 (1) |
| 10 fps × 100、feedback 損失 20% | develop | 0.44 | 3.20 | 5.09 | 0.15% | 79.12% | 3593 (0) | - / - | 0 (1) |
| 10 fps × 100、feedback 損失 20% | この差分 | 1.00 | 1.00 | 5.10 | 0.00% | 0.86% | 2753 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 20% | develop | 0.55 | 1.96 | 2.52 | 0.00% | 45.06% | 3593 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2753 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 20% | develop | 0.37 | 0.80 | 1.01 | 0.36% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 20% | この差分 | 1.00 | 1.00 | 2.26 | 0.00% | 0.12% | 2306 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 20% | develop | 0.43 | 0.79 | 1.02 | 0.15% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2339 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 30% | develop | 0.33 | 1.69 | 2.52 | 0.96% | 16.61% | 3582 (0) | - / - | 0 (1) |
| 10 fps × 200、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2425 (0) | - / - | 0 (1) |
| 15 fps × 100、feedback 損失 30% | develop | 0.21 | 0.70 | 1.06 | 11.28% | 0.00% | 5339 (0) | - / - | 0 (1) |
| 15 fps × 100、feedback 損失 30% | この差分 | 1.00 | 1.00 | 3.40 | 0.00% | 0.10% | 2139 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 30% | develop | 0.15 | 0.72 | 1.01 | 4.82% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 150、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2134 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 30% | develop | 0.28 | 0.69 | 1.00 | 3.61% | 0.00% | 5340 (0) | - / - | 0 (1) |
| 15 fps × 200、feedback 損失 30% | この差分 | 1.00 | 1.00 | 1.00 | 0.00% | 0.00% | 2150 (0) | - / - | 0 (1) |
| 映像 (生成) | develop | 0.03 | 1.14 | 20.23 | 26.35% | 19.45% | 32972 (2) | - / - | 0 (1) |
| 映像 (生成) | この差分 | 0.14 | 0.96 | 20.32 | 0.18% | 2.36% | 6908 (2) | - / - | 0 (1) |
| 映像・停止あり (生成) | develop | 0.01 | 8.82 | 19.70 | 22.07% | 22.93% | 35176 (1) | 243 / Infinity | 0 (1) |
| 映像・停止あり (生成) | この差分 | 0.09 | 0.96 | 19.51 | 0.41% | 5.55% | 6891 (1) | 236 / Infinity | 0 (1) |
| 映像・旧受信側 (生成) | develop | 0.04 | 12.12 | 24.14 | 12.68% | 23.43% | 29812 (2) | - / - | 0 (1) |
| 映像・旧受信側 (生成) | この差分 | 0.14 | 0.96 | 19.47 | 0.18% | 2.25% | 6901 (2) | - / - | 0 (1) |
| レート変化 (生成) | develop | 0.06 | 1.21 | 5.17 | 5.54% | 1.38% | 16861 (0) | 202 / 4372 | 0 (1) |
| レート変化 (生成) | この差分 | 0.25 | 1.00 | 3.99 | 1.22% | 1.71% | 7044 (0) | 297 / 721 | 0 (1) |
| 2 秒停止してレート変化 (生成) | develop | 0.05 | 1.10 | 5.17 | 5.71% | 1.44% | 16820 (0) | 226 / 4372 | 0 (1) |
| 2 秒停止してレート変化 (生成) | この差分 | 0.25 | 1.00 | 3.95 | 1.29% | 1.72% | 6880 (0) | 288 / 708 | 0 (1) |
| 等間隔 50 pps、feedback 損失 5% | develop | 0.61 | 1.05 | 1.05 | 0.00% | 0.00% | 944 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 927 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 20% | develop | 0.45 | 1.05 | 1.05 | 0.49% | 0.00% | 782 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 748 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 50% | develop | 0.45 | 0.69 | 1.05 | 7.78% | 0.00% | 449 (0) | - / - | 0 (1) |
| 等間隔 50 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 371 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 5% | develop | 0.44 | 1.05 | 1.05 | 0.05% | 0.00% | 3726 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 2482 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 20% | develop | 0.31 | 1.05 | 1.05 | 1.18% | 0.00% | 3045 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 1833 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 50% | develop | 0.13 | 1.05 | 1.05 | 14.82% | 0.00% | 1854 (0) | - / - | 0 (1) |
| 等間隔 200 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 1064 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 5% | develop | 0.44 | 1.02 | 1.02 | 0.04% | 0.00% | 5907 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 5% | この差分 | 1.00 | 1.00 | 1.02 | 0.00% | 0.00% | 3612 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 20% | develop | 0.26 | 0.85 | 1.02 | 1.05% | 0.00% | 5561 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 20% | この差分 | 1.00 | 1.00 | 1.03 | 0.00% | 0.00% | 3451 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 50% | develop | 0.15 | 0.58 | 1.02 | 25.35% | 0.00% | 4601 (0) | - / - | 0 (1) |
| 等間隔 1000 pps、feedback 損失 50% | この差分 | 1.00 | 1.00 | 1.05 | 0.00% | 0.00% | 3073 (0) | - / - | 0 (1) |

- 「>2 の時間」が多いのは、欠落のない計測が RTT を含む経過時間で公開を判断する既存の挙動のためです (変えていません)。
- 再現: `WERIFT_DEVELOP_ROOT=<develop の worktree> npx vitest run tests/media/lightweightDevelopComparison.test.ts` (`packages/webrtc`)。

## 検証結果

| 実行者 | 内容 | 結果 |
|---|---|---|
| 今回 (`c5cde81a1`) | `receiverTwcc`、`twccFeedbackAdapter`、`cumulativeResult`、`senderBWE` の単体テスト | 4 ファイル 89 件成功 |
| 以前の版の記録 | `npm run type`、`test:sans-io`、`sans-io:scriptc`、`test:types`、`test:sim` | 成功 |
| 以前の版の記録 | `pbt:deep` (`twcc,bwe,sender,receiver,receiverRekey`) | 8,100 件成功、失敗 0 |
| 以前の版の記録 | `packages/webrtc` の全テスト | 8,936 件成功、1 件失敗 (WPT submodule 未取得) |
| 以前の版の記録 | `lightweight` の性質テスト 3,000 seed (6 並列) | 値の違反 0。並列負荷で 20 件が 5 秒の時間切れ、該当 9 seed は単独で成功 |

チケット本文には最初の版の結果があります (全テストは `develop` と同じ 39 件が失敗)。**未実施として記録されているもの:** ブラウザ E2E、`test:interop-develop`、`pbt:deep` のほかの media suite。
