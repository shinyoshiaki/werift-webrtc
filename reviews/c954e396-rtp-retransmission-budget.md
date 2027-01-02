---
ide:
  viewer: review-document
  version: 1
  title: "NACK 再送の予算と GCC 送信キュー（c954e396）"
  dock: right
  baseCommit: "a0573c73377dcabb0a7392d1dbf4929941946a03"
  lineBase:
    ".": "d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
    "packages/webrtc/README.md": "working@d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
    "packages/webrtc/src/media/rtpSender.ts": "working@d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
    "packages/webrtc/src/media/sender/sendQueueTarget.ts": "working@d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
    "packages/webrtc/tests/media/sendQueue.test.ts": "working@d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
    "packages/webrtc/tests/pbt/sendQueue/sendQueueProperty.test.ts": "working@d8d3fab9c4e92b4c2eadff69f9eed47193fde2e9"
---
# NACK 再送の予算と、捨てない GCC 送信キュー（チケット c954e396）

## 概要

`werift` の送信側に、2 つの変更を入れます。

1. **NACK 再送の予算（任意、既定は無効）。** 再送が新規メディアを押し出さないように、sender ごとに上限を設けます。
2. **GCC の送信キューがメディアを捨てない（既定動作の変更、追加要件）。** 旧キューは 48 個か 500 ms を超えた映像を捨てていました。今は捨てずに、エンコーダへ早く知らせ、それでも長く待たせそうなら送信を速めます。

lightweight と disabled には送信キューがないため、2 の影響を受けません。

対象は `a0573c733`（`develop` との分岐点）から `b75880c47` までです。`b75880c47` は 2026-12-31 に最終承認されました。承認を妨げる指摘はありません。読み手に知ってほしい点は次の 3 つです。

- **2 は、設定しなくても GCC 利用者の動作を変えます。** 推定値を超えて送り続けるアプリは、パケットを失う代わりに送出遅延が増えます（「リスク」を参照）。
- **TCP 経路で書き込みが詰まると、`maxQueueTimeMs` は効きません。** README と変更履歴の遅延の説明は、この条件では成り立ちません（承認時の指摘。未修正）。
- **効果は主にシミュレーションで測りました。** 送信キューの変更は実回線で未確認です。Chrome シミュレーションは承認時に 1 件失敗し、退行ではないと判断されました。

## 追加した公開 API

| API | 内容 |
| --- | --- |
| `retransmissionBudget.bitrateRatio` | 帯域推定に対する再送の上限割合 |
| `retransmissionBudget.maxBitrateBps` | 再送の絶対上限 |
| `retransmissionBudget.maxPacketAgeMs` | 初回送信からの期限 |
| `retransmissionBudget.priority` | 上限があるとき GCC のキューから先に出すもの。`"retransmission"`（既定）か `"media"` |
| `retransmissionHistory.minRetransmitIntervalRtt` | 同一パケットの再送間隔（RTT の倍数） |
| `sender.getRetransmissionBudgetStats()` | 許可・超過・期限切れ・その他の件数と、現在の上限 |
| `sendQueue.maxQueueTimeMs` | GCC のキューで待つ平均時間の上限。既定は映像 2000 ms、音声 200 ms（音声は 200 まで） |
| `sender.onTargetBitrate` / `targetBitrate` | エンコーダに設定するビットレート（bps） |
| `sender.getSendQueueStats()` | 待機中の個数・バイト数・最古の待ち時間・流し切る時間と、あふれた量 |
| `sender.onSendQueueOverflow` | メモリ保護の上限で捨てた個数とバイト数 |

sender のオプションは [packages/webrtc/src/media/rtpSender.ts:240](review-diff:packages/webrtc/src/media/rtpSender.ts:240) と [packages/webrtc/src/media/rtpSender.ts:245](review-diff:packages/webrtc/src/media/rtpSender.ts:245)、`PeerConfig` は [packages/webrtc/src/api/peerConfig.ts:665](review-diff:packages/webrtc/src/api/peerConfig.ts:665) と [packages/webrtc/src/api/peerConfig.ts:674](review-diff:packages/webrtc/src/api/peerConfig.ts:674)、配線は [packages/webrtc/src/transceiverManager.ts:669](review-diff:packages/webrtc/src/transceiverManager.ts:669) です。`PeerConfig` の値は複製し、`setConfiguration()` の変更は以後に作る sender にだけ効きます。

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
<svg class="flow" viewBox="0 0 720 268" role="img" aria-label="変更の全体マップ">
<defs><marker id="m0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box"><rect x="10" y="10" width="200" height="44" rx="6"/><text x="18" y="28">PeerConfig / options</text><text x="18" y="45">上限とキューの指定</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:2001" tabindex="0"><rect x="260" y="10" width="200" height="44" rx="6"/><text x="268" y="28">RTCRtpSender</text><text x="268" y="45">第1章 retransmit()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193" tabindex="0"><rect x="510" y="10" width="200" height="44" rx="6"/><text x="518" y="28">RetransmissionBudget</text><text x="518" y="45">第1章 新規モジュール</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:207" tabindex="0"><rect x="10" y="100" width="200" height="44" rx="6"/><text x="18" y="118">RetransmissionHistory</text><text x="18" y="135">第4章 再送間隔</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131" tabindex="0"><rect x="260" y="100" width="200" height="44" rx="6"/><text x="268" y="118">OutgoingQueue</text><text x="268" y="135">第2・5章 順序と滞留</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:2055" tabindex="0"><rect x="510" y="100" width="200" height="44" rx="6"/><text x="518" y="118">isCancelled / finish</text><text x="518" y="135">第3章 期限と取り消し</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/senderStats.ts:149" tabindex="0"><rect x="10" y="190" width="200" height="44" rx="6"/><text x="18" y="208">SenderStatistics</text><text x="18" y="225">第4章 経路の RTT</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/sendPacer.ts:32" tabindex="0"><rect x="260" y="190" width="200" height="44" rx="6"/><text x="268" y="208">MediaPacer</text><text x="268" y="225">第5章 送る速さ</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/sendQueueTarget.ts:51" tabindex="0"><rect x="510" y="190" width="200" height="44" rx="6"/><text x="518" y="208">SendQueueTarget</text><text x="518" y="225">第6章 目標値の通知</text></g>
<path class="same" d="M210 32H260" marker-end="url(#m0)"/>
<path class="added" d="M460 32H510" marker-end="url(#m0)"/>
<path class="same" d="M290 54L150 100" marker-end="url(#m0)"/>
<path class="same" d="M360 54V100" marker-end="url(#m0)"/>
<path class="added" d="M430 54L570 100" marker-end="url(#m0)"/>
<path class="added" d="M110 190V144" marker-end="url(#m0)"/>
<path class="same" d="M360 144V190" marker-end="url(#m0)"/>
<path class="added" d="M440 144L560 190" marker-end="url(#m0)"/>
<line class="same" x1="10" y1="256" x2="34" y2="256"/>
<text x="40" y="260">変わらない</text>
<line class="added" x1="270" y1="256" x2="294" y2="256"/>
<text x="300" y="260">足した経路・緑枠は新規</text>
</svg>

