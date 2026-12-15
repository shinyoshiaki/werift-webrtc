---
ide:
  viewer: review-document
  version: 1
  title: "SCTP maxRetransmits: 0 の再送制限修正"
  dock: right
  baseCommit: 6c894765e081a5005fae549e984587d467b71eac
---
# SCTP `maxRetransmits: 0` の再送制限を有効にする修正

## 1. 概要

`SCTP.maybeAbandon()` が `!!chunk.maxRetransmits` で判定していたため、`maxRetransmits: 0` が「制限なし」と同じに扱われ、PR-SCTP の破棄が働いていませんでした。判定を `!= undefined` に直し、`0` を「初回送信のみ・再送しない」として扱うようにしました。実装（`packages/sctp/src/sctp.ts`）の変更は次の 4 点です。

1. `maybeAbandon()` の判定（本題）
2. `strikeChunk` の破棄済みチャンクのガード（破棄済みチャンクへの miss 報告を loss と数えない）
3. `fastRecoveryTransmit`（cwnd を 1 チャンク超えて送る許可）を、再送待ちのチャンクがあるときだけ立て、`transmitOnce()` の再送処理後に再送待ちが残らなければ下ろす
4. PR-SCTP は相手が通知したときだけ使う（`remotePartialReliability` の初期値を `false` にし、通知がなければ破棄も FORWARD-TSN も行わず信頼送信する。RFC 3758 §3.3）

2 と 3 は輻輳制御の副作用の修正で、`maxRetransmits: 0` に限らず、`maxPacketLifeTime` や `maxRetransmits: n` による破棄にも効きます。残りはテスト、changelog、TSDoc とコメントです。

`baseCommit` は develop との merge-base `6c894765e` です（develop を取り込むたびに変わります。`git diff $(git merge-base HEAD develop)` で同じ差分を得られます）。本チケットの変更はすべてこの差分に含まれます。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/datachannel/maxRetransmits.acceptance.test.ts](review-file:packages/webrtc/tests/datachannel/maxRetransmits.acceptance.test.ts:1) は、実際の `RTCPeerConnection` 2 つで DataChannel を開き、チャネルが開いた後の最初の SCTP DATA パケットだけを落とします。続けて 2 件目、3 件目を送り、受信アプリに届いたメッセージを確かめます。

| テスト（モード） | 確認すること |
| --- | --- |
| unordered, `maxRetransmits: 0` | 失われた 1 件目は再送されず（DATA は 2 パケットのまま）FORWARD-TSN が出る。受信側には `next`, `after` だけが届く |
| ordered, `maxRetransmits: 0` | 同上。順序付きでも 1 件目を待って詰まらず、`next`, `after` が届く |
| reliable（`maxRetransmits` 未指定） | 従来どおり 1 件目が再送され、FORWARD-TSN は出ない。`lost`, `next`, `after` の順で届く |

実行: `cd packages/webrtc && npx vitest run tests/datachannel/maxRetransmits.acceptance.test.ts`（約 4.5 秒、10 回連続で成功）。

実装を 1 か所ずつ壊して確かめた箇所: `maybeAbandon()` の判定を旧来の `!!chunk.maxRetransmits` に戻す、未指定も 0 と扱う、webrtc 層で `0` を `|| undefined` で落とす、PR-SCTP の通知を検出しない、FORWARD-TSN を送らない。いずれも該当するモードのテストが失敗します（結果はチケットの「受け入れテスト」章）。

## 2. 修正前の問題

`{ ordered: false, maxRetransmits: 0 }` の DataChannel でメッセージが損失すると、T3-rtx や Fast Retransmit のたびに `maybeAbandon()` が呼ばれます。このとき `!!0` が `false` になるため、再送回数による破棄が一度も成立しませんでした。結果として、完全信頼チャネルと同様に再送が続き、後続メッセージが滞留していました。

