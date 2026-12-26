---
ide:
  viewer: review-document
  version: 1
  title: "NACK 再送の送信側予算（c954e396）"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    ".": "67e05b42dfd629caef9576c9d5a123918a8b2782"
---
# NACK 再送に送信側の予算を設ける（チケット c954e396）

## 概要

NACK 再送が新規メディアを押し出さないように、sender ごとの任意の上限を `werift` に追加した変更です。上限を超える再送は NACK の受信時に断ります。上限があるときに GCC の送信キューから先に出すものは `priority` で選べ、**既定は再送優先**です。上限を指定しなければ、送信順も再送量も従来どおりです。

対象は `b9c4b6271`（`develop` との分岐点）から `67e05b42d` までです。途中で取り込んだ `develop` の変更は説明の対象外です。読み手に判断してほしい点は次の 3 つです。

- **`priority` の追加と既定の変更は、まだレビューされていません。** 最終の承認は、その前の `f4b681849` に対するものです。チケットの状態は `approved` のままです。
- **予算は回復率を上げる機能ではありません。** 再送間隔の指定だけでも、期限内に復号できる割合は同程度でした。予算が加えるのは再送量の上限です。
- **既定を再送優先にした根拠は、werift 同士のシミュレーションです。** Chrome 受信では優劣を確認できていません（「リスク」を参照）。

## 追加した公開 API

| API | 内容 |
| --- | --- |
| `retransmissionBudget.bitrateRatio` | 帯域推定に対する再送の上限割合 |
| `retransmissionBudget.maxBitrateBps` | 再送の絶対上限 |
| `retransmissionBudget.maxPacketAgeMs` | 初回送信からの期限 |
| `retransmissionBudget.priority` | 上限があるとき GCC のキューから先に出すもの。`"retransmission"`（既定）か `"media"` |
| `retransmissionHistory.minRetransmitIntervalRtt` | 同一パケットの再送間隔（RTT の倍数） |
| `sender.getRetransmissionBudgetStats()` | 許可・超過・期限切れ・その他の件数と、現在の上限 |

[packages/webrtc/src/media/rtpSender.ts:144](review-diff:packages/webrtc/src/media/rtpSender.ts:171) に sender のオプション、[packages/webrtc/src/api/peerConfig.ts:528](review-diff:packages/webrtc/src/api/peerConfig.ts:635) に `PeerConfig`、[packages/webrtc/src/transceiverManager.ts:589](review-diff:packages/webrtc/src/transceiverManager.ts:669) に配線があります。`PeerConfig` の値は複製し、`setConfiguration()` の変更は以後に作る sender にだけ効きます。

## 全体マップ

<style>
.flow{width:100%;height:auto;font-family:var(--review-mono)}
.flow text{font-size:12px;fill:var(--review-fg)}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 720 250" role="img" aria-label="変更の全体マップ">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box"><rect x="10" y="10" width="200" height="44" rx="6"/><text x="18" y="28">PeerConfig / options</text><text x="18" y="45">第1章 上限の指定</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1779" tabindex="0"><rect x="260" y="10" width="200" height="44" rx="6"/><text x="268" y="28">RTCRtpSender</text><text x="268" y="45">第1章 retransmit()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193" tabindex="0"><rect x="510" y="10" width="200" height="44" rx="6"/><text x="518" y="28">RetransmissionBudget</text><text x="518" y="45">第1章 新規モジュール</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203" tabindex="0"><rect x="10" y="100" width="200" height="44" rx="6"/><text x="18" y="118">RetransmissionHistory</text><text x="18" y="135">第4章 再送間隔</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:149" tabindex="0"><rect x="260" y="100" width="200" height="44" rx="6"/><text x="268" y="118">OutgoingQueue</text><text x="268" y="135">第2章 送る順と破棄順</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1831" tabindex="0"><rect x="510" y="100" width="200" height="44" rx="6"/><text x="518" y="118">isCancelled / finish</text><text x="518" y="135">第3章 期限と取り消し</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:149" tabindex="0"><rect x="10" y="170" width="200" height="44" rx="6"/><text x="18" y="188">SenderStatistics</text><text x="18" y="205">第4章 経路の RTT</text></g>
<g class="box"><rect x="260" y="170" width="200" height="44" rx="6"/><text x="268" y="188">DTLS 書き込み</text><text x="268" y="205">全章の終点</text></g>
<path class="same" d="M210 32H260" marker-end="url(#m0)"/>
<path class="added" d="M460 32H510" marker-end="url(#m0)"/>
<path class="same" d="M290 54L150 100" marker-end="url(#m0)"/>
<path class="same" d="M360 54V100" marker-end="url(#m0)"/>
<path class="added" d="M430 54L570 100" marker-end="url(#m0)"/>
<path class="added" d="M110 170V144" marker-end="url(#m0)"/>
<path class="same" d="M360 144V170" marker-end="url(#m0)"/>
<line class="same" x1="10" y1="238" x2="34" y2="238"/>
<text x="40" y="242">変わらない</text>
<line class="removed" x1="140" y1="238" x2="164" y2="238"/>
<text x="170" y="242">消えた経路</text>
<line class="added" x1="270" y1="238" x2="294" y2="238"/>
<text x="300" y="242">足した経路・緑枠は新規</text>
</svg>

[packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:1779) / [packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193) / [packages/webrtc/src/media/sender/retransmissionHistory.ts:203](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203) / [packages/webrtc/src/media/sender/outgoingQueue.ts:145](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:149) / [packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1831) / [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149)

## 第1章 上限を超える再送は、RTX で包む前に断る

以前は NACK された分を履歴にある限りすべて送っていました。

<style>
.flow{width:100%;height:auto;font-family:var(--review-mono)}
.flow text{font-size:12px;fill:var(--review-fg)}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 720 270" role="img" aria-label="retransmit の Before / After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1779" tabindex="0"><rect x="10" y="20" width="150" height="44" rx="6"/><text x="18" y="38">NACK を受信</text><text x="18" y="55">retransmit()</text></g>
<g class="box"><rect x="200" y="20" width="150" height="44" rx="6"/><text x="208" y="38">① 履歴を引く</text><text x="208" y="55">getFor...()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193" tabindex="0"><rect x="390" y="20" width="150" height="44" rx="6"/><text x="398" y="38">② reserve()</text><text x="398" y="55">上限を判定</text></g>
<g class="box"><rect x="560" y="20" width="150" height="44" rx="6"/><text x="568" y="38">③ wrapRtx()</text><text x="568" y="55">RTX 番号を消費</text></g>
<g class="box"><rect x="560" y="120" width="150" height="44" rx="6"/><text x="568" y="138">④ dispatch</text><text x="568" y="155">送信キューへ</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1799" tabindex="0"><rect x="390" y="120" width="150" height="44" rx="6"/><text x="398" y="138">⑤ 断る</text><text x="398" y="155">番号は使わない</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229" tabindex="0"><rect x="560" y="190" width="150" height="44" rx="6"/><text x="568" y="208">⑥ settle()</text><text x="568" y="225">予約を確定/返却</text></g>
<path class="same" d="M160 42H200" marker-end="url(#m1)"/>
<path class="removed" d="M275 20V8H635V20" marker-end="url(#m1)"/>
<text x="280" y="82">以前は全件を素通し</text>
<path class="added" d="M350 42H390" marker-end="url(#m1)"/>
<path class="added" d="M540 42H560" marker-end="url(#m1)"/>
<path class="added" d="M465 64V120" marker-end="url(#m1)"/>
<text x="474" y="98">超過</text>
<path class="same" d="M635 64V120" marker-end="url(#m1)"/>
<path class="added" d="M635 164V190" marker-end="url(#m1)"/>
<line class="same" x1="10" y1="258" x2="34" y2="258"/>
<text x="40" y="262">変わらない</text>
<line class="removed" x1="140" y1="258" x2="164" y2="258"/>
<text x="170" y="262">消えた経路</text>
<line class="added" x1="270" y1="258" x2="294" y2="258"/>
<text x="300" y="262">足した経路・緑枠は新規</text>
</svg>