[packages/webrtc/src/media/rtpSender.ts:1991](review-diff:packages/webrtc/src/media/rtpSender.ts:2001) / [packages/webrtc/src/media/sender/retransmissionBudget.ts:193](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193) / [packages/webrtc/src/media/sender/retransmissionHistory.ts:207](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:207) / [packages/webrtc/src/media/sender/outgoingQueue.ts:131](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131) / [packages/webrtc/src/media/rtpSender.ts:2045](review-diff:packages/webrtc/src/media/rtpSender.ts:2055) / [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149) / [packages/webrtc/src/media/sender/sendPacer.ts:32](review-diff:packages/webrtc/src/media/sender/sendPacer.ts:32) / [packages/webrtc/src/media/sender/sendQueueTarget.ts:41](review-diff:packages/webrtc/src/media/sender/sendQueueTarget.ts:51)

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:2001" tabindex="0"><rect x="10" y="20" width="150" height="44" rx="6"/><text x="18" y="38">NACK を受信</text><text x="18" y="55">retransmit()</text></g>
<g class="box"><rect x="200" y="20" width="150" height="44" rx="6"/><text x="208" y="38">① 履歴を引く</text><text x="208" y="55">getFor...()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193" tabindex="0"><rect x="390" y="20" width="150" height="44" rx="6"/><text x="398" y="38">② reserve()</text><text x="398" y="55">上限を判定</text></g>
<g class="box"><rect x="560" y="20" width="150" height="44" rx="6"/><text x="568" y="38">③ wrapRtx()</text><text x="568" y="55">RTX 番号を消費</text></g>
<g class="box"><rect x="560" y="120" width="150" height="44" rx="6"/><text x="568" y="138">④ dispatch</text><text x="568" y="155">送信キューへ</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:2023" tabindex="0"><rect x="390" y="120" width="150" height="44" rx="6"/><text x="398" y="138">⑤ 断る</text><text x="398" y="155">番号は使わない</text></g>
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

**① 履歴を引く。** 抑制間隔の判定（第4章）を通ったパケットだけが先へ進みます。期限切れはここで `expiredPackets` に数えて外します。[packages/webrtc/src/media/rtpSender.ts:2007](review-diff:packages/webrtc/src/media/rtpSender.ts:2017)

**② 予約する。** 上限はトークンバケットで、容量は上限レートの 500 ms 分です。1 つの NACK の全パケットは同期的に処理されるため、書き込み後の計上では守れません。そこで受信時に予約します。容量より大きいパケットも、バケットが満杯なら 1 個は通ります。[packages/webrtc/src/media/sender/retransmissionBudget.ts:193](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193)

上限の決まり方は次のとおりです。[packages/webrtc/src/media/sender/retransmissionBudget.ts:147](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:147)

| 帯域推定 | 割合のみ | 絶対値のみ | 両方 |
| --- | --- | --- | --- |
| あり | 推定 × 割合 | 絶対値 | 小さい方 |
| なし（0） | **制限しない** | 絶対値 | 絶対値 |

**③④ 通常の送信経路へ。** 計上するのは RTP ヘッダとペイロードで、RTX の 2 バイトを含みます。SRTP タグは含みません。[packages/webrtc/src/media/rtpSender.ts:1977](review-diff:packages/webrtc/src/media/rtpSender.ts:1987)

**⑤ 断る。** 履歴の保留を解くので、次の NACK で判定し直します。RTX のシーケンス番号は消費しません。[packages/webrtc/src/media/rtpSender.ts:2013](review-diff:packages/webrtc/src/media/rtpSender.ts:2023)

**⑥ 精算する。** 書き込めなければ予約を返します。返却しても容量は超えません。[packages/webrtc/src/media/sender/retransmissionBudget.ts:229](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229)

推定が下がったときは、新しい容量を超える待機中の予約を新しい側から取り消します。[packages/webrtc/src/media/sender/retransmissionBudget.ts:274](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:274) 推定器の交換やリセットはイベントを出さないので、sender 側で明示的に同期します。[packages/webrtc/src/media/rtpSender.ts:745](review-diff:packages/webrtc/src/media/rtpSender.ts:750)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:200](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:200)（上限低下）、[packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:184](review-file:packages/webrtc/tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts:184)（上限と返却の不変条件）。

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:1991](review-diff:packages/webrtc/src/media/rtpSender.ts:2001) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:193](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:193) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:173](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:173) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:274](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:274)

## 第2章 上限があるとき、GCC の送信キューは `priority` の順に出す

