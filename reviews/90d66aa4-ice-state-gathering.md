---
ide:
  viewer: review-document
  version: 1
  title: "ICE の接続状態を候補収集で動かさない"
  dock: right
  baseCommit: "b9c4b6271b56267d0637cc3b6836d0b40736c64c"
  lineBase:
    "packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts": "working@05cc230cf925acf0b3f8dbdc5c20c9d2b7f8623b"
    ".": "cdcb82a165a0701ebb7f7116515c0cca1f864779"
    "packages/webrtc/src/peerConnection.ts": "working@cdcb82a165a0701ebb7f7116515c0cca1f864779"
    "packages/webrtc/src/sdpManager.ts": "working@cdcb82a165a0701ebb7f7116515c0cca1f864779"
    "packages/webrtc/src/secureTransportManager.ts": "working@cdcb82a165a0701ebb7f7116515c0cca1f864779"
    "packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts": "working@cdcb82a165a0701ebb7f7116515c0cca1f864779"
---
# ICE の接続状態を候補収集で動かさない（90d66aa4）

## 概要

ローカル候補を収集しただけで `iceConnectionState` が `completed` になる不具合を直しました。answer のない offer は `new` のままになり、通常の接続は `new → checking → connected` と進みます（従来は `completed → checking → connected`）。

根本原因は `werift-ice` の `gatherCandidates()` 末尾の `setState("completed")` です。ただし、この誤った `completed` に依存していた処理が webrtc 層にあったため、レビューの反復で rollback、集約対象、listener の 3 点も直しています。

この文書は commit `67e87e125` を対象にします（merge-base `b9c4b6271`）。行番号は作成時点の作業ツリーのもので、作業ツリーでは develop（`09e274a6d`）のマージが進行中でした。その後の修正は「レビュアーが確認すべき点・リスク」の「既存の不具合」と「集約の変化」に書いています。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts:21](review-file:packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts:21) の 1 ファイルで、「候補を収集しただけでは接続状態が動かず、answer が届くと `checking → connected` と進んでデータが届く」ことを確かめられます。127.0.0.1 の実ソケットを使い、モックはありません。

| 件 | 確認すること |
| --- | --- |
| [(既定の設定 / transport が複数) 7章](review-file:packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts:35) | answer なしで収集を終えても `new` のまま（収集の完了は通知される）→ answer を適用すると、両側とも選択済みペアを得て `connected` になり、データが届く |
| [(初回の glare) 6章](review-file:packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts:84) | 収集済みの offer を取り下げても、収集の完了が改めて通知され、接続してデータが届く |
| [(一部を拒否する answer) 7章](review-file:packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts:114) | 拒否された transport が `new` のままでも、両側が `connected` になる |

実行: `cd packages/webrtc && npx vitest run tests/transport/iceConnectionState.acceptance.test.ts --retry=0`（4 件、約 1 秒）。10 回連続で通過しました。

壊して確かめた箇所: 収集後の `completed`、rollback での作り直し、`isIdle()`、`checking` の通知、ペアを得る前の `connected` の 5 つで、どれを壊しても 1 件以上が失敗します。修正前の `b9c4b6271` では 4 件中 3 件が失敗します。glare の件は、この修正で起きうる退行を防ぐもので、修正前でも通過します。内訳はチケットの 8 章にあります。

## 全体マップ

