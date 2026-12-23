---
ide:
  viewer: review-document
  version: 1
  title: "ICE: connectivity check の再送期限の見直しと triggered check"
  dock: right
  baseCommit: "cb42d9b963eb7b719edb03a7e18e5c8c0cae144b"
  lineBase:
    ".": "cb42d9b963eb7b719edb03a7e18e5c8c0cae144b"
---
# ICE: UDP connectivity check の再送期限の見直しと triggered check

## 1. 概要

UDP の connectivity check は、5 回の送信を最初の 0.75 秒に詰め込み、1.55 秒で失敗していました。高 RTT や初期の損失バーストがあると、使える経路でも落ちていました。再送を RFC 8445 §14.3 に沿う **500 / 1000 / 2000 / 2000 / 2000 ms(寿命 7.5 秒)** に変え、相手の check が届いた In-Progress の pair は**すぐに check し直す**ようにしました。

引き換えに、到達できない経路の失敗判定は遅くなります。regular nomination の応答がすべて失われた場合、`connect()` の reject は約 4.65 秒から約 22.5 秒に延びます。

対象はベースブランチ `develop`(merge-base `b9c4b6271`)との差分で、head は `cb42d9b96` です。差分の大部分は生成ドキュメント、テスト、Firefox の実行記録です。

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
<g class="box new"><rect x="385" y="106" width="200" height="46" rx="6"/><text x="395" y="125">PairCheck (新規)</text><text x="395" y="142">章 4</text></g>
<g class="box new"><rect x="135" y="106" width="200" height="46" rx="6"/><text x="145" y="125">RTO policy (新規)</text><text x="145" y="142">章 3</text></g>
<g class="box"><rect x="260" y="192" width="200" height="46" rx="6"/><text x="270" y="211">Transaction</text><text x="270" y="228">章 3 4</text></g>
<path class="added" d="M210 43H260" marker-end="url(#m0)"/>
<path class="added" d="M320 66L250 106" marker-end="url(#m0)"/>
<path class="added" d="M400 66L450 106" marker-end="url(#m0)"/>
<path class="added" d="M580 66L520 106" marker-end="url(#m0)"/>
<path class="added" d="M460 152L400 192" marker-end="url(#m0)"/>
<path class="same" d="M260 152L320 192" marker-end="url(#m0)"/>
</svg>

緑の枠と線が、追加した部品と経路です。

## 3. 再送ポリシーを 1 か所にまとめた

**結論:** live と provisional の checklist が、同じ純関数から再送の設定を得ます。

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
<svg class="f" viewBox="0 0 720 190" width="100%" role="img" aria-label="再送スケジュールの Before と After">
<defs><marker id="m1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:3478" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① checkRequestOptions</text><text x="20" y="56">ice.ts:3478</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/connectivityCheck.ts:140" tabindex="0"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">② policy 関数</text><text x="275" y="56">connectivityCheck.ts:140</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/stun/transaction.ts:337" tabindex="0"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">③ Transaction.retry</text><text x="530" y="56">transaction.ts:337</text></g>
<path class="added" d="M200 43H265" marker-end="url(#m1)"/>
<path class="added" d="M455 43H520" marker-end="url(#m1)"/>
<path class="removed" d="M105 66V92H615V66" marker-end="url(#m1)"/>
<text x="230" y="108">retransmissions: 4 だけを渡す(削除)</text>
<text x="10" y="138">Before 送信: 0 / 0.05 / 0.15 / 0.35 / 0.75 s → 失敗 1.55 s</text>
<text x="10" y="158">After  送信: 0 / 0.5 / 1.5 / 3.5 / 5.5 s → 失敗 7.5 s</text>
<text x="10" y="180">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① `checkRequestOptions` は、checklist の Waiting と In-Progress の数、`pair.rtt`、利用者の設定をポリシー関数へ渡します。`retransmissionsSent` の数え方は変わりません。[packages/ice/src/ice.ts:3478](review-diff:packages/ice/src/ice.ts:3478)

② UDP の初回 RTO は `max(500 ms, 20 ms × 負荷, min(maxMs, 2 × RTT + 200 ms))` です。負荷の下限は `maxMs` で削りません。TCP は従来どおり 1 回送って 3 秒待ちます。[packages/ice/src/connectivityCheck.ts:140](review-diff:packages/ice/src/connectivityCheck.ts:140)

