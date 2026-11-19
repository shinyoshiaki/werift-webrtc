## 背景・下流での実例

下流の [wolkesson/dronelink](https://github.com/wolkesson/dronelink) は、低遅延の機体制御用DataChannel `{ ordered: false, maxRetransmits: 0 }` で、欠落した古いコマンドが再送され続け、遅延・滞留を引き起こすことをSITL障害試験で確認しています。現在 `patches/werift+0.24.4.patch` で回避しています。

- [下流の独自パッチ](https://github.com/wolkesson/dronelink/blob/main/patches/werift%2B0.24.4.patch)
- [下流のパッチ検証テスト](https://github.com/wolkesson/dronelink/blob/main/packages/ground-client-sdk/src/werift-patch.test.ts)
- [下流の障害試験](https://github.com/wolkesson/dronelink/blob/main/docs/sim/flight-control-drills.md)

## 現行コードと原因

2026-11-19 時点の公開 v0.28.0 / `develop` の [`packages/sctp/src/sctp.ts`](https://github.com/shinyoshiaki/werift-webrtc/blob/v0.28.0/packages/sctp/src/sctp.ts) の `SCTP.maybeAbandon()`:

```ts
const abandon =
  (!!chunk.maxRetransmits && chunk.maxRetransmits < chunk.sentCount!) ||
  this.isExpired(chunk);
```

`maxRetransmits === 0` は `!!0 === false` となるため、再送回数によるabandonmentが**常に無効**です。0は「無制限再送」ではなく「初回送信後は再送しない」の意味なので、PR-SCTPの部分信頼性に違反します。

一方、現行コードでは破棄対象チャンクの特定に `sentQueue.findIndex(v => v === chunk)` を使用し、メッセージ単位で破棄する処理が既に存在します。下流パッチ全体を移植せず、この0値の判定を直すことに対象を絞ります。

## 修正方針

1. `maxRetransmits` の「未指定」と「0」を区別する。例: `chunk.maxRetransmits !== undefined && chunk.maxRetransmits < chunk.sentCount!`（`null` を受け得るなら除外も明示）。
2. `maybeAbandon` の呼び出し箇所（T3-rtx、Fast Retransmit、その他再送判断）で、初回送信済みの0回制限チャンクが再送されず破棄・FORWARD-TSN通知されることを確認。
3. 複数フラグメントのメッセージで対象のみが破棄され、先行・後続の独立メッセージを巻き込まないことを保証。
4. `expiry`、SACK、reneging、`flightSize`、送信待ちキューとの相互作用に回帰がないことを確認。既存の #806 / #807 とテスト観点を共有してよいが問題の原因は別。

## 回帰テスト

- `maxRetransmits: 0`：初回DATA送信後、損失を注入し再送判断を発火させても**再送DATAは送出されず**、破棄/必要なFORWARD-TSNが行われる。
- `maxRetransmits: 1`：許容される再送回数だけ送信し、次の再送判断で破棄。
- 未指定：通常の信頼性ある再送を継続。
- 分割メッセージ・ordered/unordered：隣接メッセージを巻き込まず、受信側が後続の配送を継続できる。
- 実際の `RTCDataChannel` の `maxRetransmits: 0` 設定から、SCTPに0が渡ることを確認する統合試験。

## 完了条件

- 0回制限が初回送信後の再送を禁止し、後続メッセージの配送が滞留しない。
- 指定なし・1回以上の再送制限・有効期限の挙動が変わらない。
- 上記テストをCIへ追加し、下流dronelinkのパッチを外しても同じ要件を満たせる。

関連：#714 / PR #793（DCEPのorderedフラグ修正）、#806 / #807（T3/flightSizeの別問題）。**DCEP修正だけではこの0値の問題は解消されません。**