<style>.flow{width:100%;max-width:760px}.flow text{font:12px var(--review-mono);fill:currentColor}.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}.flow .same{stroke:var(--review-muted);fill:none}.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}.flow [data-review-link]{cursor:pointer}.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}</style>
<svg class="flow" viewBox="0 0 760 250" role="img" aria-label="変更コンポーネントの全体マップ">
<defs><marker id="a0" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:1132" tabindex="0"><rect x="10" y="20" width="220" height="46" rx="6"/><text x="18" y="39">第1章 gatherCandidates</text><text x="18" y="56">ice.ts:1132</text></g>
<g class="box"><rect x="270" y="20" width="220" height="46" rx="6"/><text x="278" y="39">RTCIceTransport.state</text><text x="278" y="56">transport/ice.ts:257</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:882" tabindex="0"><rect x="530" y="20" width="220" height="46" rx="6"/><text x="538" y="39">第3章 ICE 状態の集約</text><text x="538" y="56">secureTransportManager:882</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:1284" tabindex="0"><rect x="270" y="130" width="220" height="46" rx="6"/><text x="278" y="149">第2章 rollback</text><text x="278" y="166">peerConnection.ts:1284</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:551" tabindex="0"><rect x="530" y="130" width="220" height="46" rx="6"/><text x="538" y="149">第4章 イベント通知</text><text x="538" y="166">peerConnection.ts:551</text></g>
<path class="same" d="M230 43H270" marker-end="url(#a0)"/>
<path class="same" d="M490 43H530" marker-end="url(#a0)"/>
<path class="same" d="M640 66V130" marker-end="url(#a0)"/>
<path class="added" d="M380 130V66" marker-end="url(#a0)"/>
<text x="10" y="100">state を動かさなくなった</text>
<text x="390" y="105">transport を作り直す</text>
</svg>

## 第1章 候補収集は接続状態を動かさない

**gathering は `Connection.state` を変えず、`stateChanged` も発火しません。**

<style>.flow{width:100%;max-width:760px}.flow text{font:12px var(--review-mono);fill:currentColor}.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}.flow .same{stroke:var(--review-muted);fill:none}.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}.flow [data-review-link]{cursor:pointer}.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}</style>
<svg class="flow" viewBox="0 0 760 230" role="img" aria-label="gathering 完了時の状態遷移 Before After">
<defs><marker id="a1" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:1132" tabindex="0"><rect x="10" y="70" width="200" height="46" rx="6"/><text x="18" y="89">① gatherCandidates</text><text x="18" y="106">ice.ts:1132</text></g>
<g class="box"><rect x="290" y="70" width="170" height="46" rx="6"/><text x="298" y="89">② state: new</text><text x="298" y="106">check 開始まで維持</text></g>
<g class="box"><rect x="550" y="70" width="190" height="46" rx="6"/><text x="558" y="89">③ connected</text><text x="558" y="106">nominated ペアあり</text></g>
<g class="box"><rect x="290" y="150" width="170" height="46" rx="6"/><text x="298" y="169">completed</text><text x="298" y="186">ペアなし</text></g>
<path class="added" d="M210 93H290" marker-end="url(#a1)"/>
<path class="same" d="M460 93H550" marker-end="url(#a1)"/>
<path class="removed" d="M110 116V173H290" marker-end="url(#a1)"/>
<path class="removed" d="M460 173H645V116" marker-end="url(#a1)"/>
<text x="10" y="30">gathering の完了は localCandidatesEnd が表す</text>
<text x="466" y="84">check 成功</text>
<text x="20" y="165">収集で completed</text>
<text x="480" y="165">後から checking へ逆行</text>
<g transform="translate(10 210)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① `gatherCandidates()` から「`new` かつ check 未開始なら `completed`」の分岐を削除しました。初回、restart 後、遅れて終わる収集のすべてが対象です。[packages/ice/src/ice.ts:1132](review-diff:packages/ice/src/ice.ts:1132)

② webrtc 層は ice 層の状態を転送するだけなので（[packages/webrtc/src/transport/ice.ts:257](review-file:packages/webrtc/src/transport/ice.ts:257)）、`start()` が `checking` にした直後に収集が終わっても `completed` へ戻りません。`checksStarted` と SPED のコメントも新しい前提に直しました。[packages/webrtc/src/transport/ice.ts:177](review-diff:packages/webrtc/src/transport/ice.ts:177)、[packages/webrtc/src/transport/sped.ts:792](review-diff:packages/webrtc/src/transport/sped.ts:792)