③ 待ち時間の倍増に上限 `maxResponseTimeout` を加えました。未指定なら従来どおり上限がないので、gathering、TURN、consent の動きは変わりません。[packages/ice/src/stun/transaction.ts:337](review-diff:packages/ice/src/stun/transaction.ts:337)、型は [packages/ice/src/types/model.ts:26](review-diff:packages/ice/src/types/model.ts:26)

**確認方法:** 既定スケジュールの実時間テストは [packages/ice/tests/ice/connectivity-check-rto.test.ts](review-file:packages/ice/tests/ice/connectivity-check-rto.test.ts)、性質テストは [packages/ice/tests/pbt/checkRto/checkRtoProperty.test.ts](review-file:packages/ice/tests/pbt/checkRto/checkRtoProperty.test.ts) です。

**差分の読み順:** ② → ③ → ①。

## 4. In-Progress の pair に triggered check を実装した

**結論:** 相手の check を受けたら、次の再送を待たずに新しいトランザクションを送ります。

再送間隔を広げただけでは、NAT の背後で先に始めた側が、相手の check を受けても最大 2 秒待ちます。相手が最後の送信より後に始めると、相手が有効と判断した pair を失敗にすることもありました。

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
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:3918" tabindex="0"><rect x="10" y="70" width="190" height="46" rx="6"/><text x="20" y="89">① 相手の check を受信</text><text x="20" y="106">ice.ts:3918</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:118" tabindex="0"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">② PairCheck.trigger</text><text x="275" y="56">pairCheck.ts:118</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/pairCheck.ts:142" tabindex="0"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">③ 新しい request</text><text x="530" y="56">pairCheck.ts:142</text></g>
<g class="box"><rect x="265" y="130" width="190" height="46" rx="6"/><text x="275" y="149">次の再送を待つ</text><text x="275" y="166">最大 2 s</text></g>
<path class="added" d="M200 80L265 50" marker-end="url(#m2)"/>
<path class="added" d="M455 43H520" marker-end="url(#m2)"/>
<path class="removed" d="M200 106L265 146" marker-end="url(#m2)"/>
<text x="470" y="100">旧 request は再送を止め、応答は受ける</text>
<text x="10" y="194">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① live と provisional の両方で、pair が In-Progress なら `pair.triggerCheck` を呼びます。[packages/ice/src/ice.ts:3918](review-diff:packages/ice/src/ice.ts:3918)、[packages/ice/src/provisional.ts:710](review-diff:packages/ice/src/provisional.ts:710)

② 連続する trigger は間隔を空けます(20 ms から倍増)。最初のトランザクションの寿命を過ぎたら新しく始めないので、応答が来ない pair も寿命の 2 倍(既定 15 秒)以内に失敗します。TCP は対象外です。[packages/ice/src/pairCheck.ts:118](review-diff:packages/ice/src/pairCheck.ts:118)

③ 旧トランザクションは `stopRetransmissions` で再送だけを止め、応答は期限まで受け付けます。RTT が RTO より長い経路でやり直しが続くのを防ぐためです。[packages/ice/src/pairCheck.ts:142](review-diff:packages/ice/src/pairCheck.ts:142)、[packages/ice/src/stun/transaction.ts:324](review-diff:packages/ice/src/stun/transaction.ts:324)

あわせて、再送したトランザクションからは RTT を記録しません(Karn の方法)。再送の待ち時間が RTT に入ると、consent の期限と `currentRoundTripTime` が膨らむためです。[packages/ice/src/pairCheck.ts:170](review-diff:packages/ice/src/pairCheck.ts:170)

**実測**(offerer 側に NAT フィルタ、answer 適用から DataChannel が開くまで、3 回の中央値。チケットの記録):

| answer の適用時刻 | develop | スケジュール変更のみ | 本変更 |
| ---: | ---: | ---: | ---: |
| 100 ms | 68 ms | 412 ms | 39 ms |
| 1,000 ms | 2,510 ms | 515 ms | 29 ms |
| 1,600 ms | 29 ms | 1,929 ms | 28 ms |
| 7,000 ms | 28 ms | 2,511 ms | 28 ms |

**確認方法:** [packages/ice/tests/ice/triggered-check.test.ts:16](review-file:packages/ice/tests/ice/triggered-check.test.ts:16) と [packages/ice/tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts](review-file:packages/ice/tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts)。