`bitrateRatio` か `maxBitrateBps` を指定した sender だけ、キューから出す順序が変わります。既定では待っている再送が先に出ます。lightweight と disabled には送信キューがないため、`priority` は効きません。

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
<svg class="flow" viewBox="0 0 720 180" role="img" aria-label="送信キューの順序の Before / After">
<defs><marker id="m2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131" tabindex="0"><rect x="10" y="90" width="170" height="44" rx="6"/><text x="18" y="108">① enqueue()</text><text x="18" y="125">到着順に並べる</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160" tabindex="0"><rect x="10" y="20" width="170" height="44" rx="6"/><text x="18" y="38">② firstInQueue()</text><text x="18" y="55">先に出す種別を決定</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:249" tabindex="0"><rect x="260" y="20" width="200" height="44" rx="6"/><text x="268" y="38">③ takeNext()</text><text x="268" y="55">次に出す 1 個</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1945" tabindex="0"><rect x="530" y="20" width="180" height="44" rx="6"/><text x="538" y="38">④ pacing 待ち</text><text x="538" y="55">awaitPacingBudget</text></g>
<path class="added" d="M180 36H260" marker-end="url(#m2)"/>
<path class="same" d="M180 100L260 56" marker-end="url(#m2)"/>
<path class="removed" d="M460 30H530" marker-end="url(#m2)"/>
<text x="464" y="14">常に先頭</text>
<path class="added" d="M460 54H530" marker-end="url(#m2)"/>
<text x="464" y="84">優先種別が先</text>
<line class="same" x1="10" y1="168" x2="34" y2="168"/>
<text x="40" y="172">変わらない</text>
<line class="removed" x1="140" y1="168" x2="164" y2="168"/>
<text x="170" y="172">消えた経路</text>
<line class="added" x1="270" y1="168" x2="294" y2="168"/>
<text x="300" y="172">足した経路・緑枠は新規</text>
</svg>

**① 積む。** 配列は到着順のまま保ちます。[packages/webrtc/src/media/sender/outgoingQueue.ts:131](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131)

**② 先に出す種別を決める。** sender がその時点の帯域推定を渡し、キューは取り出すたびに尋ねます。推定の有無が変われば、すでに待っている項目の順も変わります。[packages/webrtc/src/media/sender/retransmissionBudget.ts:160](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160) [packages/webrtc/src/media/rtpSender.ts:589](review-diff:packages/webrtc/src/media/rtpSender.ts:591)

| 指定 | 推定あり | 推定なし |
| --- | --- | --- |
| 上限なし（期限だけの指定を含む） | 到着順 | 到着順 |
| 割合のみ・再送優先（既定） | 再送が先 | **到着順** |
| 絶対値あり・再送優先（既定） | 再送が先 | 再送が先 |
| 上限あり・`"media"` | 新規メディアが先 | 新規メディアが先 |

割合だけの指定で推定がない間は、再送量に上限がありません。そこで再送を先に出すと新規メディアを際限なく待たせるため、到着順に戻します。

**③ 取り出す。** 優先する種別の最初の項目を選びます。メディア同士、再送同士の順序は変えません。[packages/webrtc/src/media/sender/outgoingQueue.ts:249](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:249)

**④ 追い越さないもの。** すでに pacing 待ちに入った 1 個は、どちらの優先でもそのまま先に出ます。[packages/webrtc/src/media/rtpSender.ts:1935](review-diff:packages/webrtc/src/media/rtpSender.ts:1945)

以前の版にあった「種別ごとの破棄順」は、キューが個数や時間で捨てなくなったためなくなりました（第5章）。

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:259](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:259)（種別の決定）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:333](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:333)（取り出しの順）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:532](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:532)（sender から出る順）、[packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:253](review-file:packages/webrtc/tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts:253)（到着順・両方の優先・途中の切り替えの不変条件）

差分の読み順: [packages/webrtc/src/media/sender/retransmissionBudget.ts:48](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:48) → [packages/webrtc/src/media/sender/retransmissionBudget.ts:160](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:160) → [packages/webrtc/src/media/rtpSender.ts:589](review-diff:packages/webrtc/src/media/rtpSender.ts:591) → [packages/webrtc/src/media/sender/outgoingQueue.ts:249](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:249)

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
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:222" tabindex="0"><rect x="10" y="30" width="160" height="44" rx="6"/><text x="18" y="48">① キュー内</text><text x="18" y="65">dropCancelled()</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1572" tabindex="0"><rect x="200" y="30" width="160" height="44" rx="6"/><text x="208" y="48">② pacing 前後</text><text x="208" y="65">isCancelled</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:1797" tabindex="0"><rect x="390" y="30" width="160" height="44" rx="6"/><text x="398" y="48">③ 書き込み直前</text><text x="398" y="65">isCancelled</text></g>
<g class="box"><rect x="580" y="30" width="130" height="44" rx="6"/><text x="588" y="48">DTLS 書き込み</text><text x="588" y="65">startWrite</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:2055" tabindex="0"><rect x="200" y="140" width="160" height="44" rx="6"/><text x="208" y="158">④ finish()</text><text x="208" y="175">1 回だけ精算</text></g>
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

**① キュー内。** 期限切れと取り消し済みの項目は、実行せずにキューから外します（第5章で時間による破棄をやめた後も残ります）。次の NACK、推定の変化、キューへの投入、送信形式の変更（再交渉と rollback）が契機です。旧形式の再送は書き込めないので、新しい形式のメディアを待たせず、予算もすぐ返します。[packages/webrtc/src/media/sender/outgoingQueue.ts:222](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:222)

**②③ 待機の前後。** pacing や probe の待機中にも打ち切り、書き込み直前にもう一度確認します。打ち切った場合は pacing の予算を消費しません。[packages/webrtc/src/media/rtpSender.ts:1562](review-diff:packages/webrtc/src/media/rtpSender.ts:1572) [packages/webrtc/src/media/rtpSender.ts:1787](review-diff:packages/webrtc/src/media/rtpSender.ts:1797)