## 3. 修正後の仕組み

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:sans-serif;font-size:13px">
<div style="flex:1;min-width:280px;border:1px solid #c0392b;border-radius:8px;padding:12px">
<b style="color:#c0392b">Before（maxRetransmits: 0）</b>
<ol style="line-height:1.7">
<li>初回 DATA 送信（sentCount = 1）</li>
<li>損失 → <code>timer3Expired</code> / <code>strikeChunk</code>（3 miss）</li>
<li><code>maybeAbandon()</code>: <code>!!0</code> = false → <b style="color:#c0392b">破棄されない</b></li>
<li><b style="color:#c0392b">再送マーク → DATA 再送を繰り返す</b></li>
<li>後続メッセージが滞留</li>
</ol>
</div>
<div style="flex:1;min-width:280px;border:1px solid #1e8449;border-radius:8px;padding:12px">
<b style="color:#1e8449">After（maxRetransmits: 0）</b>
<ol style="line-height:1.7">
<li>初回 DATA 送信（sentCount = 1）</li>
<li>損失 → <code>timer3Expired</code> / <code>strikeChunk</code>（3 miss）</li>
<li><code>maybeAbandon()</code>: <code>0 != undefined &amp;&amp; 0 &lt; 1</code> = true → <b style="color:#1e8449">メッセージ単位で破棄</b></li>
<li><b style="color:#1e8449">再送 DATA なし。FORWARD-TSN で受信側を先へ進める</b></li>
<li>後続メッセージを配送（bufferedAmount は初回送信時に減っており、破棄では変わらない）</li>
</ol>
</div>
</div>

図の注記: 同じ入力（損失した初回送信）から、`maybeAbandon()` の 1 判定で経路が分かれます。赤が問題の経路、緑が修正後の経路です。

## 4. 主要変更

### 本体: 判定の修正

[packages/sctp/src/sctp.ts:1974](review-file:packages/sctp/src/sctp.ts:1974) で `chunk.maxRetransmits != undefined && chunk.maxRetransmits < chunk.sentCount` にしました。変更の核は [packages/sctp/src/sctp.ts](review-diff:packages/sctp/src/sctp.ts:1974) です。

- `undefined` と `null` は無制限のままです。`null` は JavaScript から `werift-sctp` を直接使う場合に備えて除外しています。
- `sentCount` は `number` 初期化済みなので、不要な `!` を外しました。
- `send()` の `maxRetransmits` オプションに TSDoc を追加しました。[packages/sctp/src/sctp.ts:1340](review-file:packages/sctp/src/sctp.ts:1340)
- `strikeChunk` の直前に重複していた旧コメントを削除しました。
- `strikeChunk` の先頭に `if (chunk.abandoned || chunk.fastRetransmitted) return false;` を追加しました（[packages/sctp/src/sctp.ts:1996](review-file:packages/sctp/src/sctp.ts:1996)）。破棄済みチャンクの欠落報告が 3 回溜まると loss と判定され、再送対象がないのに ssthresh と cwnd が半減し fast recovery に入っていたためです（既存の欠陥ですが、`maxRetransmits: 0` で到達しやすくなりました）。
- `receiveSackChunk` の loss 処理で、`fastRecoveryTransmit` を `this.retransmitCount > 0`（再送待ちのチャンクがある）のときだけ立てます（[packages/sctp/src/sctp.ts:1188](review-file:packages/sctp/src/sctp.ts:1188)）。また `transmitOnce()` の再送処理後（[packages/sctp/src/sctp.ts:1525](review-file:packages/sctp/src/sctp.ts:1525)）に `retransmitCount === 0` なら同フラグを下ろします（期限切れで再送前に破棄された場合など）。消費されない cwnd 超過許可が残るのを防ぎます。許可が使われるのは最も古い再送待ちチャンクで、RFC 9260 §7.2.4 どおりです。

### PR-SCTP は相手が通知したときだけ使う（RFC 3758 §3.3）

レビューで、`remotePartialReliability` の初期値が `true` のまま読まれておらず、PR-SCTP を通知しない相手にも破棄と FORWARD-TSN が行われると指摘されました。本変更で `maxRetransmits: 0` が実際に破棄されるようになり、この経路に入る機会が増えるため、本チケットで直しました。

