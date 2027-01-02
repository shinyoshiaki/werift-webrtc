---
ide:
  viewer: review-document
  version: 1
  title: "[ICE] pair 選択後に残る Ta の待機をなくす"
  dock: right
  baseCommit: "34a96cf9b1e6ca2155d5904050ad8c668dd9b3ba"
  lineBase:
    ".": "34a96cf9b1e6ca2155d5904050ad8c668dd9b3ba"
---
# [ICE] pair 選択後に残る Ta の待機をなくす

## 概要

`Connection.connect()` は candidate pair を選択した後も、実行中のチェック間隔（Ta、20 ms）が満了するまで完了しませんでした。この待機を、選択、nomination の断念、世代の終了（`restart()` / `restartRemote()` / `close()`）で打ち切るようにしました。SPED 無効時の DTLS 開始は最大 20 ms 早くなり、選択前のチェック間隔と公開 API は変わりません。

## 主要変更

変更した製品コードは `packages/ice/src/ice.ts` の 1 ファイルです。ほかはテスト、テスト用コメント、`changelog.md` です。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;stroke-width:2;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 470" role="img" aria-label="connect() の待機の Before / After">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2206" tabindex="0"><rect x="30" y="20" width="250" height="44" rx="6"/><text x="42" y="38">① scheduling loop</text><text x="42" y="54">ice.ts:2206</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:2275" tabindex="0"><rect x="30" y="120" width="250" height="44" rx="6"/><text x="42" y="138">② waitForNextCheckSlot</text><text x="42" y="154">ice.ts:2275</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/ice.ts:1028" tabindex="0"><rect x="370" y="120" width="240" height="44" rx="6"/><text x="382" y="138">③ endCheckList</text><text x="382" y="154">ice.ts:1028</text></g>
<g class="box"><rect x="370" y="20" width="240" height="44" rx="6"/><text x="382" y="38">④ restart / close</text><text x="382" y="54">remoteChecks を abort</text></g>
<g class="box"><rect x="30" y="270" width="250" height="44" rx="6"/><text x="42" y="288">⑤ 完了処理 → connected</text><text x="42" y="304">ice.ts:2245</text></g>
<g class="box"><rect x="370" y="270" width="240" height="44" rx="6"/><text x="382" y="288">⑥ connectError で reject</text><text x="382" y="304">世代の終了</text></g>
<g class="box"><rect x="30" y="360" width="250" height="44" rx="6"/><text x="42" y="378">⑦ dtlsTransport.start</text><text x="42" y="394">SPED 無効時</text></g>
<path class="same" d="M100 64V120" marker-end="url(#arrow)"/>
<path class="same" d="M200 120V64" marker-end="url(#arrow)"/>
<text x="208" y="96">次の周回</text>
<path class="removed" d="M90 164V270" marker-end="url(#arrow)"/>
<text x="98" y="196">20 ms の満了後に抜ける</text>
<path class="added" d="M250 164V270" marker-end="url(#arrow)"/>
<text x="258" y="238">即時に起きて抜ける</text>
<path class="added" d="M370 142H280" marker-end="url(#arrow)"/>
<text x="296" y="134">abort</text>
<path class="added" d="M370 48H320V128H280" marker-end="url(#arrow)"/>
<path class="added" d="M280 156H490V270" marker-end="url(#arrow)"/>
<text x="352" y="194">世代の終了で起きた場合</text>
<path class="same" d="M155 314V360" marker-end="url(#arrow)"/>
<g transform="translate(30 435)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="270" y1="10" x2="294" y2="10"/><text x="300" y="14">足した経路</text></g>
</svg>

① loop の先頭は `checkListDone` を見て抜けます。以前の `nominated && iceControlling && replacesSelection()` という条件は、この判定に置き換わりました。controlled 側と、選択を置き換えない構成でも、決着後は新しいチェックを始めません。
[packages/ice/src/ice.ts:2206](review-diff:packages/ice/src/ice.ts:2206)

