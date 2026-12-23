---
ide:
  viewer: review-document
  version: 1
  title: "NACK 再送の送信側予算（c954e396）"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    ".": "6843579cb8edebd5e8a460e64b2a440cb8c32447"
---
# NACK 再送に送信側の予算を設ける（チケット c954e396）

## 概要

NACK 再送が新規メディアを押し出さないように、sender ごとの任意の上限を `werift` に追加した変更です。上限を超える再送は NACK の受信時に断り、GCC の送信キューでは新規メディアを再送より先に出します。すべて既定で無効です。

対象は `b9c4b6271`（`develop` との分岐点）から `f4b681849` までです。最終レビューは承認済みで、必須の残対応はありません。ただし次の 3 点は読み手が判断してください。

- 狭帯域の測定では、**再送間隔の固定だけでも予算と同程度の効果が出ています**（「リスク」を参照）。
- 欠落が集中する条件では、予算を入れると全体の回復率が大きく下がります。
- 承認後に、整形だけの 2 ファイルが `[Agent Hook]` コミット `6843579cb` に入りました。

## 追加した公開 API

| API | 内容 |
| --- | --- |
| `retransmissionBudget.bitrateRatio` | 帯域推定に対する再送の上限割合 |
| `retransmissionBudget.maxBitrateBps` | 再送の絶対上限 |
| `retransmissionBudget.maxPacketAgeMs` | 初回送信からの期限 |
| `retransmissionHistory.minRetransmitIntervalRtt` | 同一パケットの再送間隔（RTT の倍数） |
| `sender.getRetransmissionBudgetStats()` | 許可・超過・期限切れ・その他の件数と、現在の上限 |

[packages/webrtc/src/media/rtpSender.ts:144](review-diff:packages/webrtc/src/media/rtpSender.ts:144) に sender のオプション、[packages/webrtc/src/api/peerConfig.ts:528](review-diff:packages/webrtc/src/api/peerConfig.ts:528) に `PeerConfig`、[packages/webrtc/src/transceiverManager.ts:589](review-diff:packages/webrtc/src/transceiverManager.ts:589) に配線があります。`PeerConfig` の値は複製し、`setConfiguration()` の変更は以後に作る sender にだけ効きます。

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1576" tabindex="0"><rect x="260" y="10" width="200" height="44" rx="6"/><text x="268" y="28">RTCRtpSender</text><text x="268" y="45">第1章 retransmit()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:165" tabindex="0"><rect x="510" y="10" width="200" height="44" rx="6"/><text x="518" y="28">RetransmissionBudget</text><text x="518" y="45">第1章 新規モジュール</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203" tabindex="0"><rect x="10" y="100" width="200" height="44" rx="6"/><text x="18" y="118">RetransmissionHistory</text><text x="18" y="135">第4章 再送間隔</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:145" tabindex="0"><rect x="260" y="100" width="200" height="44" rx="6"/><text x="268" y="118">OutgoingQueue</text><text x="268" y="135">第2章 送る順と破棄順</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1628" tabindex="0"><rect x="510" y="100" width="200" height="44" rx="6"/><text x="518" y="118">isCancelled / finish</text><text x="518" y="135">第3章 期限と取り消し</text></g>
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

[packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:1576) / [packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:165) / [packages/webrtc/src/media/sender/retransmissionHistory.ts:203](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203) / [packages/webrtc/src/media/sender/outgoingQueue.ts:145](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:145) / [packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1628) / [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149)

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1576" tabindex="0"><rect x="10" y="20" width="150" height="44" rx="6"/><text x="18" y="38">NACK を受信</text><text x="18" y="55">retransmit()</text></g>
<g class="box"><rect x="200" y="20" width="150" height="44" rx="6"/><text x="208" y="38">① 履歴を引く</text><text x="208" y="55">getFor...()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:165" tabindex="0"><rect x="390" y="20" width="150" height="44" rx="6"/><text x="398" y="38">② reserve()</text><text x="398" y="55">上限を判定</text></g>
<g class="box"><rect x="560" y="20" width="150" height="44" rx="6"/><text x="568" y="38">③ wrapRtx()</text><text x="568" y="55">RTX 番号を消費</text></g>
<g class="box"><rect x="560" y="120" width="150" height="44" rx="6"/><text x="568" y="138">④ dispatch</text><text x="568" y="155">送信キューへ</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1596" tabindex="0"><rect x="390" y="120" width="150" height="44" rx="6"/><text x="398" y="138">⑤ 断る</text><text x="398" y="155">番号は使わない</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:201" tabindex="0"><rect x="560" y="190" width="150" height="44" rx="6"/><text x="568" y="208">⑥ settle()</text><text x="568" y="225">予約を確定/返却</text></g>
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