**④ 1 回だけ精算する。** 書き込み失敗、キューのあふれ、ソース切替、停止など、どの経路でも `finish()` を一度だけ通します。期限切れは `expiredPackets`、その他は `discardedPackets` に数えます。取り消し分は `droppedPackets` に計上済みなので重ねて数えません。[packages/webrtc/src/media/rtpSender.ts:2045](review-diff:packages/webrtc/src/media/rtpSender.ts:2055)

**⑤ 返却する。** [packages/webrtc/src/media/sender/retransmissionBudget.ts:229](review-diff:packages/webrtc/src/media/sender/retransmissionBudget.ts:229)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:756](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:756)（期限）、[packages/webrtc/tests/media/retransmissionBudget.test.ts:795](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:795)（返却は 1 回）

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:2045](review-diff:packages/webrtc/src/media/rtpSender.ts:2055) → [packages/webrtc/src/media/rtpSender.ts:761](review-diff:packages/webrtc/src/media/rtpSender.ts:766) → [packages/webrtc/src/media/sender/outgoingQueue.ts:222](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:222) → [packages/webrtc/src/media/rtpSender.ts:1787](review-diff:packages/webrtc/src/media/rtpSender.ts:1797)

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
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:207" tabindex="0"><rect x="510" y="20" width="200" height="44" rx="6"/><text x="518" y="38">③ getForRetransmission</text><text x="518" y="55">間隔を判定</text></g>
<g class="box"><rect x="510" y="120" width="200" height="44" rx="6"/><text x="518" y="138">④ suppressed</text><text x="518" y="155">今回は送らない</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:634" tabindex="0"><rect x="260" y="120" width="200" height="44" rx="6"/><text x="268" y="138">transport 交換</text><text x="268" y="155">RTT を測り直す</text></g>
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

**③④ 判定する。** 書き込み待ちの再送があれば、同じパケットは重ねて送りません。これは、どちらかの間隔を指定した場合と、**GCC のキューを通る場合（指定がなくても）**に働きます。以前は、待っている間に NACK が来るたびに同じ再送がキューに増えていました。断った分は既存の `suppressed` に数えます。[packages/webrtc/src/media/sender/retransmissionHistory.ts:207](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:207)

**transport の交換。** 新しい経路の計測が届くまで、RTT は未計測の扱いです。[packages/webrtc/src/media/rtpSender.ts:632](review-diff:packages/webrtc/src/media/rtpSender.ts:634)

キューを通るかどうかは sender が渡します。[packages/webrtc/src/media/rtpSender.ts:1996](review-diff:packages/webrtc/src/media/rtpSender.ts:2006)

確認方法: [packages/webrtc/tests/media/retransmissionBudget.test.ts:908](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:908)（間隔）、[packages/webrtc/tests/media/sendQueue.test.ts:182](review-file:packages/webrtc/tests/media/sendQueue.test.ts:205)（待機中の再送を重ねない）

差分の読み順: [packages/webrtc/src/media/sender/senderStats.ts:136](review-diff:packages/webrtc/src/media/sender/senderStats.ts:136) → [packages/webrtc/src/media/sender/senderStats.ts:149](review-diff:packages/webrtc/src/media/sender/senderStats.ts:149) → [packages/webrtc/src/media/sender/retransmissionHistory.ts:207](review-diff:packages/webrtc/src/media/sender/retransmissionHistory.ts:207)

## 第5章 GCC の送信キューは、捨てずに速く送る

30 kB のキーフレームは 300 kbps の回線では流し切るのに 0.7 秒以上かかります。旧キューは 500 ms を超えた分を捨てたので、キーフレームは必ず欠けました。捨てたパケットは送信履歴に入らず、NACK でも戻りません。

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
<svg class="flow" viewBox="0 0 720 220" role="img" aria-label="送信キューの滞留の Before / After">
<defs><marker id="m5" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131" tabindex="0"><rect x="10" y="20" width="150" height="44" rx="6"/><text x="18" y="38">① enqueue()</text><text x="18" y="55">待ちの合計を更新</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:193" tabindex="0"><rect x="200" y="20" width="160" height="44" rx="6"/><text x="208" y="38">② drainRateBps()</text><text x="208" y="55">間に合う速さ</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/media/sender/sendPacer.ts:32" tabindex="0"><rect x="400" y="20" width="150" height="44" rx="6"/><text x="408" y="38">③ acquire()</text><text x="408" y="55">速い方で待つ</text></g>
<g class="box"><rect x="590" y="20" width="120" height="44" rx="6"/><text x="598" y="38">DTLS 書き込み</text><text x="598" y="55">全部を送る</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:279" tabindex="0"><rect x="200" y="130" width="160" height="44" rx="6"/><text x="208" y="148">④ overflow()</text><text x="208" y="165">全部捨てて通知</text></g>
<g class="box"><rect x="400" y="130" width="150" height="44" rx="6"/><text x="408" y="148">時間・個数超過</text><text x="408" y="165">古いものを破棄</text></g>
<path class="added" d="M160 42H200" marker-end="url(#m5)"/>
<path class="added" d="M360 42H400" marker-end="url(#m5)"/>
<path class="same" d="M550 42H590" marker-end="url(#m5)"/>
<path class="added" d="M85 64V152H200" marker-end="url(#m5)"/>
<text x="16" y="180">16 MiB 超（音声 1 MiB）</text>
<path class="removed" d="M130 64L400 140" marker-end="url(#m5)"/>
<text x="290" y="104">以前: 48 個 / 500 ms 超</text>
<line class="same" x1="10" y1="208" x2="34" y2="208"/>
<text x="40" y="212">変わらない</text>
<line class="removed" x1="140" y1="208" x2="164" y2="208"/>
<text x="170" y="212">消えた経路</text>
<line class="added" x1="270" y1="208" x2="294" y2="208"/>
<text x="300" y="212">足した経路・緑枠は新規</text>
</svg>