- `remotePartialReliability` の初期値を `false` にしました（[packages/sctp/src/sctp.ts:226](review-file:packages/sctp/src/sctp.ts:226)）。相手の INIT / INIT-ACK に Forward-TSN-Supported パラメータ（`0xC000`）があるか、Supported Extensions に FORWARD-TSN（`0xC0`）が載っていれば `true` にします（[packages/sctp/src/sctp.ts:758](review-file:packages/sctp/src/sctp.ts:758)）。pion/sctp は Supported Extensions だけで通知するため、後者も認めています。INIT / INIT-ACK を受けるたびに `false` から判定し直すので、restart した相手が通知しなくなれば `false` に戻ります（確認レビュー iteration 5 の指摘で追加）。
- `false` の間は、`maybeAbandon()`（[packages/sctp/src/sctp.ts:1970](review-file:packages/sctp/src/sctp.ts:1970)）と `isExpired()`（[packages/sctp/src/sctp.ts:2010](review-file:packages/sctp/src/sctp.ts:2010)）がどちらも false になり、メッセージは破棄されずに信頼送信されます。破棄がないので FORWARD-TSN も作られません。さらに `transmitOnce()` は、`remotePartialReliability` が `false` のときは作成済みの FORWARD-TSN も送りません（[packages/sctp/src/sctp.ts:1465](review-file:packages/sctp/src/sctp.ts:1465)）。PR-SCTP が有効な間に作った FORWARD-TSN が、相手の restart で通知がなくなった後に再送されるのを防ぎます。破棄の経路（T3-rtx、Fast Retransmit、transmit の再送・送信待ちの寿命判定、送信待ちの寿命タイマー）はすべてこの 2 つを通ります。
- 送信待ちの寿命タイマー（`outboundExpiryExpired`）は、`false` の間は何もせずに戻ります（[packages/sctp/src/sctp.ts:1792](review-file:packages/sctp/src/sctp.ts:1792)）。`isExpired()` が false のまま過去の期限で張り直すと、タイマーが空回りするためです。そのため `getExtensions()` は PR-SCTP を有効にしたとき、送信待ちの寿命付きメッセージのうち最も早い期限でタイマーを張り直します。ハンドシェイク前に寿命付きで送り、送信待ちのまま寿命が切れたメッセージも、相手の通知を受けた時点で破棄され `send()` が解決します（確認レビュー iteration 6 の指摘で追加）。
- `send()` の `expiry` / `maxRetransmits` の TSDoc に、相手が PR-SCTP を通知しないときは無視される（信頼送信になる）ことを追記しました。
- werift とブラウザは PR-SCTP を通知するので、`RTCDataChannel` の挙動は変わりません。headless の Chrome と Firefox（Playwright）に werift から DataChannel をつなぎ、両方で `remotePartialReliability` が `true` になり、`{ ordered: false, maxRetransmits: 0 }` のメッセージが届くことを確認しました（§7）。
- 変更前は、PR-SCTP を通知しない相手にも FORWARD-TSN を送っていました。FORWARD-TSN のチャンク種別 `0xC0` は、知らない受信側では「読み飛ばして報告する」扱い（RFC 9260 §3.2）なので、受信側は破棄された TSN を待ち続け、その association の配送が止まります。

### テスト

- 新規 [packages/sctp/tests/maxRetransmits.test.ts](review-file:packages/sctp/tests/maxRetransmits.test.ts) に次を追加しました。
  - 未指定または `null` は T3 のたびに再送する。
  - `0` は初回送信を行い、SACK で解放される。
  - `0` は Fast Retransmit 経路でも再送せず破棄する。
  - `expiry` と `maxRetransmits` は OR 条件。
  - 損失注入した実 SCTP ペアで、1 件目を落としても 2 件目が届く。
  - 信頼メッセージ A、`maxRetransmits: 0` の分割メッセージ B、信頼メッセージ C を並べ、B のみ破棄する。ordered / unordered の両方を検証する。
- `fastRecoveryTransmit` の回帰テストを 2 件追加しました。どちらも内部状態を手で書き換えず、SACK を受ける実経路で再現します。SACK 処理と transmit の間の状態は、公開フックの `onSackReceived`（`receiveSackChunk` が transmit の直前に呼ぶ）で観測します。
  - loss 分岐: `maxRetransmits: 0` の先頭チャンクが Fast Retransmit で破棄されて fast recovery に入るとき、transmit より前の時点で許可が立っていないことを確認します。loss 分岐の変更（`= this.retransmitCount > 0`）を `= true` に戻すと失敗します。
  - transmit 側: 寿命付きの先頭チャンクが 3 回目の miss で再送マークされ（許可が立つ）、`onSackReceived` の中で fake の `Date` を進めて transmit の前に寿命を切らします。transmit で再送されずに破棄されて FORWARD-TSN が送られ、許可が残らないことを確認します。`transmitOnce()` の `retransmitCount === 0` の判定を消すと失敗します。