**① 履歴を引く。** 抑制間隔の判定（第4章）を通ったパケットだけが先へ進みます。期限切れはここで `expiredPackets` に数えて外します。[packages/webrtc/src/media/rtpSender.ts:1590](review-diff:packages/webrtc/src/media/rtpSender.ts:1590)

**② 予約する。** 上限はトークンバケットで、容量は上限レートの 500 ms 分です。1 つの NACK の全パケットは同期的に処理されるため、書き込み後の計上では守れません。そこで受信時に予約します。容量より大きいパケットも、バケットが満杯なら 1 個は通ります。[packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:165)

上限の決まり方は次のとおりです。[packages/webrtc/src/media/sender/retransmissionBudget.ts:129](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:129)

| 帯域推定 | 割合のみ | 絶対値のみ | 両方 |
| --- | --- | --- | --- |
| あり | 推定 × 割合 | 絶対値 | 小さい方 |
| なし（0） | **制限しない** | 絶対値 | 絶対値 |

**③④ 通常の送信経路へ。** 計上するのは RTP ヘッダとペイロードで、RTX の 2 バイトを含みます。SRTP タグは含みません。[packages/webrtc/src/media/rtpSender.ts:1562](review-diff:packages/webrtc/src/media/rtpSender.ts:1562)

**⑤ 断る。** 履歴の保留を解くので、次の NACK で判定し直します。RTX のシーケンス番号は消費しません。[packages/webrtc/src/media/rtpSender.ts:1596](review-diff:packages/webrtc/src/media/rtpSender.ts:1596)

**⑥ 精算する。** 書き込めなければ予約を返します。返却しても容量は超えません。[packages/webrtc/src/media/sender/retransmissionBudget.ts:201](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:201)

推定が下がったときは、新しい容量を超える待機中の予約を新しい側から取り消します。[packages/webrtc/src/media/sender/retransmissionBudget.ts:246](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:246) 推定器の交換やリセットはイベントを出さないので、sender 側で明示的に同期します。[packages/webrtc/src/media/rtpSender.ts:498](review-diff:packages/webrtc/src/media/rtpSender.ts:498)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:199](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:199)（上限低下）、[packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:169](review-file:packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:169)（上限と返却の不変条件）。

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:1576](review-diff:packages/webrtc/src/media/rtpSender.ts:1576) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:165](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:165) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:145](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:145) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:246](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:246)

## 第2章 GCC の送信キューは、新規メディアを先に出す

`bitrateRatio` か `maxBitrateBps` を指定した sender だけ、キューの順序と破棄順が変わります。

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:145" tabindex="0"><rect x="250" y="20" width="200" height="44" rx="6"/><text x="258" y="38">② takeNext()</text><text x="258" y="55">次に出す 1 個</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:178" tabindex="0"><rect x="250" y="160" width="200" height="44" rx="6"/><text x="258" y="178">③ trim()</text><text x="258" y="195">上限超過を捨てる</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1352" tabindex="0"><rect x="530" y="20" width="180" height="44" rx="6"/><text x="538" y="38">④ pacing 待ち</text><text x="538" y="55">awaitPacingBudget</text></g>
<g class="box"><rect x="530" y="160" width="180" height="44" rx="6"/><text x="538" y="178">drop</text><text x="538" y="195">再送なら finish()</text></g>
<path class="same" d="M180 100L250 52" marker-end="url(#m2)"/>
<path class="same" d="M180 124L250 172" marker-end="url(#m2)"/>
<path class="removed" d="M450 30H530" marker-end="url(#m2)"/>
<text x="452" y="16">常に先頭</text>
<path class="added" d="M450 54H530" marker-end="url(#m2)"/>
<text x="452" y="78">media が先</text>
<path class="removed" d="M450 172H530" marker-end="url(#m2)"/>
<text x="452" y="150">padding→最古</text>
<path class="added" d="M450 196H530" marker-end="url(#m2)"/>
<text x="452" y="222">padding→rtx→media</text>
<line class="same" x1="10" y1="248" x2="34" y2="248"/>
<text x="40" y="252">変わらない</text>
<line class="removed" x1="140" y1="248" x2="164" y2="248"/>
<text x="170" y="252">消えた経路</text>
<line class="added" x1="270" y1="248" x2="294" y2="248"/>
<text x="300" y="252">足した経路・緑枠は新規</text>
</svg>