**① 履歴を引く。** 抑制間隔の判定（第4章）を通ったパケットだけが先へ進みます。期限切れはここで `expiredPackets` に数えて外します。[packages/webrtc/src/media/rtpSender.ts:1590](review-diff:packages/webrtc/src/media/rtpSender.ts:1793)

**② 予約する。** 上限はトークンバケットで、容量は上限レートの 500 ms 分です。1 つの NACK の全パケットは同期的に処理されるため、書き込み後の計上では守れません。そこで受信時に予約します。容量より大きいパケットも、バケットが満杯なら 1 個は通ります。[packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193)

上限の決まり方は次のとおりです。[packages/webrtc/src/media/sender/retransmissionBudget.ts:129](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:147)

| 帯域推定 | 割合のみ | 絶対値のみ | 両方 |
| --- | --- | --- | --- |
| あり | 推定 × 割合 | 絶対値 | 小さい方 |
| なし（0） | **制限しない** | 絶対値 | 絶対値 |

**③④ 通常の送信経路へ。** 計上するのは RTP ヘッダとペイロードで、RTX の 2 バイトを含みます。SRTP タグは含みません。[packages/webrtc/src/media/rtpSender.ts:1562](review-diff:packages/webrtc/src/media/rtpSender.ts:1765)

**⑤ 断る。** 履歴の保留を解くので、次の NACK で判定し直します。RTX のシーケンス番号は消費しません。[packages/webrtc/src/media/rtpSender.ts:1596](review-diff:packages/webrtc/src/media/rtpSender.ts:1799)

**⑥ 精算する。** 書き込めなければ予約を返します。返却しても容量は超えません。[packages/webrtc/src/media/sender/retransmissionBudget.ts:201](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229)

推定が下がったときは、新しい容量を超える待機中の予約を新しい側から取り消します。[packages/webrtc/src/media/sender/retransmissionBudget.ts:246](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:274) 推定器の交換やリセットはイベントを出さないので、sender 側で明示的に同期します。[packages/webrtc/src/media/rtpSender.ts:498](review-diff:packages/webrtc/src/media/rtpSender.ts:588)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:199](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:199)（上限低下）、[packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:169](review-file:packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:169)（上限と返却の不変条件）。

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:1779) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:145](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:173) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:246](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:274)

## 第2章 上限があるとき、GCC の送信キューは `priority` の順に出す

`bitrateRatio` か `maxBitrateBps` を指定した sender だけ、キューの順序と破棄順が変わります。既定では待っている再送が先に出ます。lightweight と disabled には送信キューがないため、`priority` は効きません。

<style>
.flow{width:100%;height:auto;font-family:var(--review-mono)}
.flow text{font-size:12px;fill:var(--review-fg)}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 720 260" role="img" aria-label="送信キューの Before / After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box"><rect x="10" y="90" width="170" height="44" rx="6"/><text x="18" y="108">① enqueue()</text><text x="18" y="125">到着順に並べる</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160" tabindex="0"><rect x="10" y="20" width="170" height="44" rx="6"/><text x="18" y="38">② firstInQueue()</text><text x="18" y="55">先に出す種別を決定</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:149" tabindex="0"><rect x="250" y="20" width="200" height="44" rx="6"/><text x="258" y="38">③ takeNext()</text><text x="258" y="55">次に出す 1 個</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:183" tabindex="0"><rect x="250" y="160" width="200" height="44" rx="6"/><text x="258" y="178">④ trim()</text><text x="258" y="195">上限超過を捨てる</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1545" tabindex="0"><rect x="530" y="20" width="180" height="44" rx="6"/><text x="538" y="38">⑤ pacing 待ち</text><text x="538" y="55">awaitPacingBudget</text></g>
<g class="box"><rect x="530" y="160" width="180" height="44" rx="6"/><text x="538" y="178">drop</text><text x="538" y="195">再送なら finish()</text></g>
<path class="added" d="M180 36H250" marker-end="url(#m2)"/>
<path class="same" d="M180 100L250 56" marker-end="url(#m2)"/>
<path class="same" d="M180 124L250 172" marker-end="url(#m2)"/>
<path class="removed" d="M450 30H530" marker-end="url(#m2)"/>
<text x="452" y="16">常に先頭</text>
<path class="added" d="M450 54H530" marker-end="url(#m2)"/>
<text x="452" y="78">優先種別が先</text>
<path class="removed" d="M450 172H530" marker-end="url(#m2)"/>
<text x="452" y="150">padding→最古</text>
<path class="added" d="M450 196H530" marker-end="url(#m2)"/>
<text x="452" y="222">padding→非優先→優先</text>
<line class="same" x1="10" y1="248" x2="34" y2="248"/>
<text x="40" y="252">変わらない</text>
<line class="removed" x1="140" y1="248" x2="164" y2="248"/>
<text x="170" y="252">消えた経路</text>
<line class="added" x1="270" y1="248" x2="294" y2="248"/>
<text x="300" y="252">足した経路・緑枠は新規</text>
</svg>

