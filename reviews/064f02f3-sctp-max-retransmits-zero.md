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

`SCTP.maybeAbandon()` が `!!chunk.maxRetransmits` で判定していたため、`maxRetransmits: 0` が「制限なし」と同じに扱われ、PR-SCTP の破棄が働いていませんでした。判定を `!= undefined` に直し、`0` を「初回送信のみ・再送しない」として扱うようにしました。実装（`packages/sctp/src/sctp.ts`）の変更は次の 3 点です。

1. `maybeAbandon()` の判定（本題）
2. `strikeChunk` の破棄済みチャンクのガード（破棄済みチャンクへの miss 報告を loss と数えない）
3. `fastRecoveryTransmit`（cwnd を 1 チャンク超えて送る許可）を、再送待ちのチャンクがあるときだけ立て、`transmitOnce()` の再送処理後に再送待ちが残らなければ下ろす

2 と 3 は輻輳制御の副作用の修正で、`maxRetransmits: 0` に限らず、`maxPacketLifeTime` や `maxRetransmits: n` による破棄にも効きます。残りはテスト、changelog、TSDoc とコメントです。

`baseCommit` は develop との merge-base `6c894765e` です（develop を取り込むたびに変わります。`git diff $(git merge-base HEAD develop)` で同じ差分を得られます）。本チケットの変更はすべてこの差分に含まれます。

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

[packages/sctp/src/sctp.ts:1930](review-file:packages/sctp/src/sctp.ts:1930) で `chunk.maxRetransmits != undefined && chunk.maxRetransmits < chunk.sentCount` にしました。変更の核は [packages/sctp/src/sctp.ts](review-diff:packages/sctp/src/sctp.ts:1930) です。

- `undefined` と `null` は無制限のままです。`null` は JavaScript から `werift-sctp` を直接使う場合に備えて除外しています。
- `sentCount` は `number` 初期化済みなので、不要な `!` を外しました。
- `send()` の `maxRetransmits` オプションに TSDoc を追加しました。[packages/sctp/src/sctp.ts:1310](review-file:packages/sctp/src/sctp.ts:1310)
- `strikeChunk` の直前に重複していた旧コメントを削除しました。
- `strikeChunk` の先頭に `if (chunk.abandoned || chunk.fastRetransmitted) return false;` を追加しました（[packages/sctp/src/sctp.ts:1952](review-file:packages/sctp/src/sctp.ts:1952)）。破棄済みチャンクの欠落報告が 3 回溜まると loss と判定され、再送対象がないのに ssthresh と cwnd が半減し fast recovery に入っていたためです（既存の欠陥ですが、`maxRetransmits: 0` で到達しやすくなりました）。
- `receiveSackChunk` の loss 処理で、`fastRecoveryTransmit` を `this.retransmitCount > 0`（再送待ちのチャンクがある）のときだけ立てます（[packages/sctp/src/sctp.ts:1160](review-file:packages/sctp/src/sctp.ts:1160)）。また `transmitOnce()` の再送処理後（[packages/sctp/src/sctp.ts:1487](review-file:packages/sctp/src/sctp.ts:1487)）に `retransmitCount === 0` なら同フラグを下ろします（期限切れで再送前に破棄された場合など）。消費されない cwnd 超過許可が残るのを防ぎます。許可が使われるのは最も古い再送待ちチャンクで、RFC 9260 §7.2.4 どおりです。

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
  - カバレッジ確認に、再送回数による破棄が 1 件以上起きたことを加えました。
  - 再送上限は別のシード列（`seed + 0x9e3779b9`）から引くため、各シードで生成されるメッセージ（サイズ・ストリーム・順序・寿命）は変更前と同じです。ただし再送上限付きのメッセージは再送されずに破棄されるので、送るパケットが変わり、それ以降のパケット損失の乱数の割り当ては変更前と異なりえます。過去に不具合を再現したシード（6, 37, 38, 78）は 100 シードの既定実行に含まれ、すべて成功しています。
  - `maybeAbandon()` を元の `!!chunk.maxRetransmits` に戻すと、100 シード中 31 シードで上限超えの再送を検出して失敗します。`strikeChunk` の破棄済みガードと `fastRecoveryTransmit` の条件は輻輳制御の性能面の修正で、このプロパティの不変条件（正しさ）では検出しません。これらは例示テストで確認しています。
- `fireT3` を describe ローカルから共有ユーティリティへ移しました。[packages/sctp/tests/utils.ts:520](review-file:packages/sctp/tests/utils.ts:520) / [packages/sctp/tests/sctp.test.ts](review-diff:packages/sctp/tests/sctp.test.ts)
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