② 待機は `timers.setTimeout` に `pacing` signal を渡します。`pacing` は、`connect()` 開始時点の世代の `remoteChecks` と `checkListEnd` を `AbortSignal.any` でまとめたものです。abort 以外の例外はそのまま投げます。
[packages/ice/src/ice.ts:2275](review-diff:packages/ice/src/ice.ts:2275)、
[packages/ice/src/ice.ts:2066](review-diff:packages/ice/src/ice.ts:2066)

③ 決着は `endCheckList()` にまとめました。結果をキューに入れ、`checkListDone = true` にして、`checkListEnd` を abort します。呼び出し元は選択の成立と nomination の断念の 2 か所です。`connect()` は後の microtask で再開するので、呼び出し元の同期処理は先に終わります。
[packages/ice/src/ice.ts:1028](review-diff:packages/ice/src/ice.ts:1028)、
[packages/ice/src/ice.ts:3228](review-diff:packages/ice/src/ice.ts:3228)、
[packages/ice/src/ice.ts:3926](review-diff:packages/ice/src/ice.ts:3926)

④ 世代の終了には既存の signal を使います。新しい世代の `checkListEnd` は `reopenCheckList()` が作り直すため、旧世代の決着は新世代の待機を起こしません。`restart()` と `restartRemote()` の重複していたリセット処理も、このメソッドにまとまりました。
[packages/ice/src/ice.ts:1017](review-diff:packages/ice/src/ice.ts:1017)

⑤ 完了処理（結果の読み取り、残チェックの取り消し、consent の開始、`connected` への遷移）は変えていません。始まる時刻が早くなります。
[packages/ice/src/ice.ts:2245](review-file:packages/ice/src/ice.ts:2245)

⑥ 世代が終わって起きた場合は、loop 先頭の `ended.aborted` が先に判定されます。エラーは従来と同じで、restart は `IceRestartedError`、close は `ICE negotiation failed` です。

⑦ webrtc 側のコードは変えていません。SPED 無効時は `iceTransport.start()` の完了後に DTLS が始まるため、短縮がそのまま効きます。
[packages/webrtc/src/negotiation/transportActivation.ts:412](review-file:packages/webrtc/src/negotiation/transportActivation.ts:412)

### テストと文書

| 対象 | 内容 |
| --- | --- |
| [packages/ice/tests/ice/check-list-end.test.ts:44](review-diff:packages/ice/tests/ice/check-list-end.test.ts:44) | 選択と同じ仮想時刻に完了する（4 方式 × trickle の有無） |
| [packages/ice/tests/ice/check-list-end.test.ts:90](review-diff:packages/ice/tests/ice/check-list-end.test.ts:90) | 選択前は 20 ms 間隔で、選択後は loop からチェックが出ない |
| [packages/ice/tests/ice/generation-end.test.ts:90](review-diff:packages/ice/tests/ice/generation-end.test.ts:90) | 中断と断念が即時に決着し、旧世代の遅い成功は新世代に影響しない |
| [packages/ice/tests/ice/semi-aggressive.test.ts:485](review-diff:packages/ice/tests/ice/semi-aggressive.test.ts:485) | 選択の 0 / 5 ms 後に開く上位 pair へ両側が移る（実ソケット） |
| [packages/webrtc/tests/transport/dtlsStartAfterSelection.test.ts:47](review-diff:packages/webrtc/tests/transport/dtlsStartAfterSelection.test.ts:47) | 選択後にチェック間隔の待機が満了しなくても DataChannel が開く |
| [packages/webrtc/tests/utils.ts:344](review-diff:packages/webrtc/tests/utils.ts:344) | `waitForRelayChecks` を追加（下の確認点 3） |
| [changelog.md:25](review-diff:changelog.md:25) | 利用者向けの変更点を追記 |

## 具体例の追跡

controlling の agent に pair が 6 つあり、3 つ目のチェックを 40 ms で送り、45 ms で最優先の pair が成功する場合です。[2 つ目のテスト](review-file:packages/ice/tests/ice/check-list-end.test.ts:90)がこの状況を使っています。

| 時刻 | 変更前（コードからの読み取り） | 変更後 |
| --- | --- | --- |
| 45 ms | `checkListDone` になるが、loop は待機中 | `endCheckList` が待機を abort し、loop を抜ける |
| 45 ms | — | 残チェックを取り消し、`connected` |
| 60 ms | 待機が満了し、完了処理に進む | 何も起きない |