③ `connected` は check が nominated ペアを得たときだけ出ます。収集の完了は `localCandidatesEnd`、`waitForLocalCandidatesEnd()`、`iceGatheringState` で判定します。`completed` を待っていたサンプルは `connected` も受け付けます。[examples/untested/datachannel/local.ts:40](review-diff:examples/untested/datachannel/local.ts:40)

確認方法:

- [packages/ice/tests/ice/gathering-state.test.ts:13](review-file:packages/ice/tests/ice/gathering-state.test.ts:13): remote なしの収集で状態が通知されない
- [packages/ice/tests/ice/gathering-state.test.ts:34](review-file:packages/ice/tests/ice/gathering-state.test.ts:34): 接続時の通知が `connected` だけで、ペアがある
- [packages/ice/tests/ice/gathering-state.test.ts:62](review-file:packages/ice/tests/ice/gathering-state.test.ts:62): restart 後の収集で通知がない
- [packages/webrtc/tests/transport/iceConnectionState.test.ts:22](review-file:packages/webrtc/tests/transport/iceConnectionState.test.ts:22): `start()` と収集完了の競合で `checking` が戻らない
- [packages/webrtc/tests/transport/iceConnectionState.test.ts:54](review-file:packages/webrtc/tests/transport/iceConnectionState.test.ts:54): answer のない offer が `new` のまま

差分の読み順: [packages/ice/src/ice.ts:1132](review-diff:packages/ice/src/ice.ts:1132) → [packages/webrtc/src/transport/ice.ts:177](review-diff:packages/webrtc/src/transport/ice.ts:177) → [examples/untested/datachannel/local.ts:40](review-diff:examples/untested/datachannel/local.ts:40)

## 第2章 最初の description の rollback で収集をやり直す

**収集済みの transport も作り直し、次の description で候補と収集完了を再び通知します。**

<style>.flow{width:100%;max-width:760px}.flow text{font:12px var(--review-mono);fill:currentColor}.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}.flow .same{stroke:var(--review-muted);fill:none}.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}.flow [data-review-link]{cursor:pointer}.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}</style>
<svg class="flow" viewBox="0 0 760 260" role="img" aria-label="最初の description の rollback Before After">
<defs><marker id="a2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:1284" tabindex="0"><rect x="10" y="70" width="210" height="46" rx="6"/><text x="18" y="89">① rollbackNegotiation</text><text x="18" y="106">peerConnection.ts:1284</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/transportActivation.ts:88" tabindex="0"><rect x="280" y="70" width="220" height="46" rx="6"/><text x="288" y="89">② cleanupInitialProvisional</text><text x="288" y="106">transportActivation.ts:88</text></g>
<g class="box"><rect x="560" y="70" width="190" height="46" rx="6"/><text x="568" y="89">③ 新しい transport</text><text x="568" y="106">gathering: new</text></g>
<g class="box"><rect x="280" y="170" width="220" height="46" rx="6"/><text x="288" y="189">旧 transport を残す</text><text x="288" y="206">収集済みのまま</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:820" tabindex="0"><rect x="10" y="170" width="210" height="46" rx="6"/><text x="18" y="189">④ 状態の更新を保留</text><text x="18" y="206">secureTransport..:820</text></g>
<path class="same" d="M220 93H280" marker-end="url(#a2)"/>
<path class="added" d="M500 93H560" marker-end="url(#a2)"/>
<path class="removed" d="M390 116V170" marker-end="url(#a2)"/>
<path class="added" d="M115 170V116" marker-end="url(#a2)"/>
<text x="10" y="30">最初の offer / answer を適用する前の rollback</text>
<text x="400" y="148">state=new なら残ってしまう</text>
<text x="505" y="60">収集済みも対象</text>
<text x="125" y="148">途中の complete を隠す</text>
<g transform="translate(10 240)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① 5 か所の rollback 経路を `rollbackNegotiation()` にまとめました。途中で `close()` されていれば後始末をしません。[packages/webrtc/src/peerConnection.ts:1284](review-diff:packages/webrtc/src/peerConnection.ts:1284)