- 再送の挙動が変わるのは、SCTP に `maxRetransmits: 0` が渡るチャネルです。`0` を明示した利用者に加え、`createDataChannel()` に `maxRetransmits: null` を渡した利用者も含みます（WebIDL どおり `0` になるため）。未指定（プロパティなし / `undefined`）、`RTCDataChannelParameters` に直接渡した `null`、`SCTP.send()` の `null`、`1` 以上、`maxPacketLifeTime` の再送・破棄の条件は変わりません。
- 輻輳制御（上記 2・3）は、破棄の原因にかかわらず変わります。破棄済みチャンクへの miss 報告で cwnd が半減しなくなり、再送待ちがないときに cwnd 超過の許可が残らなくなります。
- 破棄は初回送信直後ではなく、最初の再送判断（T3-rtx または 3 回の miss indication）で行われます。この設計は従来どおりです。
- 公開 API のシグネチャは変わりません。TSDoc を `send()` のオプション（`maxRetransmits`、`null` も無制限）に追加したため、`npm run doc:check` で生成ドキュメントとの一致を確認してください（§7）。
- Fast Retransmit 経路は `fastRetransmitted` と `abandoned` のガード付きの `strikeChunk` を前提にしています。`maxRetransmits: 0` のチャンクは 3 回目の miss で `maybeAbandon()` により破棄され、以降の miss は `abandoned` ガードで無視されます。

### 範囲外の既存事項（develop と同じ挙動で、本チケットでは変更しない）

次はいずれも本変更が触れていないコードの挙動で、develop でも同じです。本チケットの退行ではないため、必要なら別チケットで扱います。

- `maxPacketLifeTime: 0`: webrtc 層は `expiry = Date.now() + 0` を渡し、`isExpired()` は `expiry <= Date.now()` で判定するため、メッセージは初回送信の前に寿命切れとして破棄されます（`maxRetransmits: 0` と違い、一度も送られません）。
- T3-rtx の RTO バックオフ: `timer3Expired()` は RTO を倍にしません（RFC 9260 §6.3.3 E2 の未実装）。
- `SCTP.send()` の `maxRetransmits` の検証: `NaN` や負値を検証しません。`NaN` は `NaN < sentCount` が常に false なので無制限、負値は `0` と同じに振る舞います（develop の `!!` 判定でも同じ結果です）。`RTCPeerConnection.createDataChannel()` は `coerceUnsignedShortOption` で 0〜65535 の整数以外を `TypeError` にするので、webrtc 経由では到達しません。
- PR-SCTP 対応の確認: `SCTP` の `remotePartialReliability` は初期値が `true` で、`sctp.ts` の中で読まれていません。相手が PR-SCTP（`SCTP_PRSCTP_SUPPORTED`）を通知しなくても、破棄と FORWARD-TSN は行われます。本変更で `maxRetransmits: 0` が最初の再送判断で破棄されるようになったため、この経路に入る機会は増えます。WebRTC の相手は RFC 8831 で PR-SCTP 対応が必須なので、DataChannel では問題になりにくく、`werift-sctp` を PR-SCTP 非対応の相手と単体で使う場合に限られます。初期値を `false` にして通知を確認する変更は別チケットで扱います。
- RFC 8832 §6（DATA_CHANNEL_ACK を受け取るまでは順序付きで送る）: `packages/webrtc/src/transport/sctp.ts` の `dataChannelFlush()` は、ACK の受信前でもユーザーデータを `ordered: channel.ordered` で送ります。DATA_CHANNEL_OPEN より先に順序なしの DATA が届くと受信側はそれを捨てるので、開設直後のメッセージが失われることがあります。本チケットは webrtc の `src` を変更しておらず、`maxRetransmits` の値にかかわらず同じ挙動です。別チケットで扱います。

## 7. 検証結果

本文書の最終更新時点（develop merge-base `6c894765e` を取り込んだ後）で実行したもの:

- `packages/sctp`: `npm test`（型チェック + vitest 全件）
- `packages/webrtc`: `npx vitest run tests/transport/sctp.test.ts tests/datachannel tests/integrate/peerConnection.test.ts`
- `npm run type`、`npm run doc:check`
- 変異確認: `fastRecoveryTransmit` の loss 分岐と transmit 側の判定をそれぞれ元に戻すと、対応する回帰テストが 1 件ずつ失敗することを確認しました（確認後に src は元に戻しています）。
- `packages/sctp`: `npm run pbt:deep -- --suite loss --seeds 5000`（5000 シードすべて成功）
- 上記の webrtc テストには、`RTCDataChannelParameters` に直接 `null` を渡したチャネルが信頼チャネルのまま残るテストを含みます。
- 実行していません: `npm run test:small` 全体、E2E、ほかの suite の `pbt:deep`