**① 積む。** 配列は到着順のまま保ちます。このため「先頭が最古」が崩れません。[packages/webrtc/src/media/sender/outgoingQueue.ts:58](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:58)

**② 取り出す。** 最初の media を選びます。media 同士、再送同士の順序は変えません。[packages/webrtc/src/media/sender/outgoingQueue.ts:145](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:145)

**③ 捨てる。** 個数とバイト数の超過は padding、再送、media の順に捨てます。**時間超過（映像 500 ms、音声 200 ms）は超えた項目そのものを捨てます。** 再送を代わりに捨てても古い media は若返らないためです。初回レビューではここが「再送を優先して捨てる」実装で、条件によって送れる再送が 51 個中 15 個まで減りました。`f4b681849` で直し、レビューの再測定では 52 個中 44 個です。[packages/webrtc/src/media/sender/outgoingQueue.ts:178](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:178)

**④ 追い越さないもの。** すでに pacing 待ちに入った再送 1 個は、そのまま先に出ます。[packages/webrtc/src/media/rtpSender.ts:1352](review-diff:packages/webrtc/src/media/rtpSender.ts:1352)

確認方法: [packages/webrtc/tests/media/outgoingQueueStale.test.ts:16](review-file:packages/webrtc/tests/media/outgoingQueueStale.test.ts:16)、[packages/webrtc/tests/media/retransmissionBudget.test.ts:258](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:258)、[packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:65](review-file:packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:65)

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:148](review-diff:packages/webrtc/src/media/rtpSender.ts:148) → [packages/webrtc/src/media/sender/outgoingQueue.ts:58](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:58) → [packages/webrtc/src/media/sender/outgoingQueue.ts:145](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:145) → [packages/webrtc/src/media/sender/outgoingQueue.ts:178](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:178)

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:125" tabindex="0"><rect x="10" y="30" width="160" height="44" rx="6"/><text x="18" y="48">① キュー内</text><text x="18" y="65">dropCancelled()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1269" tabindex="0"><rect x="200" y="30" width="160" height="44" rx="6"/><text x="208" y="48">② pacing 前後</text><text x="208" y="65">isCancelled</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1378" tabindex="0"><rect x="390" y="30" width="160" height="44" rx="6"/><text x="398" y="48">③ 書き込み直前</text><text x="398" y="65">isCancelled</text></g>
<g class="box"><rect x="580" y="30" width="130" height="44" rx="6"/><text x="588" y="48">DTLS 書き込み</text><text x="588" y="65">startWrite</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1628" tabindex="0"><rect x="200" y="140" width="160" height="44" rx="6"/><text x="208" y="158">④ finish()</text><text x="208" y="175">1 回だけ精算</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:201" tabindex="0"><rect x="390" y="140" width="160" height="44" rx="6"/><text x="398" y="158">⑤ 予算へ返却</text><text x="398" y="175">settle()</text></g>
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

**① キュー内。** 期限切れと取り消し済みの項目は、実行せずにキューから外します。次の NACK、推定の変化、キューへの投入が契機です。[packages/webrtc/src/media/sender/outgoingQueue.ts:125](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:125)