**① 積む。** 個数・バイト数・投入時刻の合計を保ち、待ちの平均をいつでも計算できるようにします。待機中のパディングは、同じ目的の新しいものに置き換えます。[packages/webrtc/src/media/sender/outgoingQueue.ts:131](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131)

**② 間に合う速さを求める。** `待機バイト ÷ (maxQueueTimeMs − 平均の待ち時間)` です。libwebrtc のペーサーと同じ考え方で、映像の 2000 ms も同じ値です。[packages/webrtc/src/media/sender/outgoingQueue.ts:193](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:193)

**③ 速い方で送る。** 通常のペーシングと②の大きい方を使います。待っている間に滞留が増えることがあるので、短い待ちごとに計算し直します。推定がなくペーシングしないときは、これまでどおり待ちません。[packages/webrtc/src/media/sender/sendPacer.ts:32](review-diff:packages/webrtc/src/media/sender/sendPacer.ts:32) [packages/webrtc/src/media/rtpSender.ts:1935](review-diff:packages/webrtc/src/media/rtpSender.ts:1945)

**④ メモリ保護。** 映像 16 MiB、音声 1 MiB を超えたら、待機中のものをまとめて捨て、`onSendQueueOverflow` を 1 回出します。一部だけ残しても復号できないためです。書き込みが止まったときの備えで、ふだんは届きません。[packages/webrtc/src/media/sender/outgoingQueue.ts:279](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:279)

ソース切替・停止・期限切れ再送の破棄は、従来どおり働きます。

確認方法: [packages/webrtc/tests/media/sendQueue.test.ts:127](review-file:packages/webrtc/tests/media/sendQueue.test.ts:150)（30 kB が全部、加速せずに届く）、[packages/webrtc/tests/media/sendQueue.test.ts:151](review-file:packages/webrtc/tests/media/sendQueue.test.ts:174)（間に合わなければ加速する）、[packages/webrtc/tests/media/sendQueue.test.ts:266](review-file:packages/webrtc/tests/media/sendQueue.test.ts:289)（あふれた後も送信が続く）、[packages/webrtc/tests/pbt/sendQueue/sendQueueProperty.test.ts:56](review-file:packages/webrtc/tests/pbt/sendQueue/sendQueueProperty.test.ts:62)（どんな負荷でも平均の待ちが上限内）

差分の読み順: [packages/webrtc/src/media/sender/outgoingQueue.ts:131](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:131) → [packages/webrtc/src/media/sender/outgoingQueue.ts:193](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:193) → [packages/webrtc/src/media/rtpSender.ts:1935](review-diff:packages/webrtc/src/media/rtpSender.ts:1945) → [packages/webrtc/src/media/sender/sendPacer.ts:32](review-diff:packages/webrtc/src/media/sender/sendPacer.ts:32) → [packages/webrtc/src/media/sender/outgoingQueue.ts:279](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:279)

## 第6章 滞留したら、加速より先にエンコーダへ知らせる

第5章の加速は推定値を超えて送るので、回線を混雑させることがあります。そこで、ネットワークからの反応を待たずに分かるキューの長さを使い、先にエンコーダの出力を下げてもらいます。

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
<svg class="flow" viewBox="0 0 720 205" role="img" aria-label="目標ビットレートの通知経路">
<defs><marker id="m6" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--review-muted)"/></marker></defs>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:701" tabindex="0"><rect x="10" y="20" width="160" height="44" rx="6"/><text x="18" y="38">① キューが変化</text><text x="18" y="55">同じターンで 1 回</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/sender/sendQueueTarget.ts:51" tabindex="0"><rect x="210" y="20" width="170" height="44" rx="6"/><text x="218" y="38">② update()</text><text x="218" y="55">滞留から割合を決定</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/media/rtpSender.ts:350" tabindex="0"><rect x="420" y="20" width="170" height="44" rx="6"/><text x="428" y="38">③ onTargetBitrate</text><text x="428" y="55">エンコーダ向け</text></g>
<g class="box"><rect x="420" y="120" width="170" height="44" rx="6"/><text x="428" y="138">onAvailableBitrate</text><text x="428" y="155">レイヤー選択向け</text></g>
<g class="box"><rect x="10" y="120" width="160" height="44" rx="6"/><text x="18" y="138">帯域推定が変化</text><text x="18" y="155">GCC</text></g>
<path class="added" d="M170 42H210" marker-end="url(#m6)"/>
<path class="added" d="M380 42H420" marker-end="url(#m6)"/>
<path class="same" d="M170 142H420" marker-end="url(#m6)"/>
<path class="added" d="M140 120L230 64" marker-end="url(#m6)"/>
<text x="210" y="162">滞留しても下げない</text>
<line class="same" x1="10" y1="193" x2="34" y2="193"/>
<text x="40" y="197">変わらない</text>
<line class="added" x1="270" y1="193" x2="294" y2="193"/>
<text x="300" y="197">足した経路・緑枠は新規</text>
</svg>

**① きっかけ。** 1 フレームのパケットは同じターンにまとめて積まれるので、通知の判定はターンの終わりに 1 回だけ行います。[packages/webrtc/src/media/rtpSender.ts:699](review-diff:packages/webrtc/src/media/rtpSender.ts:701)

**② 目標を決める。** 値は「推定値に対する割合」で持ちます。[packages/webrtc/src/media/sender/sendQueueTarget.ts:41](review-diff:packages/webrtc/src/media/sender/sendQueueTarget.ts:51)

| 流し切るのにかかる時間 | 目標値 |
| --- | --- |
| 100 ms 未満 | 推定値に戻す |
| 100〜300 ms | 今の割合を保つ |
| 300 ms 超 | 超えた分を 1 秒で流せる値まで下げる。下限は推定値の 50% |
| 1 回の書き込みが 300 ms を超えて終わらない | 推定値の 10%。流れ切る（100 ms 未満）まで保つ |