**① 積む。** 配列は到着順のまま保ちます。このため「先頭が最古」が崩れません。[packages/webrtc/src/media/sender/outgoingQueue.ts:111](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:111)

**② 先に出す種別を決める。** sender がその時点の帯域推定を渡し、キューは取り出しと破棄のたびに尋ねます。推定の有無が変われば、すでに待っている項目の順も変わります。[packages/webrtc/src/media/sender/retransmissionBudget.ts:160](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160) [packages/webrtc/src/media/rtpSender.ts:480](review-diff:packages/webrtc/src/media/rtpSender.ts:480)

| 指定 | 推定あり | 推定なし |
| --- | --- | --- |
| 上限なし（期限だけの指定を含む） | 到着順 | 到着順 |
| 割合のみ・再送優先（既定） | 再送が先 | **到着順** |
| 絶対値あり・再送優先（既定） | 再送が先 | 再送が先 |
| 上限あり・`"media"` | 新規メディアが先 | 新規メディアが先 |

割合だけの指定で推定がない間は、再送量に上限がありません。そこで再送を先に出すと新規メディアを際限なく待たせるため、到着順に戻します。

**③ 取り出す。** 優先する種別の最初の項目を選びます。メディア同士、再送同士の順序は変えません。[packages/webrtc/src/media/sender/outgoingQueue.ts:149](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:149)

**④ 捨てる。** 個数とバイト数の超過は、padding、優先しない種別、残りの順に捨てます。**時間超過（映像 500 ms、音声 200 ms）は、超えた項目そのものを捨てます。** 代わりに別の項目を捨てても、古い項目は若返らないためです。[packages/webrtc/src/media/sender/outgoingQueue.ts:183](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:183)

時間超過の扱いは初回レビューの指摘で直しました。当時は「再送を優先して捨てる」実装で、送れる再送が 51 個中 15 個まで減る条件がありました。`f4b681849` の修正後、レビューの再測定では 52 個中 44 個です。どちらも新規優先だけだった時点の測定です。

**⑤ 追い越さないもの。** すでに pacing 待ちに入った 1 個は、どちらの優先でもそのまま先に出ます。[packages/webrtc/src/media/rtpSender.ts:1545](review-diff:packages/webrtc/src/media/rtpSender.ts:1545)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:258](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:258)（種別の決定）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:302](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:302)（取り出しと破棄の順）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:536](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:536)（sender から出る順）、[packages/webrtc/tests/media/outgoingQueueStale.test.ts:16](review-file:packages/webrtc/tests/media/outgoingQueueStale.test.ts:16)（時間超過）、[packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:74](review-file:packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:74)（到着順・両方の優先・途中の切り替えの不変条件）

差分の読み順: [packages/webrtc/src/media/sender/retransmissionBudget.ts:48](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:48) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:160](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160) → [packages/webrtc/src/media/rtpSender.ts:476](review-diff:packages/webrtc/src/media/rtpSender.ts:476) → [packages/webrtc/src/media/sender/outgoingQueue.ts:149](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:149) → [packages/webrtc/src/media/sender/outgoingQueue.ts:183](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:183)