**②③ 待機の前後。** pacing や probe の待機中にも打ち切り、書き込み直前にもう一度確認します。打ち切った場合は pacing の予算を消費しません。[packages/webrtc/src/media/rtpSender.ts:1269](review-diff:packages/webrtc/src/media/rtpSender.ts:1269) [packages/webrtc/src/media/rtpSender.ts:1378](review-diff:packages/webrtc/src/media/rtpSender.ts:1378)

**④ 1 回だけ精算する。** 書き込み失敗、キュー破棄、ソース切替、停止など、どの経路でも `finish()` を一度だけ通します。期限切れは `expiredPackets`、その他は `discardedPackets` に数えます。取り消し分は `droppedPackets` に計上済みなので重ねて数えません。[packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1628)

**⑤ 返却する。** [packages/webrtc/src/media/sender/retransmissionBudget.ts:201](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:201)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:558](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:558)（期限）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:597](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:597)（返却は 1 回）

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1628) → [packages/webrtc/src/media/rtpSender.ts:513](review-diff:packages/webrtc/src/media/rtpSender.ts:513) → [packages/webrtc/src/media/sender/outgoingQueue.ts:125](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:125) → [packages/webrtc/src/media/rtpSender.ts:1378](review-diff:packages/webrtc/src/media/rtpSender.ts:1378)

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:428" tabindex="0"><rect x="260" y="120" width="200" height="44" rx="6"/><text x="268" y="138">transport 交換</text><text x="268" y="155">RTT を測り直す</text></g>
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

**transport の交換。** 新しい経路の計測が届くまで、RTT は未計測の扱いです。[packages/webrtc/src/media/rtpSender.ts:428](review-diff:packages/webrtc/src/media/rtpSender.ts:428)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:701](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:701)

差分の読み順: [packages/webrtc/src/media/sender/senderStats.ts:136](review-diff:packages/webrtc/src/media/sender/senderStats.ts:136) → [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149) → [packages/webrtc/src/media/sender/retransmissionHistory.ts:203](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:203)

## 具体例: GCC で 20 個の欠落を一度に NACK する

コードを追った流れです（この例を単独で実行してはいません）。チケット 1 章の条件（pacing 600 kbps、1200 B）では、以前は 20 個の再送がすべて新規メディアより先に出て、新規メディアが 240 ms 待ちました。上限を指定した sender では次の順になります。

1. `retransmit()` が 1 個ずつ予約し、容量（上限の 500 ms 分）を超えた分は断ります（第1章）。
2. 通った再送はキューに入ります。後から来た新規メディアが追い越し、先に出る再送は最大 1 個です（第2章）。
3. 待っている間に `maxPacketAgeMs` を過ぎた再送は、書き込まずに予算を返します（第3章）。
4. 同じ番号の NACK が続いても、間隔を指定していれば重ねて送りません（第4章）。

## 判断理由

| 採用 | 見送った案と理由 |
| --- | --- |
| 上限を指定しない限り無効 | 推奨比率を既定にする案。条件で効果が大きく変わる |
| 推定がなければ割合指定は制限しない | 根拠なく絞ると回復率が下がる |
| 推定値は `availableBitrate` | `pacingBitrateBps` は probe 目標や係数を含み、過大になる |
| NACK 受信時に予約 | 書き込み後の計上では上限を超える |
| 新規メディアを常に優先 | 再送の最低枠を残す案は、測定で必要になれば追加する方針 |
| 再送も通常の送信経路 | 発端の Perch のように DTLS へ直接書くと、RTX・TWCC・pacing を通らない |

## レビュアーが確認すべき点・リスク

**挙動の互換性。** 未指定時は FIFO と破棄順が従来どおりです。最終レビューでは、400 通りの操作列で書き込みと履歴統計が変更前と完全に一致しました。`discardedPackets` だけは、上限がなくても数えます。

**libwebrtc と優先順位が逆です。** libwebrtc は映像の再送を新規映像より先に送ります。

**上限は sender 単位です。** BUNDLE の複数 sender の合計は制限せず、別 sender の音声も優先しません。