下げるのは 10% 以上動くときだけです。滞留中に推定値が変わると、目標も同じ割合で動きます。

**③ 通知する。** 推定が変わったときは、目標値を更新してから `onAvailableBitrate`、`onTargetBitrate` の順に通知します。どちらのリスナーで読む `targetBitrate` も新しい値です。停止後の `targetBitrate` は 0 です。リスナーが例外を投げてもログに残し、送信は続けます。[packages/webrtc/src/media/rtpSender.ts:350](review-diff:packages/webrtc/src/media/rtpSender.ts:350)

`onAvailableBitrate`、ペーシング、再送予算は下げません。推定値を下げると、レイヤー選択が揺れ、キューの流れも遅くなるためです。lightweight では、目標値は常に推定値と同じです。

**TCP でも無効にしません。** TURN over TCP では、接続の詰まりがキューの長さに表れるので、この通知が役に立ちます。ただし接続が数秒止まると、キューが捨てなくなった分だけ映像が遅れます。表の最後の行はその対策です。

| 1.2 Mbps を TURN over TCP で送信中に停止（各 6 回の平均） | 旧 | 新・推定値に従う | 新・目標値に従う |
| --- | --- | --- | --- |
| 3 秒停止: 1 秒以上古い映像しかない時間 | 2.7 秒 | 6.5 秒 | 3.7 秒 |
| 8 秒停止: 同 | 8.1 秒 | 18 秒以上 | 9.7 秒 |
| 届かなかったパケット（3 秒 / 8 秒） | 410 / 1220 | 0 / 0 | 0 / 0 |

確認方法: [packages/webrtc/tests/media/sendQueue.test.ts:81](review-file:packages/webrtc/tests/media/sendQueue.test.ts:81)（値の決まり方）、[packages/webrtc/tests/media/sendQueue.test.ts:233](review-file:packages/webrtc/tests/media/sendQueue.test.ts:256)（同じターンに 1 回通知し、流れたら戻る）、[packages/webrtc/tests/media/sendQueue.test.ts:209](review-file:packages/webrtc/tests/media/sendQueue.test.ts:232)（lightweight）

差分の読み順: [packages/webrtc/src/media/rtpSender.ts:589](review-diff:packages/webrtc/src/media/rtpSender.ts:591) → [packages/webrtc/src/media/rtpSender.ts:699](review-diff:packages/webrtc/src/media/rtpSender.ts:701) → [packages/webrtc/src/media/sender/sendQueueTarget.ts:41](review-diff:packages/webrtc/src/media/sender/sendQueueTarget.ts:51) → [packages/webrtc/src/media/rtpSender.ts:350](review-diff:packages/webrtc/src/media/rtpSender.ts:350)

## 具体例

### GCC で 20 個の欠落を一度に NACK する

チケット 1 章の条件（pacing 600 kbps、1200 B）です。以前は 20 個の再送がすべて新規メディアより先に出て、新規メディアが 240 ms 待ちました。`bitrateRatio: 0.2` を指定し、推定も 600 kbps とすると次の順になります。

1. 上限は 120 kbps、容量はその 500 ms 分の 7,500 B です。`retransmit()` は 1 個ずつ予約し、**6 個を通して残りを断ります**（第1章）。
2. 既定の再送優先では、通った 6 個が新規メディアより先に出ます。`priority: "media"` なら、先に出る再送は最大 1 個です（第2章）。
3. 待っている間に `maxPacketAgeMs` を過ぎた再送は、書き込まずに予算を返します（第3章）。
4. 待っている再送と同じ番号の NACK が続いても、重ねて送りません（第4章）。

再送優先での新規メディアの待ちは、6 個を 600 kbps で流す時間から**約 95 ms** と計算できます（実測ではありません）。個数は [packages/webrtc/tests/media/retransmissionBudget.test.ts:426](review-file:packages/webrtc/tests/media/retransmissionBudget.test.ts:426) が確かめています。

### 推定 300 kbps で 30 kB のキーフレームを送る

ペーシングは 330 kbps、1200 B を 25 個、一度に積みます。値は [packages/webrtc/tests/media/sendQueue.test.ts:127](review-file:packages/webrtc/tests/media/sendQueue.test.ts:150) と [packages/webrtc/tests/media/sendQueue.test.ts:233](review-file:packages/webrtc/tests/media/sendQueue.test.ts:256) で確かめています。

1. 先頭の 1 個が書き込みに進み、24 個（28,896 B）が待ちます。流し切るのに約 700 ms かかる量です。
2. 同じターンのうちに、目標値が 300 kbps から**約 168 kbps** に下がります（第6章）。`onAvailableBitrate` は出ません。
3. 2 秒以内に流し切れるので加速せず、25 個すべてが順番どおりに届きます（第5章）。旧キューでは 500 ms を超えた分が消えていました。
4. 滞留が 100 ms 分を切ると、目標値は 300 kbps に戻ります。

## 判断理由

| 採用 | 見送った案と理由 |
| --- | --- |
| 予算は、上限を指定しない限り無効 | 推奨比率を既定にする案。条件で効果が大きく変わる |
| 推定がなければ割合指定は制限しない | 根拠なく絞ると回復率が下がる |
| 予算の推定値は `availableBitrate` | `pacingBitrateBps` は probe 目標や係数を含み、過大になる |
| NACK 受信時に予約 | 書き込み後の計上では上限を超える |
| 優先順を `priority` で選べるようにし、既定は再送優先 | 当初の「新規メディアを常に優先」。キーフレームの後ろで再送が期限切れになり、復号できるフレームが大きく減った |
| 再送も通常の送信経路 | 発端の Perch のように DTLS へ直接書くと、RTX・TWCC・pacing を通らない |
| 待ちが 2 秒を超えそうなら加速 | pion のような上限のない FIFO。送りすぎが続くと遅延が際限なく伸びる |
| 目標値を別のイベントで通知 | `onAvailableBitrate` 自体を下げる案。レイヤー選択とペーシングにも影響する |
| 定数は 300 / 100 ms、下限 50% | 150 / 50 ms と下限 25% も測ったが、差が測定の揺れと区別できなかった。1 秒は変えて試していない |

