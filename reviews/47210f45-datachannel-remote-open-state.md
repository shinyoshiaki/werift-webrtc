---
ide:
  viewer: review-document
  version: 1
  title: "datachannel ハンドラー内で readyState が open になる変更"
  dock: right
  baseCommit: "c8c157b249b44d7b6cfd411aa3730f5f7246d87a"
  lineBase:
    ".": "c8c157b249b44d7b6cfd411aa3730f5f7246d87a"
---
# datachannel ハンドラー内で readyState が open になる変更

## 概要

相手が作った DataChannel は、`datachannel` を通知する時点で `readyState` が `"open"` になりました。以前は `connecting` だったため、ブラウザ向けの `if (channel.readyState === "open") channel.send(...)` は werift では何も送りませんでした。

`stateChange("open")`、`stateChanged("open")`、`open` イベントは、以前と同じくハンドラーの後に発火します。挙動が変わる点がもう 1 つあり、ハンドラー内で `pc.close()` した場合は `"open"` の状態通知が出なくなります。

## 全体の流れ

相手からの `DATA_CHANNEL_OPEN`（DataChannel を開く制御メッセージ）を受けた側の処理です。

<style>
.flow{max-width:640px;width:100%}
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow .box.new rect{stroke:var(--review-success);stroke-width:2}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 640 450" role="img" aria-label="DATA_CHANNEL_OPEN 受信時の処理順の変更前後">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:827" tabindex="0"><rect x="130" y="10" width="300" height="44" rx="6"/><text x="142" y="29">① ACK を送信キューへ</text><text x="142" y="45">sctp.ts:827</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:322" tabindex="0"><rect x="130" y="90" width="300" height="44" rx="6"/><text x="142" y="109">② openFromRemote（通知なし）</text><text x="142" y="125">dataChannel.ts:322</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/transport/sctp.ts:833" tabindex="0"><rect x="130" y="170" width="300" height="44" rx="6"/><text x="142" y="189">③ datachannel を通知</text><text x="142" y="205">sctp.ts:833</text></g>
<g class="box new" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:336" tabindex="0"><rect x="130" y="270" width="300" height="44" rx="6"/><text x="142" y="289">④ stateChange / stateChanged</text><text x="142" y="305">dataChannel.ts:336</text></g>
<g class="box" data-review-link="review-diff:packages/webrtc/src/dataChannel.ts:343" tabindex="0"><rect x="130" y="370" width="300" height="44" rx="6"/><text x="142" y="389">⑤ open を setImmediate で予約</text><text x="142" y="405">dataChannel.ts:343</text></g>
<path class="added" d="M280 54V90" marker-end="url(#arrow)"/>
<path class="added" d="M280 134V170" marker-end="url(#arrow)"/>
<path class="removed" d="M130 32H90V192H130" marker-end="url(#arrow)"/>
<path class="added" d="M280 214V270" marker-end="url(#arrow)"/>
<text x="292" y="246">停止しておらず open のまま</text>
<path class="same" d="M280 314V370" marker-end="url(#arrow)"/>
<text x="292" y="346">まだ open のまま</text>
<path class="removed" d="M430 192H470V292H430" marker-end="url(#arrow)"/>
<text x="478" y="238">connecting なら</text><text x="478" y="254">open にして通知</text>
<g transform="translate(20 428)"><line class="same" x1="0" y1="10" x2="24" y2="10"/><text x="30" y="14">変わらない</text><line class="removed" x1="130" y1="10" x2="154" y2="10"/><text x="160" y="14">消えた経路</text><line class="added" x1="260" y1="10" x2="284" y2="10"/><text x="290" y="14">足した経路</text></g>
</svg>

① ACK を通知より先にキューへ積む順序は変えていません（[packages/webrtc/src/transport/sctp.ts:827](review-diff:packages/webrtc/src/transport/sctp.ts:827)）。そのため、ハンドラー内の送信や `close()` が ACK を追い越しません。

② `openFromRemote()` は `connecting` の channel の `readyState` だけを `open` にし、何も発火しません（[packages/webrtc/src/dataChannel.ts:322](review-diff:packages/webrtc/src/dataChannel.ts:322)）。W3C webrtc-pc 6.2.3 が、`datachannel` を発火する前に状態を `open` にするよう定めています。

③ `datachannel` の通知です（[packages/webrtc/src/transport/sctp.ts:833](review-diff:packages/webrtc/src/transport/sctp.ts:833)）。リスナーの例外を隔離する扱いは変えていません。

④ `announceOpenFromRemote()` が `stateChange("open")` と `stateChanged("open")` を同期で発火します（[packages/webrtc/src/dataChannel.ts:336](review-diff:packages/webrtc/src/dataChannel.ts:336)）。channel が閉じられていれば何もしません。transport が停止していれば、呼び出し側がこの処理を呼びません（[packages/webrtc/src/transport/sctp.ts:838](review-diff:packages/webrtc/src/transport/sctp.ts:838)）。

⑤ 状態通知のリスナーが channel を閉じていないことを確かめてから、`open` を予約します（[packages/webrtc/src/dataChannel.ts:343](review-diff:packages/webrtc/src/dataChannel.ts:343)）。予約より先にメッセージが届いた場合は、`flushQueuedOpenEvent()` が `open` を先に発火します（[packages/webrtc/src/dataChannel.ts:359](review-file:packages/webrtc/src/dataChannel.ts:359)）。

## 主要変更