**効果は条件に依存します。** チケット 5.6 の狭帯域 300 kbps（GCC、推定に追従、8 シード）の抜粋です。

| 設定 | 送出遅延 p95 | 500 ms 内の回復 | 全体の回復 |
| --- | --- | --- | --- |
| 未指定 | 513 ms | 15.6% | 100% |
| 固定間隔のみ | 35 ms | 97.9% | 97.9% |
| 予算 + RTT 1 + 期限 | 20 ms | 92.2% | 98.0% |
| 予算 + RTT 0.5 + 期限（合否の判定に使った設定） | 34 ms | 80.0% | 92.7% |

固定間隔のみでも p95 は大きく縮み、500 ms 内の回復率は予算ありの 2 設定を上回ります。このため、改善の多くは重複した再送が減ること自体によると読めます（予算単独の寄与を切り分けた測定ではありません）。予算が追加で保証するのは、再送量の上限です。

ほかの条件では次の結果でした。

- 固定 330 kbps を送り続ける GCC では、p95 はほとんど縮まず、全体の回復率が 100% から 0〜5% 程度に落ちます（5.6 の最終値）。
- キーフレームを混ぜると p95 は縮まず、GCC の全体の回復率は約 53〜62% に下がります。
- Chrome 受信（3 試行）では p95 の改善を確認できていません。

**受信側が werift だと、断った再送が二度と要求されないことがあります。** werift の受信側は約 50 ms で NACK をやめます。

**承認時に残った軽微な指摘（未修正）。**

1. 再交渉で送れなくなった再送が、キューを出るまで予算を占めます。`isCancelled` が送信形式の変化を見ていないためです。[packages/webrtc/src/media/rtpSender.ts:1628](review-diff:packages/webrtc/src/media/rtpSender.ts:1628)
2. README に、欠落が集中するときの回復率低下の注意がありません。
3. README の「97–99%、予算なしで 99–100%」は修正前の測定値です。[packages/webrtc/README.md:649](review-diff:packages/webrtc/README.md:649)
4. `waitingRetransmissions` にリーク検査の指標がなく、一部のテストの `// Act` / `// Assert` に日本語の説明がありません。

**PR 作成時の作業。**

- チケット 5.6 の測定結果を転記します（5.3 の唯一の未チェック項目）。
- `test:interop-develop` の既存の失敗 1 件を記載します。
- `6843579cb` に入った [e2e/simulations/README.md](review-diff:e2e/simulations/README.md) と [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts](review-diff:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts) を PR に残すか決めます。どちらも整形のみで、後者は本件と無関係です。

## 検証結果

**この文書の作成時に実行したもの**（`f4b681849` と、当時は未コミットだった上記の整形差分。内容は `6843579cb` と同じ）:

| コマンド（`packages/webrtc`） | 結果 |
| --- | --- |
| `npx vitest run --retry=0`（`retransmissionBudget.test.ts`、`acceptance.test.ts`、`outgoingQueueStale.test.ts`） | 51 件成功 |

**最終レビューが記録した結果**（今回は再実行していません）:

| 検証 | 結果 |
| --- | --- |
| `type:all` / `sans-io:check` / `test:sans-io` / `sans-io:scriptc` | 成功 |
| `doc:check` / `test:types` | 成功（`test:types` の webrtc は既存ビルドを使用） |
| `packages/webrtc` の `npm test` | 6760 件成功、218 件スキップ |
| `pbt:deep`（指定 8 スイート / 予算・キューの追加 seed） | 6900 件 / 4500 件成功 |
| シミュレーション（推定に追従する 4 条件と既存の GCC 輻輳） | 成功 |
| `test:interop-develop` | 160 件成功、1 件失敗（変更前の `b9c4b6271` でも 10/10 回失敗） |

レビューでは、他パッケージの単体テスト、通常回線と固定 330 kbps のシミュレーション、Chrome 受信の測定は再実行していません。該当値はチケット 5.6 の記載です。チケットの CI は、確認した時点で `pending`（キュー待ち）でした。

シミュレーション本体は [packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:236](review-file:packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:236)、Chrome 側は [e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:1](review-file:e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:1) です。