## レビュアーが確認すべき点・リスク

### 送信キューの変更で良くなる点と悪くなる点

werift 同士、片道 40 ms、1% ランダム損失、12 シードの平均です。旧は `ba89c298f`、新はその上に第5・6章を加えた版です。「推定」は `onAvailableBitrate`、「目標」は `onTargetBitrate` にエンコーダが従う場合です。「復号可」は、書き込みから期限内に、復号に必要なパケットがそろったフレームの割合です。

| 条件 | 復号可 500 ms 内（旧・推定 / 新・推定 / 新・目標） | 復号可 1000 ms 内（同じ順） | 送出遅延 p95 ms（同じ順） |
| --- | --- | --- | --- |
| 300 kbps・10 kB キーフレーム | 41.4% / 97.6% / 92.5% | 49.2% / 100.0% / 97.8% | 492 / 217 / 219 |
| 300 kbps・30 kB キーフレーム | 0.0% / 57.0% / **92.2%** | 0.0% / 96.6% / 99.8% | 513 / 730 / 739 |
| 同上（4 秒ごと） | 0.0% / 39.1% / 65.5% | 0.0% / 66.0% / 71.7% | 505 / 726 / 651 |
| 1.5 Mbps → 400 kbps に急減 | 1.6% / 1.5% / 12.3% | 26.9% / **12.6%** / 62.1% | 497 / 880 / 583 |
| 固定 330 kbps（どちらにも従わない） | 0.0% / 6.2% | 6.2% / 35.6% | 539 / 1382 |
| 4 Mbps に 1 Mbps・60 kB キーフレーム | 0.0% / 100.0% / 100.0% | 0.0% / 100.0% / 100.0% | 1 / 1 / 1 |

- **悪化 1: 推定値に従うままのアプリ。** 容量が急減すると、1 秒以内に復号できる割合が 26.9% から 12.6% に下がります。`onTargetBitrate` に切り替えると 62.1% です。
- **悪化（TCP）: 接続が数秒止まったとき。** 推定値に従うままだと、映像の遅れが旧の 2 倍以上続きます（第6章の表）。
- **悪化 2: 推定を無視して送り続けるアプリ。** 送出遅延の中央値が約 0.5 秒から 0.9 秒に増えます。`maxQueueTimeMs` を短くすると抑えられますが、推定値を超えて送る量が増えます。
- 目標値に従うと画質側の代償があります。30 kB の条件で、生成ビットレートは 278 から 227 kbps に下がりました。
- 最後の行のとおり、帯域に余裕があっても、旧キューは 48 個を超えるキーフレームを捨てていました。
- 10 kB の行の 97.6% と 92.5% の差は、測定ごとの揺れの範囲とみています。同じ設定でも 10 ポイント以上動く条件がありました。

README と変更履歴は、エンコーダには `onTargetBitrate` を使うよう案内しています。[packages/webrtc/README.md:723](review-diff:packages/webrtc/README.md:724)

### TCP 経路では待ち時間に上限がない

`bandwidthEstimator: "gcc"` で ICE-TCP か TURN over TCP / TLS を使い、書き込みが詰まる場合です。TCP の送信はソケットの完了を待つので、第5章の加速で速さを上げても書き込みは進みません。次は承認レビューの実測で、書き込みが回線速度で完了するモックを使った、映像の書き込み完了までの遅延の中央値です。

| 条件 | 変更前の GCC | 現在の GCC | lightweight（既定） |
| --- | --- | --- | --- |
| 300 kbps に 1 Mbps を 16 秒送り続ける | 約 0.4 秒（約 7 割を破棄） | 10 秒超まで増え続ける | 10 秒超まで増え続ける |
| 3 秒の停止の後、`onTargetBitrate` に従う | 約 0.1 秒に戻る | 約 4 秒で 20 ms に戻る | （目標値は下がらない） |
| 同じ停止の後、従わない | 約 0.1 秒に戻る | 9 秒後も約 1.5 秒 | 9 秒後も約 1.3 秒 |

- 仕様（時間では捨てず、メモリ保護の上限だけ）どおりで、lightweight と同じ挙動です。`onTargetBitrate` に従えば回復します。
- README の「平均で最大 `maxQueueTimeMs`」[packages/webrtc/README.md:728](review-diff:packages/webrtc/README.md:729) と、変更履歴の「up to about 1.5 s」は、この条件では成り立ちません。
- 実際の TCP はカーネルの送信バッファも挟むので、数値は変わりえます。

### 承認時に残った軽微な点

- 再送が待っている間は、投入のたびにキュー全体を走査して配列を作り直します。[packages/webrtc/src/media/sender/outgoingQueue.ts:178](review-diff:packages/webrtc/src/media/sender/outgoingQueue.ts:178)
- RTX の番号は NACK の処理時に割り当てるので、後で捨てた再送は受信側の統計で損失に見えます（チケット 4 章で許容済み）。[packages/webrtc/src/media/rtpSender.ts:2027](review-diff:packages/webrtc/src/media/rtpSender.ts:2037)
- 期限を指定しない GCC では、受信側が要求をやめた後の再送も書かれることがあります（仕様）。
- `packages/webrtc/AGENTS.md` の Do 6 の一覧に `sendQueue/` がありません。
- 変更履歴の「Behavior changes」節に、GCC 送信キューの動作変更がありません（項目内には明記されています）。

### 再送予算の効果と限界

