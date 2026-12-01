---
ide:
  viewer: review-document
  version: 1
  title: "SCTP maxRetransmits: 0 の再送制限修正"
  dock: right
  baseCommit: a5d38a43550dda31dcce3721dc6336ff040bd2ea
---
# SCTP `maxRetransmits: 0` の再送制限を有効にする修正

## 1. 概要

`SCTP.maybeAbandon()` が `!!chunk.maxRetransmits` で判定していたため、`maxRetransmits: 0` が「制限なし」と同じに扱われ、PR-SCTP の破棄が働いていませんでした。判定を `!= undefined` に直し、`0` を「初回送信のみ・再送しない」として扱うようにしました。実装の変更は 3 箇所です。`maybeAbandon()` の判定、`strikeChunk` の破棄済みチャンクのガード、`fastRecoveryTransmit` を再送対象があるときだけ立て、`transmitOnce()` で再送対象が残らなければ下ろす変更です。残りはテストと changelog です。

`baseCommit` は最初の実装コミット `a5d38a435` です。その後のレビュー指摘への修正（`strikeChunk` のガード、共有ヘルパー移動、changelog の修正）は後続コミットに含まれます。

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
<li>bufferedAmount を解放し、後続メッセージを配送</li>
</ol>
</div>
</div>

図の注記: 同じ入力（損失した初回送信）から、`maybeAbandon()` の 1 判定で経路が分かれます。赤が問題の経路、緑が修正後の経路です。

## 4. 主要変更

### 本体: 判定の修正

[packages/sctp/src/sctp.ts:1923](review-file:packages/sctp/src/sctp.ts:1923) で `chunk.maxRetransmits != undefined && chunk.maxRetransmits < chunk.sentCount` にしました。変更の核は [packages/sctp/src/sctp.ts](review-diff:packages/sctp/src/sctp.ts:1923) です。

- `undefined` と `null` は無制限のままです。`null` は JavaScript から `werift-sctp` を直接使う場合に備えて除外しています。
- `sentCount` は `number` 初期化済みなので、不要な `!` を外しました。
- `send()` の `maxRetransmits` オプションに TSDoc を追加しました。[packages/sctp/src/sctp.ts:1305](review-file:packages/sctp/src/sctp.ts:1305)
- `strikeChunk` の直前に重複していた旧コメントを削除しました。
- `strikeChunk` の先頭に `if (chunk.abandoned || chunk.fastRetransmitted) return false;` を追加しました。破棄済みチャンクの欠落報告が 3 回溜まると loss と判定され、再送対象がないのに ssthresh と cwnd が半減し fast recovery に入っていたためです（既存の欠陥ですが、`maxRetransmits: 0` で到達しやすくなりました）。

### テスト

- 新規 [packages/sctp/tests/maxRetransmits.test.ts](review-file:packages/sctp/tests/maxRetransmits.test.ts) に次を追加しました。
  - 未指定または `null` は T3 のたびに再送する。
  - `0` は初回送信を行い、SACK で解放される。
  - `0` は Fast Retransmit 経路でも再送せず破棄する。
  - `expiry` と `maxRetransmits` は OR 条件。
  - 損失注入した実 SCTP ペアで、1 件目を落としても 2 件目が届く。
  - 信頼メッセージ A、`maxRetransmits: 0` の分割メッセージ B、信頼メッセージ C を並べ、B のみ破棄する。ordered / unordered の両方を検証する。
- `receiveSackChunk` の loss 処理で、再送待ちチャンクが 1 つもないとき（全て破棄された Fast Retransmit）は `fastRecoveryTransmit` を立てないようにしました。また `transmitOnce()` の再送処理後に `retransmitCount === 0` なら同フラグを下ろします（期限切れで再送前に破棄された場合など）。消費されない cwnd 超過許可が残るのを防ぎます。回帰テストあり。
- 破棄済みチャンクへの miss 報告の回帰テストを追加しました。cwnd=20000 / ssthresh=100000 に設定し、3 回の SACK 後も ssthresh が変わらず `fastRecoveryExit` が未設定であることを確認します。ガードを外すと失敗します。
- `sentForwardTsns` / `sendMessage` を `tests/utils.ts` の共有ヘルパーに移しました。
- `fireT3` を describe ローカルから共有ユーティリティへ移しました。[packages/sctp/tests/utils.ts:519](review-file:packages/sctp/tests/utils.ts:519) / [packages/sctp/tests/sctp.test.ts](review-diff:packages/sctp/tests/sctp.test.ts)
- webrtc 層で、送信側チャネルと DCEP で作られた受信側チャネルの両方が SCTP へ `maxRetransmits: 0` を渡すことを検証します。[packages/webrtc/tests/transport/sctp.test.ts](review-diff:packages/webrtc/tests/transport/sctp.test.ts)

### changelog

[changelog.md](review-diff:changelog.md) の Bug Fixes に追記しました。`bufferedAmount` は最初にネットワークへ渡した時点で減り、破棄で解放されるのは未送信の断片だけ、という実際の挙動に合わせた記述です。

## 5. 判断理由

- 修正範囲は `maybeAbandon()` の判定、`strikeChunk` の破棄済みガード、`fastRecoveryTransmit` の立て方に絞りました。破棄タイミングを初回送信直後に前倒しする案や、下流 dronelink パッチ全体の移植は、RFC 3758 の「再送判断時に abandon 判定する」規則から外れるため採用していません。
- `send()` で `null` を `undefined` に正規化する案より、`!= undefined` の 1 判定のほうが変更が小さいため、後者にしました。
- DCEP から `sctp.send()` への受け渡し（webrtc 層）は元から 0 を保持していたため、コードは変更せずテストだけ追加しました。

## 6. レビュアーが確認すべき点・リスク

- 挙動が変わるのは `maxRetransmits: 0` を明示した利用者だけです。未指定、`1` 以上、`maxPacketLifeTime` の挙動は変わりません。
- 破棄は初回送信直後ではなく、最初の再送判断（T3-rtx または 3 回の miss indication）で行われます。この設計は従来どおりです。
- 公開 API のシグネチャは変わらないため、`npm run doc` の再生成は行っていません。TSDoc は内部寄りの `send()` オプションに追加したもので、`npm run doc:check` は実行していません。
- Fast Retransmit 経路は `fastRetransmitted` と `abandoned` のガード付きの `strikeChunk` を前提にしています。破棄判定が先に走るため、フラグの有無とは独立に FORWARD-TSN が送られます。

## 7. 検証結果

- 実行済み:
  - `packages/sctp`: `npm test`（型チェック + vitest 全件）→ 19 ファイル pass（本節の最終実行結果は報告参照）
  - `packages/webrtc`: `npx vitest run tests/transport/sctp.test.ts` → 27 テスト pass（前回実行）
  - 確認レビューのキューで `npm run type` が成功
- 実行していません: `npm run test:small` 全体、`npm run doc:check`、`npm run pbt:deep`。