- 破棄済みチャンクへの miss 報告の回帰テストを追加しました。cwnd=20000 / ssthresh=100000 に設定し、3 回の SACK 後も ssthresh が変わらず `fastRecoveryExit` が未設定であることを確認します。ガードを外すと失敗します。
- `sentForwardTsns` / `sendMessage` を `tests/utils.ts` の共有ヘルパーに移しました。Fast Retransmit を起こす 3 テストの共通の Arrange / Act は、`sendHeadWithThreeFollowers`（先頭メッセージ + 信頼メッセージ 3 件）と `reportHeadMissing`（先頭が欠けた Gap SACK を 3 回）にまとめています。`sendMessage` は `SCTP.send()` の既定と同じく、`ordered: false` を渡さない限り ordered で送ります。
- 損失ペアの 2 テスト（「over a lossy association」）の共通の Arrange（クライアントの DATA を落とす損失ペア + 受信内容の記録）を `tests/utils.ts` の `createDataLossPair` にまとめました。
- プロパティテスト [packages/sctp/tests/pbt/loss/lossProperty.test.ts](review-diff:packages/sctp/tests/pbt/loss/lossProperty.test.ts) で、寿命なしのメッセージの一部（約半数）に `maxRetransmits` 0〜2 を付けるようにしました。複数メッセージ・複数ストリーム・断片化・DATA / SACK / FORWARD-TSN の 20 % 損失の下で、次を確認します。
  - `maxRetransmits: n` のメッセージの各 TSN が、初回送信 + n 回を超えて送信されない（新しい不変条件）。
  - 既存の不変条件（flightSize の勘定、送信側が片付くこと、二重配送なし、ordered の順序）が保たれる。「必ず届く」の対象は、寿命も再送上限もないメッセージだけにしました。
  - カバレッジ確認は、寿命による破棄（寿命付きで届かなかったメッセージ）と再送回数による破棄（`maxRetransmits` 付きで届かなかったメッセージ）を別々に数え、それぞれ 1 件以上を求めます。寿命と再送上限は 1 つのメッセージに同時に付かないことも各シードで確認します。寿命による破棄を無効にすると寿命のカバレッジ検査が、再送回数による破棄を無効にすると再送回数のカバレッジ検査が、それぞれ失敗することを確認しました（以前は未配送のメッセージを 1 つのカウンターで数えていたので、再送回数による破棄だけでも寿命のカバレッジ検査が通っていました）。
  - 再送上限は別のシード列（`seed + 0x9e3779b9`）から引くため、各シードで生成されるメッセージ（サイズ・ストリーム・順序・寿命）は変更前と同じです。ただし再送上限付きのメッセージは再送されずに破棄されるので、送るパケットが変わり、それ以降のパケット損失の乱数の割り当ては変更前と異なりえます。過去に不具合を再現したシード（6, 37, 38, 78）は 100 シードの既定実行に含まれ、すべて成功しています。
  - `maybeAbandon()` を元の `!!chunk.maxRetransmits` に戻すと、100 シード中 31 シードで上限超えの再送を検出して失敗します。`strikeChunk` の破棄済みガードと `fastRecoveryTransmit` の条件は輻輳制御の性能面の修正で、このプロパティの不変条件（正しさ）では検出しません。これらは例示テストで確認しています。
- PR-SCTP の通知の判定と、通知しない相手での挙動のテストを追加しました（`maxRetransmits.test.ts` の「PR-SCTP is used only with a peer that announced it」）。
  - INIT_ACK のパラメータ（なし / Forward-TSN-Supported / Supported Extensions に FORWARD-TSN あり / なし）ごとに `remotePartialReliability` を確認します。werift 同士のハンドシェイクでは両端が `true` になります。
  - PR-SCTP を通知した INIT_ACK の後、別の initiate tag（restart）で通知のない INIT を受けると `false` に戻ります。
  - PR-SCTP が有効な間に作った FORWARD-TSN は、`remotePartialReliability` が `false` になった後の T3-rtx では送られません。
  - ハンドシェイク前（COOKIE_WAIT）に送信待ちのまま寿命が切れたメッセージは、PR-SCTP を通知する INIT_ACK を受けた時点で破棄され、`send()` が `abandoned` で解決します。
  - 通知しない相手では、`maxRetransmits: 0` と寿命切れのメッセージが T3-rtx で破棄されずに再送され、FORWARD-TSN が送られません。
  - 受信ウィンドウ 0 で送信待ちに残った寿命付きメッセージは、期限を過ぎても破棄されず、寿命タイマーも残りません（空回りすると fake timer が上限で失敗します）。
  - 8 つの変更（初期値、Supported Extensions の判定、INIT / INIT-ACK ごとの判定し直し、通知時の寿命タイマーの張り直し、`maybeAbandon()`・`isExpired()`・寿命タイマー・FORWARD-TSN 送信のガード）をそれぞれ元に戻すと、対応するテストが失敗することを確認しました。
  - 状態を作らない mock（`createMockSctp({ established: true })`）は、ハンドシェイクで PR-SCTP を通知された状態として `remotePartialReliability = true` にしています。