② 従来の作り直し条件は「ICE state が `new` / `closed` 以外」などでした。収集後も `new` のままになったため、`gatheringState !== "new"` を条件に足しています。これがないと収集済みの transport が残り、`onicecandidate(null)` が二度と来ません。[packages/webrtc/src/negotiation/transportActivation.ts:88](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:88)

③ 同じ理由で、破棄する transport の remote generation を落とす判定も変えました。`new` でも remote parameters があれば reset します。[packages/webrtc/src/negotiationTransaction.ts:410](review-diff:packages/webrtc/src/negotiationTransaction.ts:410)

④ 収集中の transport を stop すると、差し替え前の集約が一瞬 `complete` になります。差し替えの間は `iceGatheringState` の更新を保留し、最後に 1 回だけ更新します。[packages/webrtc/src/secureTransportManager.ts:820](review-diff:packages/webrtc/src/secureTransportManager.ts:820)

確認方法:

- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:22](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:22): rollback 後の description が候補と終端を再通知する
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:62](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:62): 初回 glare で収集完了を待って SDP を送る構成が接続する
- [packages/webrtc/tests/transport/iceGatheringRollback.test.ts:42](review-file:packages/webrtc/tests/transport/iceGatheringRollback.test.ts:42): 収集中の rollback で `iceGatheringState` が `new` に戻る

差分の読み順: [packages/webrtc/src/peerConnection.ts:1284](review-diff:packages/webrtc/src/peerConnection.ts:1284) → [packages/webrtc/src/secureTransportManager.ts:820](review-diff:packages/webrtc/src/secureTransportManager.ts:820) → [packages/webrtc/src/negotiation/transportActivation.ts:88](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:88) → [packages/webrtc/src/negotiationTransaction.ts:410](review-diff:packages/webrtc/src/negotiationTransaction.ts:410)

## 第3章 セッションのない transport を集約から外す

**answer が受理した m-line を持つか、check を始めた transport だけで `iceConnectionState` を決めます。**

<style>.flow{width:100%;max-width:760px}.flow text{font:12px var(--review-mono);fill:currentColor}.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}.flow .same{stroke:var(--review-muted);fill:none}.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}.flow [data-review-link]{cursor:pointer}.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}</style>
<svg class="flow" viewBox="0 0 760 270" role="img" aria-label="集約対象の選び方 Before After">
<defs><marker id="a3" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="80" width="190" height="46" rx="6"/><text x="18" y="99">① 全 transport</text><text x="18" y="116">dtlsTransports</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:145" tabindex="0"><rect x="270" y="80" width="200" height="46" rx="6"/><text x="278" y="99">② isIdle で除外</text><text x="278" y="116">secureTransport..:145</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/secureTransportManager.ts:882" tabindex="0"><rect x="540" y="80" width="210" height="46" rx="6"/><text x="548" y="99">③ 集約した状態</text><text x="548" y="116">secureTransport..:882</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/sdpManager.ts:1053" tabindex="0"><rect x="270" y="180" width="200" height="46" rx="6"/><text x="278" y="199">④ answerInForce</text><text x="278" y="216">sdpManager.ts:1053</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/negotiation/transportActivation.ts:292" tabindex="0"><rect x="540" y="180" width="210" height="46" rx="6"/><text x="548" y="199">⑤ connect を開始しない</text><text x="548" y="216">transportActivation:292</text></g>
<path class="added" d="M200 103H270" marker-end="url(#a3)"/>
<path class="added" d="M470 103H540" marker-end="url(#a3)"/>
<path class="removed" d="M105 80V40H645V80" marker-end="url(#a3)"/>
<path class="added" d="M370 180V126" marker-end="url(#a3)"/>
<path class="added" d="M470 126L570 180" marker-end="url(#a3)"/>
<text x="240" y="30">全部を集約（未交渉の transport で checking）</text>
<text x="380" y="158">受理した m-line</text>
<text x="560" y="158">idle なら check なし</text>
<g transform="translate(10 250)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① 従来は全 transport を集約していました。check が始まらない transport は、以前は収集で `completed` になり目立ちませんでした。`new` のままになると、接続済みでも全体が `checking` に留まります。