## 第3章 期限切れと取り消しの再送は、書き込み直前まで止める

`maxPacketAgeMs` は単独でも使え、その場合は送信順を変えません。

<style>
.flow{width:100%;height:auto;font-family:var(--review-mono)}
.flow text{font-size:12px;fill:var(--review-fg)}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 720 250" role="img" aria-label="期限と取り消しの Before / After">
<defs><marker id="m3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:129" tabindex="0"><rect x="10" y="30" width="160" height="44" rx="6"/><text x="18" y="48">① キュー内</text><text x="18" y="65">dropCancelled()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1375" tabindex="0"><rect x="200" y="30" width="160" height="44" rx="6"/><text x="208" y="48">② pacing 前後</text><text x="208" y="65">isCancelled</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1571" tabindex="0"><rect x="390" y="30" width="160" height="44" rx="6"/><text x="398" y="48">③ 書き込み直前</text><text x="398" y="65">isCancelled</text></g>
<g class="box"><rect x="580" y="30" width="130" height="44" rx="6"/><text x="588" y="48">DTLS 書き込み</text><text x="588" y="65">startWrite</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1831" tabindex="0"><rect x="200" y="140" width="160" height="44" rx="6"/><text x="208" y="158">④ finish()</text><text x="208" y="175">1 回だけ精算</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229" tabindex="0"><rect x="390" y="140" width="160" height="44" rx="6"/><text x="398" y="158">⑤ 予算へ返却</text><text x="398" y="175">settle()</text></g>
<path class="same" d="M170 40H200" marker-end="url(#m3)"/>
<path class="same" d="M360 40H390" marker-end="url(#m3)"/>
<path class="same" d="M550 52H580" marker-end="url(#m3)"/>
<path class="removed" d="M90 30V10H645V30" marker-end="url(#m3)"/>
<text x="250" y="100">以前は期限の確認なしで書き込み</text>
<path class="added" d="M90 74V162H200" marker-end="url(#m3)"/>
<path class="added" d="M280 74V140" marker-end="url(#m3)"/>
<path class="added" d="M470 74V104H330V140" marker-end="url(#m3)"/>
<path class="added" d="M360 162H390" marker-end="url(#m3)"/>
<text x="20" y="190">期限切れ / 取り消し</text>
<line class="same" x1="10" y1="238" x2="34" y2="238"/>
<text x="40" y="242">変わらない</text>
<line class="removed" x1="140" y1="238" x2="164" y2="238"/>
<text x="170" y="242">消えた経路</text>
<line class="added" x1="270" y1="238" x2="294" y2="238"/>
<text x="300" y="242">足した経路・緑枠は新規</text>
</svg>

**① キュー内。** 期限切れと取り消し済みの項目は、実行せずにキューから外します。次の NACK、推定の変化、キューへの投入が契機です。[packages/webrtc/src/media/sender/outgoingQueue.ts:125](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:129)

**②③ 待機の前後。** pacing や probe の待機中にも打ち切り、書き込み直前にもう一度確認します。打ち切った場合は pacing の予算を消費しません。[packages/webrtc/src/media/rtpSender.ts:1269](review-diff:packages/webrtc/src/media/rtpSender.ts:1375) [packages/webrtc/src/media/rtpSender.ts:1378](review-diff:packages/webrtc/src/media/rtpSender.ts:1571)

**④ 1 回だけ精算する。** 書き込み失敗、キュー破棄、ソース切替、停止など、どの経路でも `finish()` を一度だけ通します。期限切れは `expiredPackets`、その他は `discardedPackets` に数えます。取り消し分は `droppedPackets` に計上済みなので重ねて数えません。[packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1831)

**⑤ 返却する。** [packages/webrtc/src/media/sender/retransmissionBudget.ts:201](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:558](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:687)（期限）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:597](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:726)（返却は 1 回）

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1831) → [packages/webrtc/src/media/rtpSender.ts:513](review-diff:packages/webrtc/src/media/rtpSender.ts:603) → [packages/webrtc/src/media/sender/outgoingQueue.ts:125](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:129) → [packages/webrtc/src/media/rtpSender.ts:1378](review-diff:packages/webrtc/src/media/rtpSender.ts:1571)