送信キューの変更後に、GCC、2% 損失で測り直した結果です（狭帯域 300 kbps、推定に追従、24 シード）。

| 設定 | 復号可 500 ms 内 / p95（10 kB キーフレーム） | 同（30 kB キーフレーム） |
| --- | --- | --- |
| 未指定 | 85.2% / 267 ms | 54.3% / 782 ms |
| RTT 1 倍の間隔のみ | 93.1% / 215 ms | 57.6% / 758 ms |
| 予算 + RTT 1 + 期限・新規優先 | 72.0% / 198 ms | 26.2% / 732 ms |
| 予算 + RTT 1 + 期限・再送優先（既定） | 96.7% / 198 ms | 58.1% / 751 ms |

- **既定の再送優先は、変更後も妥当です。** 新規優先との差は、10 kB で +24.7 ± 3.8、30 kB で +31.9 ± 3.4 ポイントでした。libwebrtc の映像の順とも同じです。
- **予算は回復率を上げる機能ではありません。** 間隔の指定だけでも、復号できる割合は同程度です。予算が加えるのは再送量の上限です。
- 未指定の 10 kB の値は、変更前の 13.8% から 85.2% に上がりました。待機中の再送を重ねなくなったことと、捨てなくなったことによります。
- `maxBitrateBps` だけを大きく指定すると、推定に追従しないため新規メディアが長く待つことがあります。README は `bitrateRatio` の併用を勧めています。
- 受信側が werift だと、断った再送が二度と要求されないことがあります。約 50 ms で NACK をやめるためです。
- Chrome 受信（24 試行、**送信キューの変更前**）では、再送優先と新規優先の差は +5.4 ± 6.1 ポイントで、優劣を確認できていません。

**指標の限界。** 復号可はパケットの到着から計算した値です。実際のデコードや画質は見ていません。

### 前回までの指摘への対応

- **再交渉で送れなくなった再送が残る（修正済み）。** 送信形式が変わったら、rollback も含めて、同じターンのうちにキューと予算から外します（第3章）。
- **`onAvailableBitrate` の中で読む `targetBitrate` が古い（修正済み）。** 目標値を先に更新します（第6章）。
- **README の注意不足（修正済み）。** 狭帯域で欠落が集中すると回復率が大きく下がること（lightweight・30 kB キーフレームで 34% → 14〜15%）を追記しました。[packages/webrtc/README.md](review-diff:packages/webrtc/README.md)
- **リーク検査の指標とテストの説明（修正済み）。** `sender.waitingRetransmissions` を指標に加え、このブランチで足したテストの `// Act` / `// Assert` すべてに日本語の説明を付けました。[packages/webrtc/tests/pbt/leak/leakProbe.ts](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts)

### PR 作成時の作業

- チケット 5.6 と 7.5 の測定結果を転記します（5.3 の唯一の未チェック項目）。
- Chrome シミュレーションが外れ値で失敗しうることを書きます。
- TCP 経路の制限を README と変更履歴に追記するかを決めます（承認レビューは追記を勧めています）。
- [packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts](review-diff:packages/webrtc/tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts) の import 順だけの変更を PR に残すかを決めます。本件とは無関係です。

## 検証結果

**書き込みの停止への対応（第6章の 10%）を加えた後に実行したもの**: `npm run type`、`sans-io:check`、`test:sans-io`、`sans-io:scriptc`、`packages/webrtc` の全テスト、`sendQueue` の `pbt:deep`、`simulations/send-queue`（12 シード）がすべて成功しました。この変更はまだレビューを受けていません。

次の表は、承認レビューが `b75880c47` で実行した結果の記録です。この文書の作成では、テストを実行していません。

| 検証 | 結果 |
| --- | --- |
| `npm run type`、`sans-io:check`、`test:sans-io`、`native:check` | 成功 |
| `sans-io:scriptc` | 成功（243 ファイル、blocker 0） |
| `packages/webrtc` の全テスト（3 分割で 1535 / 3267 / 4180 件） | 成功 |
| `test:interop-develop`（161 件） | 成功 |
| `test:types --workspace import-test` | 成功 |
| 独立したシードの PBT（`outgoingQueue` 150、`sendQueue`・`retransmissionBudget`・`retransmissionHistory` 各 60 シード） | 成功 |
| `simulations/send-queue`（4 シード） | 成功。30 kB キーフレームの復号可（500 ms 内）は、推定 59% / 目標 93% |
| 生成文書の作り直し | 差はコピー先の違いによるリンク先の表記だけ |
| Chrome の `gccTwccChrome` | 成功 |
| Chrome の `retransmissionBudgetChrome` | **失敗**（54.3 ms、許容 53.0 ms） |

**Chrome シミュレーションの失敗。** 24 シード中、再送優先の 4 回で仮想回線のキューが埋まったままになり、平均 p95 が許容を超えました。[e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:135](review-diff:e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:135) 測り直すと、同じ状態は `develop` でも未指定 1/24、固定間隔 80 ms 1/24 で起き、変更後の再送優先は 0/24 でした。予算ありで頻度が増えないことまでは、この試行数では示せていません。

**未確認:** 通常のブラウザ E2E 一式、`packages/webrtc` 以外の単体テスト（`src` の変更なし）、実回線と実エンコーダ、werift 同士の再送予算シミュレーションの再実行。チケットの CI は `cancelled` のままです。

シミュレーション本体は [packages/webrtc/simulations/send-queue/sendQueue.sim.test.ts:157](review-file:packages/webrtc/simulations/send-queue/sendQueue.sim.test.ts:157) と [packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:261](review-file:packages/webrtc/simulations/retransmission-budget/retransmissionBudget.sim.test.ts:261)、Chrome 側は [e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:54](review-file:e2e/simulations/tests/retransmissionBudgetChrome.sim.test.ts:54) です。全条件の表はチケット 5.6 と 7.5 にあります。