- `fireT3` を describe ローカルから共有ユーティリティへ移しました。[packages/sctp/tests/utils.ts:539](review-file:packages/sctp/tests/utils.ts:539) / [packages/sctp/tests/sctp.test.ts](review-diff:packages/sctp/tests/sctp.test.ts)
- webrtc 層で、送信側チャネルと DCEP で作られた受信側チャネルの両方が SCTP へ `maxRetransmits: 0` を渡すことを検証します。失敗時も transport が残らないよう、`stop()` は `finally` で呼びます。[packages/webrtc/tests/transport/sctp.test.ts](review-diff:packages/webrtc/tests/transport/sctp.test.ts)
- `createDataChannel()` が `maxRetransmits: null` を WebIDL どおり `0` に変換し、`createDataChannel()` では `undefined` だけが信頼チャネル（`null`）のまま残ることを固定しました（changelog の移行注意の根拠）。
- `createDataChannel()` を経ずに `new RTCDataChannelParameters({ maxRetransmits: null })` から直接作ったチャネルは、`null` が `0` に変換されず信頼チャネルのまま（`maxRetransmits` は `null`、SCTP へは未指定、DCEP でも信頼チャネルとして通知）であることを固定しました（changelog の「`null` を変換するのは `createDataChannel()` だけ」の根拠）。[packages/webrtc/tests/transport/sctp.test.ts](review-diff:packages/webrtc/tests/transport/sctp.test.ts)[packages/webrtc/tests/integrate/peerConnection.test.ts](review-diff:packages/webrtc/tests/integrate/peerConnection.test.ts)

### changelog

[changelog.md](review-diff:changelog.md) の `## Unreleased` に追記しました（`v0.29.3` まで公開済みで、どちらも未公開の節です）。バグ修正は `### 🐛 Bug Fixes`、`maxRetransmits: null` の移行注意は利用者が挙動変更を探せるよう `### 🔄 Behavior changes` に独立した項目として置いています。

- `bufferedAmount` は最初にネットワークへ渡した時点で減り、破棄で解放されるのは未送信の断片だけ、という実際の挙動に合わせています。
- FORWARD-TSN は、前に送ったチャンクが ACK または破棄で片付いてから送られることを明記しています。
- Behavior changes: `createDataChannel()` は `maxRetransmits: null` を `0` に変換するため、`null` を渡していたチャネルも今回から再送しません。信頼チャネルにはプロパティを省くか `undefined` を渡します。`null` を `0` に変換するのは `createDataChannel()` だけで、`werift-sctp` の `SCTP.send()` と、`new RTCDataChannelParameters({ maxRetransmits: null })` から直接作ったチャネルでは、`null` は従来どおり無制限（信頼チャネル）です。
- 上記 2・3 の輻輳制御の副作用も記載しています。

## 5. 判断理由

- 修正範囲は `maybeAbandon()` の判定、`strikeChunk` の破棄済みガード、`fastRecoveryTransmit` の立て方と下ろし方に絞りました。破棄タイミングを初回送信直後に前倒しする案や、下流 dronelink パッチ全体の移植は、RFC 3758 の「再送判断時に abandon 判定する」規則から外れるため採用していません。
- `send()` で `null` を `undefined` に正規化する案より、`!= undefined` の 1 判定のほうが変更が小さいため、後者にしました。
- DCEP から `sctp.send()` への受け渡し（webrtc 層）は元から 0 を保持していたため、コードは変更せずテストだけ追加しました。

## 6. レビュアーが確認すべき点・リスク