**差分の読み順:** [ice.ts の呼び出し](review-diff:packages/ice/src/ice.ts:3233) → [provisional.ts の呼び出し](review-diff:packages/ice/src/provisional.ts:463) → [PairCheck.run](review-diff:packages/ice/src/pairCheck.ts:93)。

## 5. 付随して直した 2 件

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
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2038" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① early check を再生</text><text x="20" y="56">ice.ts:2038</text></g>
<g class="box"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">check を開始</text><text x="275" y="56">即 Cancelled</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:3287" tabindex="0"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">② pair を FAILED</text><text x="530" y="56">ice.ts:3287</text></g>
<path class="same" d="M200 43H265" marker-end="url(#m3)"/>
<path class="added" d="M455 43H520" marker-end="url(#m3)"/>
<path class="removed" d="M360 66V100H290V66" marker-end="url(#m3)"/>
<text x="265" y="118">待たずに再開(削除)</text>
<path class="added" d="M105 66V140H265" marker-end="url(#m3)"/>
<text x="272" y="144">閉じたソケットなら check せず、アドレスだけ学ぶ</text>
<text x="10" y="180">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① 今の世代が使っていないソケットの early check は再生しません。今の相手世代の relay 宛てなら、相手のアドレスだけを学びます。[packages/ice/src/ice.ts:2038](review-diff:packages/ice/src/ice.ts:2038)

② 中断扱いは `signal.aborted` のときだけにしました。ICE-lite 向けの指名も同じ扱いです。[packages/ice/src/ice.ts:3287](review-diff:packages/ice/src/ice.ts:3287)、[packages/ice/src/ice.ts:3401](review-diff:packages/ice/src/ice.ts:3401)

**確認方法:** [packages/ice/tests/ice/turn-restart.test.ts:253](review-file:packages/ice/tests/ice/turn-restart.test.ts:253)。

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
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:4204" tabindex="0"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">① evaluateFailover</text><text x="20" y="56">ice.ts:4204</text></g>
<g class="box new" data-review-link="review-diff:packages/ice/src/ice.ts:4216" tabindex="0"><rect x="265" y="20" width="190" height="46" rx="6"/><text x="275" y="39">② 指名を中断</text><text x="275" y="56">ice.ts:4216</text></g>
<g class="box"><rect x="520" y="20" width="190" height="46" rx="6"/><text x="530" y="39">backup を指名</text><text x="530" y="56">selection.nominate</text></g>
<path class="added" d="M200 43H265" marker-end="url(#m4)"/>
<path class="added" d="M455 43H520" marker-end="url(#m4)"/>
<path class="removed" d="M105 66V100H265" marker-end="url(#m4)"/>
<text x="272" y="104">指名中なら何もせず終了(削除)</text>
<text x="10" y="148">赤点線 = 消えた経路、緑 = 足した経路</text>
</svg>

① 「指名中なら戻る」という早期 return を外しました。[packages/ice/src/ice.ts:4204](review-diff:packages/ice/src/ice.ts:4204)

② 切替先がない、切替先が指名中の pair と同じ、指名中の pair がまだ書き込み可能、のいずれかなら指名を続けます。[packages/ice/src/ice.ts:4216](review-diff:packages/ice/src/ice.ts:4216)、[packages/ice/src/nomination/selectionReplacement.ts:452](review-diff:packages/ice/src/nomination/selectionReplacement.ts:452)

**確認方法:** [packages/ice/tests/ice/failover.test.ts](review-diff:packages/ice/tests/ice/failover.test.ts) と `failoverMatrix` PBT。

## 6. 設定項目と replay cache

**結論:** 再送の時間は設定で変えられます。SPED の replay cache の保持期間は、設定に依存しない固定値にしました。

- `IceOptions.connectivityCheckRto`(`initialMs` / `maxMs` / `retransmissions`): [packages/ice/src/iceBase.ts:647](review-diff:packages/ice/src/iceBase.ts:647)
- `PeerConfig.iceConnectivityCheckRto`: [packages/webrtc/src/api/peerConfig.ts:213](review-diff:packages/webrtc/src/api/peerConfig.ts:213) から [packages/webrtc/src/secureTransportManager.ts:256](review-diff:packages/webrtc/src/secureTransportManager.ts:256) へ渡します
- replay cache の TTL は 19,327,382,760 ms(約 224 日)で、件数は LRU の 32 件が上限です。受信側の設定が短くても、相手の再送に同じ応答を返すためです: [packages/ice/src/connectivityCheck.ts:257](review-diff:packages/ice/src/connectivityCheck.ts:257)