## 判断理由

- **世代ごとの signal を使う理由**: signal は状態が残るため、`schedulingChecks()` の中で同期的に決着しても、次の待機がすぐに戻ります。待機中だけ登録する waker では取りこぼします。
- **loop 先頭の判定が必要な理由**: abort 済みの signal では待機が 0 になります。判定がないと、残った Waiting の pair を間隔なしで送ります。signal と `checkListDone` の判定は組で扱ってください。
- **採用しなかった案**（チケット記載）: 外側の `Promise.race` は元の loop が残ります。`checkComplete()` から直接 `connected` にすると、残チェックの整理と consent の開始が抜けます。Ta の短縮は nomination 前の送信量を増やします。

## レビュアーが確認すべき点とリスク

1. **controlled 側の上位 pair のチェックが早く打ち切られます。** 以前は選択後の残り時間（最大 20 ms）に届いた応答を採用していました。取り消されたチェックが相手の指名を受けていれば、[checkCancelled](review-file:packages/ice/src/ice.ts:3592) が再開します。
2. **選択後に Waiting になった pair を loop は送りません。** RFC 8445 §8.1.2 に沿う変更です。必要なチェックは triggered check、`FailoverMonitor`、`checkOutrankingPairs()` が担います。
3. **`connected` の時点で relay のチェックが残ることがあります。** TURN の認証回数を数える既存テストは、20 ms の待機に暗黙に依存していて 1 件失敗しました。テストを条件待ちに直しています。利用側で「`connected` なら TURN へのリクエストは終わっている」と仮定している場合は影響を受けます。
   [packages/webrtc/tests/transport/ice.test.ts:839](review-diff:packages/webrtc/tests/transport/ice.test.ts:839)
4. **`connected`、consent の開始、`iceconnectionstatechange` が最大 20 ms 早まります。**
5. **`werift-ice` を直接使い、restart せずに `connect()` を呼び直す場合の挙動が変わります（コード読解のみで未実行）。** `resetNominatedPair()` は `checkListDone` を戻しません。以前は controlled 側などで loop がチェックを送りましたが、今は最初の周回で抜けます。webrtc の negotiation は `checksStarted` を見て呼び直さないため、通常の経路には当たりません。公開 API の直接利用まで保証するかは判断してください。
   [packages/ice/src/ice.ts:1124](review-file:packages/ice/src/ice.ts:1124)

公開 API、オプション、データ形式の変更はありません。

## 検証結果

この文書の作成では、テストも計測も実行していません。以下は実装者の報告と、最終承認（Codex、対象コミット `34a96cf9b`）の記録の転記です。

| 項目 | 結果 |
| --- | --- |
| `npm run type`、`npm run test:small` | 成功（実装者、レビュー） |
| `packages/ice` の型検査とテスト | 5245 件成功、19 件 skip（レビュー） |
| `packages/webrtc` のテスト一式（再試行なし） | 9125 件成功（実装者） |
| ICE の `pbt:deep` | 全 19 種で失敗 0（実装者）、確定失敗 0（レビュー） |
| E2E Chromium | 139 件成功（実装者）。レビューでも成功 |
| E2E Firefox | 87 件成功、9 件 skip（実装者）。レビューでは未実行 |
| pion との opt-in SPED テスト | 未実行 |

`createAnswer()` 開始から DataChannel open までの時間（loopback、変更前 → 変更後）は次のとおりです。

| 計測 | 中央値 | p95 | 最大 |
| --- | --- | --- | --- |
| 実装者（各 300 回） | 40.4 → 21.5 ms | 49.7 → 35.8 ms | 62.7 → 72.8 ms |
| レビュー（各 100 回） | 42.6 → 25.7 ms | 記録なし | 63.0 → 47.2 ms |

どちらの計測でも、200 ms 級の外れ値は両側で 0 回でした。この回数では、低頻度の事象までは否定できません。SPED 有効時とブラウザ相手の短縮量は記録にありません。

**未完了の事項**: 文書作成時点のチケットの CI 状態は `pending`（キュー待ち）です。チケットが求める計測値の PR への記録は、PR 作成時に必要です。