② `isIdle()` は、ICE state が `new` で、有効な answer がその transport の m-line を 1 つも受理していない場合に真を返します。`stopping` だけの transceiver は数えます。answer は m-line を受理（inactive）し、相手が接続してくるためです。[packages/webrtc/src/secureTransportManager.ts:145](review-diff:packages/webrtc/src/secureTransportManager.ts:145)

③ 集約は、残った transport と、適用済みの保留中 local description が使う transport（`isProposedLocally()`）を使います。`connectionState` が `disconnected` から `connected` へ戻る判定は、残った transport だけを使います。local description と、answer / pranswer を適用した後に再計算します。[packages/webrtc/src/secureTransportManager.ts:882](review-diff:packages/webrtc/src/secureTransportManager.ts:882)、[packages/webrtc/src/peerConnection.ts:2103](review-diff:packages/webrtc/src/peerConnection.ts:2103)、[packages/webrtc/src/peerConnection.ts:2611](review-diff:packages/webrtc/src/peerConnection.ts:2611)

④ `answerInForce` は確定した answer か、初回交渉の pranswer を返します。再交渉の pranswer は対象外です。[packages/webrtc/src/sdpManager.ts:1053](review-diff:packages/webrtc/src/sdpManager.ts:1053)

⑤ answerer は、answer で拒否した transport の check を始めません。[packages/webrtc/src/negotiation/transportActivation.ts:292](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:292)

確認方法:

- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:129](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:129): `m=application` を拒否しても `connected` になる
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:195](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:195): すべて拒否する answer では `new` のまま
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:233](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:233): answer 前に `stop()` した transceiver でも接続する
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:308](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:308): answerer が offer の外に足したものは `connected` を妨げない
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:365](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:365): transport を足す re-offer の rollback 後も `connected`
- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:474](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:474): restart した transport は引き続き `checking` に数える

差分の読み順: [packages/webrtc/src/sdpManager.ts:1053](review-diff:packages/webrtc/src/sdpManager.ts:1053) → [packages/webrtc/src/secureTransportManager.ts:145](review-diff:packages/webrtc/src/secureTransportManager.ts:145) → [packages/webrtc/src/secureTransportManager.ts:882](review-diff:packages/webrtc/src/secureTransportManager.ts:882) → [packages/webrtc/src/negotiation/transportActivation.ts:292](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:292)

## 第4章 例外を投げる listener を隔離する

**`iceconnectionstatechange` の listener が例外を投げても、他の listener と description の適用は止まりません。**

<style>.flow{width:100%;max-width:760px}.flow text{font:12px var(--review-mono);fill:currentColor}.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}.flow .same{stroke:var(--review-muted);fill:none}.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}.flow [data-review-link]{cursor:pointer}.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}</style>
<svg class="flow" viewBox="0 0 760 220" role="img" aria-label="iceconnectionstatechange の通知 Before After">
<defs><marker id="a4" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="70" width="220" height="46" rx="6"/><text x="18" y="89">① 集約状態の変化</text><text x="18" y="106">iceConnectionStateChange</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/peerConnection.ts:551" tabindex="0"><rect x="300" y="70" width="200" height="46" rx="6"/><text x="308" y="89">② 隔離して通知</text><text x="308" y="106">peerConnection.ts:551</text></g>
<g class="box"><rect x="560" y="70" width="190" height="46" rx="6"/><text x="568" y="89">③ answer 適用を継続</text><text x="568" y="106">後続の listener も実行</text></g>
<g class="box"><rect x="300" y="150" width="200" height="46" rx="6"/><text x="308" y="169">適用処理が例外で中断</text><text x="308" y="186">listener の throw</text></g>
<path class="added" d="M230 93H300" marker-end="url(#a4)"/>
<path class="added" d="M500 93H560" marker-end="url(#a4)"/>
<path class="removed" d="M120 116V173H300" marker-end="url(#a4)"/>
<text x="10" y="30">listener が例外を投げた場合</text>
<text x="125" y="165">直接呼び出し</text>
<g transform="translate(10 200)"><path class="same" d="M0 10H24"/><text x="30" y="14">変わらない</text><path class="removed" d="M130 10H154"/><text x="160" y="14">消えた経路</text><path class="added" d="M260 10H284"/><text x="290" y="14">足した経路</text></g>
</svg>