## 第4章 再送間隔を RTT に連動できる

有効な間隔は `max(minRetransmitIntervalMs, minRetransmitIntervalRtt × RTT)` です。RTT が未計測なら固定値だけを使います。

<style>
.flow{width:100%;height:auto;font-family:var(--review-mono)}
.flow text{font-size:12px;fill:var(--review-fg)}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .new rect{stroke:var(--review-success);stroke-width:2}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 720 230" role="img" aria-label="再送間隔の Before / After">
<defs><marker id="m4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:136" tabindex="0"><rect x="10" y="20" width="200" height="44" rx="6"/><text x="18" y="38">① RR を受信</text><text x="18" y="55">経路の RTT を平滑化</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:149" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="268" y="38">② pathRoundTripTimeMs</text><text x="268" y="55">未計測は undefined</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203" tabindex="0"><rect x="510" y="20" width="200" height="44" rx="6"/><text x="518" y="38">③ getForRetransmission</text><text x="518" y="55">間隔を判定</text></g>
<g class="box"><rect x="510" y="120" width="200" height="44" rx="6"/><text x="518" y="138">④ suppressed</text><text x="518" y="155">今回は送らない</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:518" tabindex="0"><rect x="260" y="120" width="200" height="44" rx="6"/><text x="268" y="138">transport 交換</text><text x="268" y="155">RTT を測り直す</text></g>
<path class="added" d="M210 42H260" marker-end="url(#m4)"/>
<path class="added" d="M460 42H510" marker-end="url(#m4)"/>
<path class="removed" d="M585 64V120" marker-end="url(#m4)"/>
<text x="470" y="100">固定値</text>
<path class="added" d="M635 64V120" marker-end="url(#m4)"/>
<text x="642" y="100">max</text>
<path class="added" d="M360 120V64" marker-end="url(#m4)"/>
<line class="same" x1="10" y1="218" x2="34" y2="218"/>
<text x="40" y="222">変わらない</text>
<line class="removed" x1="140" y1="218" x2="164" y2="218"/>
<text x="170" y="222">消えた経路</text>
<line class="added" x1="270" y1="218" x2="294" y2="218"/>
<text x="300" y="222">足した経路・緑枠は新規</text>
</svg>

**① RR を受信する。** 現在の transport で送った SR への応答だけを、抑制用の RTT に使います。[packages/webrtc/src/media/sender/senderStats.ts:136](review-diff:packages/webrtc/src/media/sender/senderStats.ts:136)

**② 値を渡す。** `getStats()` が返す累積の RTT は従来のまま残します。[packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149)

**③④ 判定する。** どちらかの間隔を指定していれば、書き込み待ちの間は重ねて送りません。断った分は既存の `suppressed` に数えます。[packages/webrtc/src/media/sender/retransmissionHistory.ts:203](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203)

**transport の交換。** 新しい経路の計測が届くまで、RTT は未計測の扱いです。[packages/webrtc/src/media/rtpSender.ts:428](review-diff:packages/webrtc/src/media/rtpSender.ts:518)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:701](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:830)

差分の読み順: [packages/webrtc/src/media/sender/senderStats.ts:136](review-diff:packages/webrtc/src/media/sender/senderStats.ts:136) → [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149) → [packages/webrtc/src/media/sender/retransmissionHistory.ts:203](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203)

## 具体例: GCC で 20 個の欠落を一度に NACK する

チケット 1 章の条件（pacing 600 kbps、1200 B）です。以前は 20 個の再送がすべて新規メディアより先に出て、新規メディアが 240 ms 待ちました。`bitrateRatio: 0.2` を指定し、推定も 600 kbps とすると次の順になります。