## 7. 具体例: offerer が NAT の背後で、answer の適用が 1 秒遅れる

1. answerer が先に check を送ります。offerer の NAT は、offerer がまだ送っていない宛先なので落とします。
2. answerer のトランザクションは 0 / 0.5 秒と送り、In-Progress のままです(章 3)。develop では 0.75 秒で送信が尽きていました。
3. offerer が answer を適用して check を送ります。NAT が開き、answerer に届きます。
4. answerer は `triggerCheck` で、すぐに新しい request を送ります(章 4)。次の再送は 1.5 秒の予定でした。
5. 双方の pair が成功します。実測では answer の適用から約 29 ms で DataChannel が開きます。

## 8. 判断理由

| 判断 | 採用しなかった案と理由 |
| --- | --- |
| 通常の check と指名で同じ再送ポリシーを使う | 指名専用の短い期限。応答が失われても相手は経路を選択済みの可能性があり、別の pair へ移ると両端の選択が食い違う |
| `RETRY_RTO` / `RETRY_MAX` は変えない | gathering、TURN、ice-server が共用している |
| triggered check は新しいトランザクションにする | 同じ request の再送。どの送信への応答か分からず、RTT を測れない |
| replay cache の TTL は固定値 | 受信側の設定から計算する値。相手の再送設定は独立している |

詳細は [docs/design/connectivity-check-rto.md](review-file:docs/design/connectivity-check-rto.md) にあります。

## 9. レビュアーが確認すべき点・リスク

**挙動の互換性**(変更内容は [changelog.md:19](review-diff:changelog.md:19))

| 状況 | develop | 本変更 |
| --- | ---: | ---: |
| 到達できない UDP pair 1 つ(低負荷・低 RTT) | 1.55 s | 7.5 s |
| regular nomination の応答が全損 | 4.65 s | 22.5 s |
| 最初の指名だけ全損 | 1.55 s | 7.5 s |
| 受理済み provisional 経路の再 check が失敗 | 1.55 s | 7.5 s(相手の check が届き続けると最大 15 s) |
| 復旧した代替経路の再発見 | 17.55 s | 23.5 s |

- `incomingCheckTimeout: 0` の利用者は、失敗の通知がそのまま遅くなります。指名の失敗は grace を待たずに `connect()` が reject します。
- 再送したトランザクションでは RTT を記録しないので、最初の consent 応答まで `currentRoundTripTime` が `undefined` になりえます。
- TURN 経由の UDP check にも新しいスケジュールが適用されます。

**公開 API**

- 追加: `TransactionRequestOptions.maxResponseTimeout` / `stopRetransmissions`、`connectivityCheckRto`、`iceConnectivityCheckRto`。
- [packages/ice/src/index.ts:4](review-diff:packages/ice/src/index.ts:4) の `export *` で、ポリシー関数と内部向けの定数も公開されます。チケットでは別件として整理する扱いです。
- `iceConnectivityCheckRto` にオブジェクト以外を渡しても拒否しません(チケットで対象外)。

**残る不確実性**

- ice の `pbt:deep` で、`ipAddress` のシャードが終了コード 1 になることがありました。再実行では成功し、原因は未特定です。
- チケットの §5 の完了条件と、追加要件の「確認レビューで承認」のチェックボックスには未記入が残っています。チケットの `reviewStatus` は `approved` です。

## 10. 検証結果

この解説の作成では、テストもビルドも実行していません。以下はチケットの検証記録(2026-12-22、`42309ec52` + 追加要件その 3 の変更)の転記です。

| 検証 | 結果 |
| --- | --- |
| ice の `npm test` | 2 回とも 3,886 件成功、15 件スキップ |
| ice の `pbt:deep`(全 16 スイート) | 失敗 0 件(上記の `ipAddress` の再実行あり) |
| webrtc の `npm test` | 6,647 件成功 |
| common / dtls / sctp / rtp / ice-server / pbt の `npm test`、`npm run type`、`sans-io:check`、`test:sans-io` | 成功 |
| `npm run doc` / `test:types --workspace import-test` | 差分なし / 成功 |
| Chrome E2E | 90 件 + DTLS 43 件成功 |
| Firefox E2E | 81 件成功、9 件スキップ([実行記録](review-file:e2e/firefox-runs/20261222T051154Z-42309ec52-dirty.json)) |