① 第3章で answer の適用中にも状態を再計算するようになり、通知が適用処理の中で発火します。

② `Event` の購読者、`oniceconnectionstatechange`、`addEventListener` の 3 経路を個別に隔離し、例外はログに出します。`connectionstatechange` と同じ扱いです。[packages/webrtc/src/peerConnection.ts:551](review-diff:packages/webrtc/src/peerConnection.ts:551)

③ 適用処理と後続の listener はそのまま進みます。

確認方法:

- [packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:440](review-file:packages/webrtc/tests/transport/iceConnectionStateNegotiation.test.ts:440): listener が例外を投げても answer を適用できる

## 具体例の通し追跡

perfect negotiation の polite 側が、DataChannel 付き offer を適用して候補を収集した直後に、相手の offer を受ける場合です。

1. 収集中も収集後も `iceConnectionState` は `new` です（第1章）。
2. remote offer の適用で暗黙の rollback が走ります。収集を始めた transport は破棄され、新しい transport に差し替わります。保留により、途中の `complete` は出ません（第2章）。
3. answer を適用すると、`answerInForce` が受理した m-line の transport を集約対象にします（第3章）。
4. 候補と `null` が改めて通知され、check を経て `checking → connected` になります。listener が例外を投げても適用は続きます（第4章）。

## 判断理由

- webrtc 層で `completed` を握りつぶさず、ice 層の遷移を消しました。`werift-ice` を単体で使う場合にも同じ不具合が残るためです。
- 仕様どおりの `completed`（全ペアのチェック完了後に遷移）は実装していません。チケットでは任意項目で、restart や trickle からの戻し方に設計が要ります。

## レビュアーが確認すべき点・リスク