1. 上限は 120 kbps、容量はその 500 ms 分の 7,500 B です。`retransmit()` は 1 個ずつ予約し、**6 個を通して残りを断ります**（第1章）。
2. 既定の再送優先では、通った 6 個が新規メディアより先に出ます。`priority: "media"` なら、先に出る再送は最大 1 個です（第2章）。
3. 待っている間に `maxPacketAgeMs` を過ぎた再送は、書き込まずに予算を返します（第3章）。
4. 同じ番号の NACK が続いても、間隔を指定していれば重ねて送りません（第4章）。

再送優先での新規メディアの待ちは、6 個を 600 kbps で流す時間から**約 95 ms** と計算できます（実測ではありません）。個数は [packages/webrtc/tests/media/retransmissionBudget.test.ts:430](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:430) が確かめています。

## 判断理由

| 採用 | 見送った案と理由 |
| --- | --- |
| 上限を指定しない限り無効 | 推奨比率を既定にする案。条件で効果が大きく変わる |
| 推定がなければ割合指定は制限しない | 根拠なく絞ると回復率が下がる |
| 推定値は `availableBitrate` | `pacingBitrateBps` は probe 目標や係数を含み、過大になる |
| NACK 受信時に予約 | 書き込み後の計上では上限を超える |
| 優先順を `priority` で選べるようにし、既定は再送優先 | 当初の「新規メディアを常に優先」。キーフレームの後ろで再送が期限切れになり、復号できるフレームが大きく減った |
| 割合のみで推定がない間は到着順 | 再送を先に出し続ける案。上限がないので新規メディアが際限なく待つ |
| 再送も通常の送信経路 | 発端の Perch のように DTLS へ直接書くと、RTX・TWCC・pacing を通らない |

## レビュアーが確認すべき点・リスク

**挙動の互換性。** 未指定時は FIFO と破棄順が従来どおりです。最終レビューでは、400 通りの操作列で書き込みと履歴統計が変更前と完全に一致しました。`discardedPackets` だけは、上限がなくても数えます。

**既定の優先順は libwebrtc の映像と同じです。** 以前の版は新規優先で、libwebrtc と逆でした。

**再送優先は、新規メディアの待ちを少し増やします。** 待ちは容量の分に収まり、割合 20% なら約 100 ms の計算です。ただし `maxBitrateBps` だけを大きく指定すると、推定に追従しないため長く待つことがあります。README は `bitrateRatio` の併用を勧めています。

**既定を決めた比較です。** GCC、狭帯域 300 kbps、96 シード、間隔は RTT の 1 倍です。「復号可」は、書き込みから 500 ms 以内に復号に必要なパケットがそろったフレームの割合です。

| 条件 | 復号可: 新規優先 | 復号可: 再送優先 | 差（ポイント） | 送出遅延 p95 |
| --- | --- | --- | --- | --- |
| 10 kB のキーフレームあり | 68.7% | **94.6%** | **+25.9 ± 2.1** | 194 → 203 ms |
| キーフレームなし | 92.2% | 94.9% | +2.7 ± 2.6 | 28 → 42 ms |

再送優先に不利な結果もあります。キーフレームなし・RTT 0.5 倍の 24 シードでは、-10.6 ± 6.0 ポイントの回が 1 回ありました。同じ条件の 96 シードでは +1.3 ± 2.3 で、差は見られません。

**予算だけの効果は限られます。** 推定に追従する GCC で、設定ごとに比べた結果です（24 シード）。

| 設定 | p95（キーフレームなし） | 復号可（なし） | p95（10 kB あり） | 復号可（あり） |
| --- | --- | --- | --- | --- |
| 未指定 | 510 ms | 36.0% | 512 ms | 13.8% |
| 固定間隔 50 ms のみ | 43 ms | 94.5% | 204 ms | 96.0% |
| RTT 1 倍の間隔のみ | 76 ms | 85.6% | 235 ms | 91.8% |
| 予算 + RTT 1 + 期限・新規優先 | 18 ms | 96.1% | 191 ms | 64.0% |
| 予算 + RTT 1 + 期限・再送優先 | 39 ms | 94.5% | 205 ms | 97.6% |
| 予算 + RTT 0.5 + 期限・再送優先 | 52 ms | 86.7% | 200 ms | 93.6% |

改善の多くは、間隔の指定で重複した再送が減ることによると読めます。