| 対象 | 内容 |
| --- | --- |
| `dataChannel.ts` | `setReadyStateFromRemote()` を削除し、②と④⑤の 2 メソッド（どちらも `@internal`）に分割 |
| `dataChannel.ts` | private の `transitionReadyState()` を `setReadyState()` に統合 |
| `sctp.ts` | 受信側の順序を上の図のとおりに変更 |
| テスト | `remoteOpen.test.ts` を追加し、共有の準備処理を 2 つ追加 |
| `changelog.md` | `Unreleased` の Behavior changes に追記 |

差分は次の順に読むと追えます。

1. [packages/webrtc/src/transport/sctp.ts:829](review-diff:packages/webrtc/src/transport/sctp.ts:829): 呼び出し順
2. [packages/webrtc/src/dataChannel.ts:315](review-diff:packages/webrtc/src/dataChannel.ts:315): 追加した 2 メソッド
3. [packages/webrtc/src/dataChannel.ts:287](review-diff:packages/webrtc/src/dataChannel.ts:287): `setReadyState()` への統合
4. [packages/webrtc/tests/datachannel/remoteOpen.test.ts:29](review-diff:packages/webrtc/tests/datachannel/remoteOpen.test.ts:29): 回帰テスト
5. [packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts:215](review-diff:packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts:215): 準備処理
6. [changelog.md:8](review-diff:changelog.md:8): 利用者向けの説明

## 具体例

相手が channel を作り、受け側のハンドラーが「`open` なら `"sync"` を送り、`onopen` で `"ack"` を送る」場合です。

| 段階 | 以前 | 今回 |
| --- | --- | --- |
| ハンドラー開始時の `readyState` | `connecting` | `open` |
| ハンドラー内の `"sync"` | 送らない | 送る |
| ハンドラーの後 | `stateChange("open")`、`open` | 同じ |
| 相手が受け取るもの | `"ack"` | `"sync"`、`"ack"` |

このケースは [packages/webrtc/tests/datachannel/remoteOpen.test.ts:73](review-file:packages/webrtc/tests/datachannel/remoteOpen.test.ts:73) で確認しています。

## 判断理由

**状態の変更と通知を分けた理由。** 仕様上、状態は通知前に `open` になり、`open` イベントは後で発火します。`readyState` を先に書き換えてから従来の処理を呼ぶだけでは、状態が変わらないと判定され、`stateChange` も `open` も出ません。

**`stateChange("open")` を通知の後に残した理由。** werift 独自のこの通知を前に移すと、ハンドラー内で `stateChanged.subscribe(...)` する既存の利用コードが `"open"` を受け取れません。チケットの試作では、この誤りを関連する既存テスト 594 件が検出しなかったため、専用テストを追加しています（[packages/webrtc/tests/datachannel/remoteOpen.test.ts:93](review-file:packages/webrtc/tests/datachannel/remoteOpen.test.ts:93)）。

**採らなかった案。** 互換オプションは追加していません。既定と `compatibility: "standard"` の挙動に差がないためです。`RTCDataChannelEvent` クラスの追加は対象外です。

## 確認すべき点とリスク

- **二重開始。** ハンドラー内で「`open` なら開始」と「`onopen` / `stateChanged` で開始」の両方を書いたコードは、開始処理が 2 回動くようになります。ブラウザと同じ挙動で、changelog に記載しています。
- **`pc.close()` の通知。** ハンドラー内で閉じた場合、`stateChange("open")` / `stateChanged("open")` に依存するコードは呼ばれません（[packages/webrtc/tests/datachannel/remoteOpen.test.ts:227](review-file:packages/webrtc/tests/datachannel/remoteOpen.test.ts:227)）。
- **公開 API。** 追加・削除したメソッドは `@internal` か private です。公開 API の形は変えていません。
- **ローカル起点と negotiated の channel。** 引き続き `setReadyState()` を使います。統合で消えたのはリモート起点専用の分岐だけです。
- **通知順の既存の癖（コードからの読み取りで、未実行）。** `stateChange("open")` のリスナーが `close()` すると、その後に `stateChanged("open")` が `closing` より後に届きます。2 つを続けて発火する構造は変更前からあり、テストは `open` イベントが出ないことと最後が `close` であることを確認しています（[packages/webrtc/src/dataChannel.ts:339](review-file:packages/webrtc/src/dataChannel.ts:339)）。
- **対象外。** WPT `RTCPeerConnection-ondatachannel.html` の 1 件は、`RTCDataChannelEvent` がないため失敗のままです。

## 検証結果

この文書の作成時に `c8c157b24` で実行したのは、`remoteOpen.test.ts` の 44 件だけです。すべて成功しました。

次はレビュー担当の報告で、今回は再実行していません。

- `packages/webrtc` の `npm run type`、`sourceTestLinks.test.ts`、関連する DataChannel 系テスト 332 件、変更 4 ファイルの biome check が成功

次は実装担当の報告（コミット前の作業ツリー）で、今回は再実行していません。

| 項目 | 報告された結果 |
| --- | --- |
| 修正前の `src` で新テストを実行 | readyState・送信・`pc.close()` の 12 件が失敗 |
| `npm run type`（全体） | 成功 |
| `npm run test:small` | 1 件失敗（`src` のコメントのテスト名が不一致）。修正後に `packages/webrtc` の全テストだけ再実行して成功 |
| `npm run e2e`（Chrome） | 96 件と 43 件が成功 |
| `npm run wpt` | 回帰 0 件 |
| `test:types`（import-test） | 成功 |

`test:small` 全体は修正後に再実行されていません。`pbt:deep` の実行報告はありません。文書作成時点のチケットの CI は `pending` です。