- **挙動の互換性**: 接続後も `completed` にはなりません。`completed` だけを待つ利用者コードは `connected` も受け付ける必要があります。
- **`werift-ice` の利用者**: `state === "completed"` を収集完了の検知に使うコードは動かなくなります。代替手段は [changelog.md](review-file:changelog.md) に記載しています。
- **集約の変化**: `bundlePolicy: "disable"` で接続済みのセッションに transceiver を足しても、`addTransceiver()` だけでは `connected` のままです。その offer を `setLocalDescription()` で適用すると `checking` になり、接続、拒否、rollback のいずれかで `connected` に戻ります（W3C webrtc-pc 4.3.4、4.4.1.4。Chrome 159 の実挙動とも一致）。`connectionState` は answer まで `connected` を保ちます。
- **マージ**: 作成時点で `changelog.md` が競合中です。第4章までの内容に対応する Unreleased の項目が落ちていないか、解消後に確認してください。
- **対象外**: ICE restart 中に `connected → new` へ戻る挙動は変えていません。
- **既存の不具合（承認レビュー後に修正）**:
  - `m=application` の拒否後に `createOffer()` を 2 回呼ぶと m-line が重複しました。拒否された位置と、予約した新しい MID を保つようにしました（RFC 9429 5.2.2）。テストは `applicationRecycling.test.ts` です。
  - model PBT の seed 7093 は、RTP の欠落ではなくテスト側の不変条件の誤りでした。交渉済みの方向ではなく、次の交渉への希望である `direction` を見ていました（W3C webrtc-pc 5.4）。
  - 同じ調査で実装側の不具合も見つけて直しました。offer の保留中に `direction` を受信しない値へ変えると、`currentDirection` が `recvonly` でも RTP が届きませんでした。テストは `directionPreference.test.ts` です。
  - leak PBT の seed 1302 もテスト側の不変条件の誤りで、実装は変えていません。`bundlePolicy: "disable"` では m-line ごとに RTP session が分かれるため、同じ SSRC の経路が transport ごとに 1 本ずつあるのが正しい状態です（RFC 3550 8 章）。検査は SSRC ごとに 1 本しか返さない `ssrcTable` を見ていたので、receiver の transport で届く先を調べるようにしました。テストは `ssrcPerRtpSession.test.ts` と model PBT の固定シーン 2 件です。
  - model / leak PBT の seed 1473 と、model の旧 seed 2091 は、テスト側の不変条件の誤りでした。`currentDirection` が `sendonly` で何も受信していない m-line に、現行 session の PLI 可否を求めていました。同じ関数の受信表の検査と同様、受信中の m-line だけを検査します。
  - model PBT の seed 2235 もテスト側の誤りでした。保留中にアプリが足した transceiver は rollback で作成時の transport に戻るため、その transport は確定まで保持されます。検査はこれを孤立と数えていました。確定後に停止することは引き続き検査します。
  - offer 側が answer の適用前に `stop()` し、その transport を使う m-line がほかにないと接続しませんでした。停止は次の offer で交渉するので、answer の ICE / DTLS パラメータを適用するようにしました（`remoteMediaApplication.ts` の `accept()`）。テストは `iceConnectionStateNegotiation.test.ts` です。
  - `earlyMediaPolicy: "buffer"` で DTLS の完了待ちの間に相手が ICE restart すると、新しい世代で届いた RTP を古い世代のものとして捨てていました。datagram の受信時に世代を合わせます（`dtls.ts` の `onIceDatagram()`）。restart より前に保留した分は、従来どおり破棄して統計に数えます。テストは `earlyMediaIceRestart.test.ts` です。
- **別チケットの既存の不具合**: simulcast の m-line の置き換え offer と、停止した m-line の再利用は、チケット `e4bfc125` で扱います。model PBT はこの 2 つの操作を simulcast のシーンでは生成しません。
- **軽微な残件**: `secureTransportManager.ts` の gathering 状態の仕様リンクが、`holdIceGatheringState()` の上に残っています。`iceConnectionStateNegotiation.test.ts` の共有 Arrange はテストファイル内にあります。

## 検証結果

次の表は、チケットに記録された承認レビュー（対象 `67e87e125`）の結果です。この解説の作成ではテストを再実行していません。

| 検証 | 結果 |
| --- | --- |
| `npm run type`、`sans-io:check`、`test:sans-io`、`doc:check` | 成功 |
| `packages/webrtc` のテスト（3 分割） | 6706 passed / 218 skipped |
| `packages/ice` のテスト | 3496 passed / 15 skipped |
| dtls / rtp / sctp / common / ice-server / pbt のテスト | 成功 |
| `npm run e2e`（Chrome） | 43 passed |
| `pbt:deep` fuzz / scenario / gatheringEnd / gatheringConfig | 失敗 0 |
| `pbt:deep` model（240 seed） | seed 7093 のみ失敗（既存） |
| 追加テスト 3 ファイル（`--retry=0` で 6 回） | 毎回 55 passed |

`test:small` は一括ではなく構成する検証に分けて実行されています。Firefox E2E、`npm run examples:e2e`、`pbt:deep` の他の suite は未確認です。チケットの CI は、作成時点で `pending`（キュー待ち）でした。