**ほかの条件では次の結果でした。**

- 推定を無視して 330 kbps を送り続けると、復号可はどの設定でも 10% 未満です。欠落全体の回復率は新規優先 3〜6%、再送優先 89〜98% ですが、再送が新規メディアの枠を使うため体験は良くなりません。
- 30 kB のキーフレームはキューの上限を超えて一部が必ず捨てられ、復号可はどの設定でも 0% です。
- 通常回線と lightweight では、優先順の差は誤差の範囲です。
- Chrome 受信（24 試行）では、再送優先と新規優先の差は +5.4 ± 6.1 ポイントで、優劣を確認できていません。p95 も未指定からの短縮は確認できません（27 ms に対し 29 ms と 35 ms）。

**指標の限界。** 復号可はパケットの到着から計算した値です。実際のデコードや画質は見ていません。

**受信側が werift だと、断った再送が二度と要求されないことがあります。** werift の受信側は約 50 ms で NACK をやめます。

**承認時の軽微な指摘の現状。**

1. 未修正: 再交渉で送れなくなった再送が、キューを出るまで予算を占めます。`isCancelled` が送信形式の変化を見ていないためです。[packages/webrtc/src/media/rtpSender.ts:1832](review-diff:packages/webrtc/src/media/rtpSender.ts:1832)
2. 未修正: README に、欠落が集中するときの回復率低下の注意がありません。GCC のキーフレーム条件では、再送優先で全体の回復率が 94〜99% になり、影響は小さくなりました。lightweight では 30 kB のキーフレームで 33.9% から 12〜15% に下がったままです。
3. 修正済み: README の古い測定値は、今の測定に合わせて更新しました。[packages/webrtc/README.md:753](review-diff:packages/webrtc/README.md:753)
4. 未修正: `waitingRetransmissions` にリーク検査の指標がなく、一部のテストの `// Act` / `// Assert` に日本語の説明がありません。

**PR 作成時の作業。**

- `priority` の変更を含めてレビューを受けるか決めます。
- チケット 5.6 の測定結果を転記します（5.3 の唯一の未チェック項目）。
- `test:interop-develop` の既存の失敗 1 件を記載します。
- `6843579cb` に入った [e2e/simulations/README.md](review-diff:e2e/simulations/README.md) と [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts](review-diff:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts) を PR に残すか決めます。どちらも整形のみで、後者は本件と無関係です。

## 検証結果

**この文書の更新時に実行したもの**（`67e05b42d`、未コミットの変更なし）:

| コマンド（`packages/webrtc`） | 結果 |
| --- | --- |
| `npx vitest run --retry=0`（`retransmissionBudget.test.ts`、`acceptance.test.ts`、`outgoingQueueStale.test.ts`、PBT の `outgoingQueue` と `retransmissionBudget`） | 126 件成功 |

**`priority` の実装時に実行したもの**（今回は再実行していません）:

| 検証 | 結果 |
| --- | --- |
| 型検査、`test:small`、ビルド、公開型の検査、`sans-io:scriptc` | 成功 |
| `pbt:deep`（8 スイート） | 成功 |
| シミュレーション（werift 同士、Chrome 受信） | 成功。Chrome は 3 試行で p95 の基準を外し、24 試行に増やして合格 |
| テストの検出力（実装を 5 通りに壊す） | 5 通りとも失敗を検出 |
| `test:interop-develop` | 1 件失敗。変更前の `develop` 同士でも 15/15 回失敗した既知のケース |
| `doc:check` | 未実行。未コミットの文書変更があると失敗するため、2 回の生成結果が一致することで代えた |

**最終レビュー（`f4b681849`）が確認したもの:** 未指定時の動作が 400 通りの操作列で変更前と一致すること、`packages/webrtc` の全テスト、`doc:check` などです。`priority` の追加後には行われていません。チケットの CI は、確認した時点で `cancelled` でした。

シミュレーション本体は [packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:260](review-file:packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:260)、Chrome 側は [e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:54](review-file:e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:54) です。全条件の表はチケット 5.6 にあります。