- 再送の挙動が変わるのは、SCTP に `maxRetransmits: 0` が渡るチャネルです。`0` を明示した利用者に加え、`createDataChannel()` に `maxRetransmits: null` を渡した利用者も含みます（WebIDL どおり `0` になるため）。未指定（プロパティなし / `undefined`）、`RTCDataChannelParameters` に直接渡した `null`、`SCTP.send()` の `null`、`1` 以上、`maxPacketLifeTime` の再送・破棄の条件は、PR-SCTP を通知した相手（werift・ブラウザ）との間では変わりません。
- PR-SCTP を通知しない相手との間では、`expiry` / `maxRetransmits` が無視され、メッセージは信頼送信されます（変更前は破棄して FORWARD-TSN を送っていました）。影響するのは `werift-sctp` を単体でそのような相手と使う場合だけです。`remotePartialReliability` の初期値が `false` に変わるため、ハンドシェイク前にこの値を読むコードは `false` を見ます。
- 輻輳制御（上記 2・3）は、破棄の原因にかかわらず変わります。破棄済みチャンクへの miss 報告で cwnd が半減しなくなり、再送待ちがないときに cwnd 超過の許可が残らなくなります。
- 破棄は初回送信直後ではなく、最初の再送判断（T3-rtx または 3 回の miss indication）で行われます。この設計は従来どおりです。
- 公開 API のシグネチャは変わりません。TSDoc を `send()` のオプション（`maxRetransmits`、`null` も無制限）に追加したため、`npm run doc:check` で生成ドキュメントとの一致を確認してください（§7）。
- Fast Retransmit 経路は `fastRetransmitted` と `abandoned` のガード付きの `strikeChunk` を前提にしています。`maxRetransmits: 0` のチャンクは 3 回目の miss で `maybeAbandon()` により破棄され、以降の miss は `abandoned` ガードで無視されます。

### 範囲外の既存事項（develop と同じ挙動で、本チケットでは変更しない）

次はいずれも本変更が触れていないコードの挙動で、develop でも同じです。本チケットの退行ではないため、必要なら別チケットで扱います。

- `maxPacketLifeTime: 0`: webrtc 層は `expiry = Date.now() + 0` を渡し、`isExpired()` は `expiry <= Date.now()` で判定するため、メッセージは初回送信の前に寿命切れとして破棄されます（`maxRetransmits: 0` と違い、一度も送られません）。
- T3-rtx の RTO バックオフ: `timer3Expired()` は RTO を倍にしません（RFC 9260 §6.3.3 E2 の未実装）。
- `SCTP.send()` の `maxRetransmits` の検証: `NaN` や負値を検証しません。`NaN` は `NaN < sentCount` が常に false なので無制限、負値は `0` と同じに振る舞います（develop の `!!` 判定でも同じ結果です）。`RTCPeerConnection.createDataChannel()` は `coerceUnsignedShortOption` で 0〜65535 の整数以外を `TypeError` にするので、webrtc 経由では到達しません。
- RFC 8832 §6（DATA_CHANNEL_ACK を受け取るまでは順序付きで送る）: `packages/webrtc/src/transport/sctp.ts` の `dataChannelFlush()` は、ACK の受信前でもユーザーデータを `ordered: channel.ordered` で送ります。DATA_CHANNEL_OPEN より先に順序なしの DATA が届くと受信側はそれを捨てるので、開設直後のメッセージが失われることがあります。本チケットは webrtc の `src` を変更しておらず、`maxRetransmits` の値にかかわらず同じ挙動です。別チケットで扱います。

## 7. 検証結果

本文書の最終更新時点（develop merge-base `6c894765e` を取り込んだ後）で実行したもの:

- `packages/sctp`: `npm test`（型チェック + vitest 全件）
- `packages/webrtc`: `npx vitest run tests/transport/sctp.test.ts tests/datachannel tests/integrate/peerConnection.test.ts`
- `npm run type`、`npm run doc:check`
- 変異確認: `fastRecoveryTransmit` の loss 分岐と transmit 側の判定をそれぞれ元に戻すと、対応する回帰テストが 1 件ずつ失敗することを確認しました（確認後に src は元に戻しています）。
- `packages/sctp`: `npm run pbt:deep -- --suite loss --seeds 5000`（5000 シードすべて成功）
- ブラウザとの相互接続: `/tmp` の一時スクリプトで、werift の `RTCPeerConnection` を Playwright の headless Chrome / Firefox（このリポジトリの `e2e` の Playwright が使う版）につなぎました。両方で `remotePartialReliability` が `true`（Chrome の Supported Extensions は `[130, 192]`、Firefox は `[130, 192, 64, 194]`）になり、`{ ordered: false, maxRetransmits: 0 }` のメッセージが届きました。pion との相互接続は実行していません（Supported Extensions の判定は、INIT_ACK を組み立てる単体テストで確認しています）。
- 上記の webrtc テストには、`RTCDataChannelParameters` に直接 `null` を渡したチャネルが信頼チャネルのまま残るテストを含みます。
- 実行していません: `npm run test:small` 全体、E2E、ほかの suite の `pbt:deep`
