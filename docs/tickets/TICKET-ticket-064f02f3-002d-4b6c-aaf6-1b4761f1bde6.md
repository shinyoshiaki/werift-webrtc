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

---

# 詳細化（2026-11-19 調査, `develop` = `da3d300c1`）

## 0. 最新 develop での修正状況（2026-12-01 確認, `origin/develop` = `948a001b2`）

**未修正。** `origin/develop` の `packages/sctp/src/sctp.ts:1915-1917` の `maybeAbandon()` は、現在も `!!chunk.maxRetransmits && chunk.maxRetransmits < chunk.sentCount!` のままです。`maxRetransmits` に関するコミット、`maxRetransmits: 0` の SCTP テスト、changelog の記載はいずれも追加されていません（SCTP テストは `sctp.test.ts:844` の `maxRetransmits: 1` のみ）。

調査時点（`da3d300c1`）以降に develop へ入った、本チケットに関係する変更:

- **行番号のずれ**: `maybeAbandon` は `:1910`、`timer3Expired` は `:1681`（`maybeAbandon` の呼び出しは `:1693`）、`transmit()` 再送ループの expiry 判定は `:1450`、`strikeChunk` は `:1935`、`updateAdvancedPeerAckPoint` は `:1880`、`abandonMessage` は `:1967`。以下の本文中の行番号は `da3d300c1` 時点の値なので、実装時は develop に rebase してから読み替える。
- **`strikeChunk` に `fastRetransmitted` フラグが追加された**: 1 chunk につき Fast Retransmit は 1 回だけで、以降の損失は T3-rtx に任せる（RFC 9260 §7.2.4）。`maxRetransmits: 0` の chunk は最初の 3 miss で `maybeAbandon` に入るため、修正後は Fast Retransmit 経路でも破棄される。テスト #2 は、`fastRetransmitted` によって 2 回目以降の strike が無視されても FORWARD-TSN が送られることを確認する。
- `strikeChunk` の直前に TSDoc が 2 つ重複している（`:1934` の旧コメントが残っている）。本チケットの範囲外だが、同じ箇所を触るなら旧コメントを削除してよい。
- changelog の未リリース節に、PR-SCTP で破棄された message（`maxRetransmits` / `maxPacketLifeTime`）の分は `bufferedAmount` から差し引かれる、という記述が追加された。修正後は `maxRetransmits: 0` の破棄でも `bufferedAmount` が減ることを、webrtc 統合テスト（#10）で併せて確認するとよい。

## 1. 目的と背景

- RFC 3758（PR-SCTP）/ RFC 8831・8832 の「再送回数制限」ポリシーでは `maxRetransmits = n` は「初回送信 + 最大 n 回の再送」。`n = 0` は**再送しない**であり、`undefined`（未指定 = 完全信頼）とは意味が異なる。
- 現行 `SCTP.maybeAbandon()`（`packages/sctp/src/sctp.ts:1773-1786`）は `!!chunk.maxRetransmits` で判定しているため、`0` が「制限なし」と同じ扱いになり、`maxRetransmits: 0` のチャネルは損失時に**完全信頼チャネルと同様に再送され続ける**。expiry（`maxPacketLifeTime`）は別条件なので影響を受けない。
- 低遅延制御用途（下流 dronelink の `{ ordered: false, maxRetransmits: 0 }`）で古いコマンドが滞留・遅延する。下流パッチを不要にすることが最終目標。
- DCEP 側（`packages/webrtc/src/transport/sctp.ts:376-381` の `channel.maxRetransmits !== null`、受信側 `:268-269`）と `RTCSctpTransport.send` から `sctp.send()` への受け渡し（`:461-466` の `channel.maxRetransmits ?? undefined`）は **0 を正しく保持している**。0 が失われるのは SCTP 層の判定 1 箇所のみ。

## 2. 実装すべき変更

### 2.1 本体修正（必須・最小）

`packages/sctp/src/sctp.ts` `maybeAbandon()`:

```ts
const abandon =
  (chunk.maxRetransmits != undefined &&
    chunk.maxRetransmits < chunk.sentCount) ||
  this.isExpired(chunk);
```

- `sentCount` は `DataChunk` で `number = 0` 初期化済み（`packages/sctp/src/chunk.ts:205`）なので `!` は不要。
- `maxRetransmits` の型は `number | undefined`（`chunk.ts:209`, `send()` の options `sctp.ts:1177-1178`）。webrtc 層は `?? undefined` で null を落としているが、`werift-sctp` を JS から直接使う利用者が `null` を渡す可能性に備え、`!= undefined`（null も除外）を推奨。既存コードにも `this.fastRecoveryExit != undefined` の書き方がある。あるいは `send()` で `null` を `undefined` へ正規化してもよい。

### 2.2 呼び出し箇所ごとの挙動確認（コード変更は原則不要）

`maybeAbandon` は「再送判断の時点」でのみ呼ばれる。修正後の `maxRetransmits: 0` の挙動は以下になる（初回送信で `sentCount = 1`、`0 < 1` で破棄対象）。

| 呼び出し元 | 場所 | 修正後の挙動 |
| --- | --- | --- |
| T3-rtx 満了 `timer3Expired` | `sctp.ts:1546-1576` | 未 ACK / 未破棄の全 outstanding chunk を `maybeAbandon` → 再送マークせず破棄、`updateAdvancedPeerAckPoint()` で FORWARD-TSN 生成 → `transmit()` で送出 |
| Fast Retransmit `strikeChunk`（3 miss） | `sctp.ts:1789-1799` | 再送マークせず破棄。`receiveSackChunk` 側の後続処理で `updateAdvancedPeerAckPoint` が走ることを確認する |
| reneging 検出 → `strikeChunk` | `sctp.ts:980-1000` | 同上（gap-ack 後に取り消された chunk も 0 回制限なら破棄される。RFC 3758 上許容） |
| `transmit()` 再送ループ | `sctp.ts:1314-1346` | `isExpired && maybeAbandon` のみ。`retransmit` マーク済み chunk は上記経路で既に判定済みなので 0 回制限の chunk はここに来ない（来ないことをテストで担保） |
| `outboundQueue` 未送信分 | `sctp.ts:1349-1385` | 未送信（`sentCount = 0`）は対象外。`maxRetransmits` は初回送信を妨げない（`0 < 0` は false）ことを確認 |

- 破棄タイミングは「初回送信直後」ではなく「再送判断時（T3 満了 or 3 回の miss indication）」。これは RFC 3758 の sender 側ルール（再送しようとした時点で abandon 判定）に沿っており、本チケットではこの設計を変えない。

### 2.3 メッセージ単位の破棄（既存処理の確認）

- `abandonMessage(chunkPos)`（`sctp.ts:1819-1857`）が `FIRST_FRAG`〜`LAST_FRAG` の範囲だけを `markAbandoned` し、`outboundQueue` に残る後続フラグメントも同時に破棄する。隣接メッセージは巻き込まない（expiry 起点では `sctp.test.ts:474` の `"abandoned chunks of the expired message are not counted after FORWARD TSN"` で検証済み。maxRetransmits 起点の同等テストは未整備）。
- `updateAdvancedPeerAckPoint()`（`sctp.ts:1742-1771`）は sentQueue 先頭から連続する abandoned のみを進めるため、先頭に未破棄の独立メッセージがある場合はそれが ACK されるまで FORWARD-TSN が出ない。これは正しい挙動（ACK 後に出る）。
- ordered の場合は FORWARD-TSN の stream/SSN が付与され、受信側 `receiveForwardTsnChunk` が後続 ordered メッセージの配送を再開する。unordered は stream エントリを付けない（`SCTP_DATA_UNORDERED` 判定）。

## 3. 技術的アプローチ / テスト計画

### 3.1 テスト配置（既存ユーティリティを再利用）

- 単体（mock transport）: `packages/sctp/tests/sctp.test.ts` の既存テスト `"maxRetransmits abandonment releases the flight size"`（`:515`）の隣に、`maxRetransmits` の境界値を table-driven（`test.each`）で追加する。ヘルパーは `packages/sctp/tests/utils.ts` の `createMockSctp` / `sentDataTsns` / `sentChunks` / `receiveSack` / `buildSack` / `tsnBefore` / `sentQueueOf` / `flightSizeOf` / `expectFlightSizeInvariant` / `disposeMockSctp` を使う（`fireT3` は `sctp.test.ts:284` の describe ローカル関数。新ファイルで使う場合は `tests/utils.ts` へ移す）。新しい共有 Arrange が必要なら `tests/utils.ts` に追加する（AGENTS.md Do 6）。
- 結合（実 SCTP ペア + 損失注入）: `packages/sctp/tests/lifetime.test.ts` と同様に `createLossyPrSctpPair` / `recorder.dropData` / `advancePastT3` / `recordedData` / `recordedForwardTsns` / `flushImmediates` を使う。ファイルは `lifetime.test.ts` に `describe("PR-SCTP retransmission-count (maxRetransmits) abandonment")` を追加するか、新規 `tests/maxRetransmits.test.ts`。
- webrtc 統合: `packages/webrtc/tests/utils.ts` の `DCEP_CHANNEL_TYPE_CASES` に `maxRetransmits: 0` ケースが既にあり、DCEP の channelType / reliability と remote 側 `maxRetransmits` は検証済み。**不足しているのは「`RTCDataChannel.send()` → `sctp.send()` に `maxRetransmits: 0` が渡る」こと**なので、`packages/webrtc/tests/transport/sctp.test.ts` で `sctp.send` を spy して options を検証する（送信側・DCEP で作られた受信側の両方）。

コメントは日本語で `// Arrange:` / `// Act:` / `// Assert:` を付ける。

### 3.2 テストケース

| # | 設定 | Act | Assert |
| --- | --- | --- | --- |
| 1 | `maxRetransmits: 0`, 単一 chunk | 初回送信後 T3 を 1 回発火 | 再送 DATA 0 件、FORWARD-TSN（cumulativeTsn = 対象 TSN）送出、`sentQueue` 空、`flightSize` 0 |
| 2 | `maxRetransmits: 0` | 後続 TSN の gap SACK を 3 回受けて Fast Retransmit を発火 | 再送 DATA 0 件、破棄 + FORWARD-TSN、`expectFlightSizeInvariant` |
| 3 | `maxRetransmits: 1` | T3 1 回目 | 1 回だけ再送 |
|   |  | T3 2 回目 | 再送 0 件、FORWARD-TSN（既存 `:515` テストと統合してよい） |
| 4 | `maxRetransmits: 2`（任意） | T3 を 3 回 | 2 回再送し 3 回目で破棄 |
| 5 | 未指定 | T3 を複数回 | 毎回再送、FORWARD-TSN なし、`abandoned === false` |
| 6 | `maxRetransmits: 0` | 損失なしで送信 | 初回送信は行われ、通常通り ACK で sentQueue から外れる（`sentCount = 0` の未送信 chunk は破棄されない） |
| 7 | `maxRetransmits: 0`、分割メッセージ（MTU 超）を独立メッセージ A(信頼) / B(0 回制限, 複数 fragment) / C(信頼) の間に挟む × ordered / unordered | B のみ損失 → T3 | B の全 fragment だけ abandoned、A・C は再送され配送される。ordered は FORWARD-TSN に stream/SSN が載り、受信側で C 以降が配送される |
| 8 | 実ペア (`createLossyPrSctpPair`) `{ ordered: false, maxRetransmits: 0 }` | 1 件目を drop → 時間を進める → 2 件目送信 | 受信側は 2 件目を受信、1 件目は届かない、受信側累積 TSN が破棄分を越える、送信側 `sentQueue` 空 |
| 9 | expiry と併用（`expiry` + `maxRetransmits: 0` は webrtc 層では同時指定不可だが SCTP API では可能） | 片方の条件で破棄 | どちらか一方で破棄されること（OR 条件の回帰確認、任意） |
| 10 | webrtc `createDataChannel("x", { ordered: false, maxRetransmits: 0 })` | `send()` | `sctp.send` の options が `{ maxRetransmits: 0, ordered: false, expiry: undefined }`。DCEP で作られたリモート側チャネルの `send()` でも 0 が渡る |

## 4. 制約・注意点

- **修正範囲は判定 1 行に絞る**。下流パッチ全体の移植や破棄タイミングの変更（初回送信直後に即破棄する等）は行わない。
- `!!` / truthy 判定で 0 を落としている箇所が他にないか確認する（今回の調査では `maxRetransmits` の truthy 判定は `maybeAbandon` のみ。webrtc 側は `!== null` / `??` で正しい）。
- RTT 計測（`receiveSackChunk` の `sentCount === 1` 判定, `sctp.ts:939`）、`renegingCandidateCount`、`flightSize` の増減は `markAbandoned` / `abandonMessage` / `updateAdvancedPeerAckPoint` で既に扱われている。0 回制限で破棄経路に入る頻度が上がるだけなので、新規テストで `expectFlightSizeInvariant` / `findFlightSizeViolation` を必ず通す。
- #806 / #807（T3 / flightSize）とはテスト観点を共有するが原因は別。既存テストの期待値を書き換えて通すことはしない。
- `packages/webrtc/tests/transport/sctp.test.ts` の `"remote peer sends DATA chunks with the $name delivery mode"` は損失なし前提なので影響しない想定だが、`maxRetransmits: 0` ケースで再送由来の重複がなくなる点だけ確認する。
- fake timer（`vi.useFakeTimers({ toFake: ["setTimeout","clearTimeout","Date"] })`）は `createLossyPrSctpPair` が handshake 後に入れる。T3 初期値は 3s（`PAST_T3_MS = 3100`）。
- TypeScript は erasable syntax のみ（`enum` 禁止など）。`npm run format` を実行してからレビューへ。
- ホスト依存で既に失敗するテストがある（multi-interface ホストでの tcp active-only 件数、setConfiguration 系、modern_sdp）。webrtc 全体実行時に混同しないこと。

## 5. ドキュメント

- `changelog.md` の次版 Bug Fixes に追記: 「**DataChannel `maxRetransmits: 0` が再送しないようになった** (`werift-sctp`, `werift`)。`0` が無制限扱いになり、損失した message が再送され続けていた。初回送信後の再送判断（T3-rtx / Fast Retransmit）で PR-SCTP により破棄し、FORWARD-TSN で受信側を先へ進める。」
- `packages/sctp/README.md` に PR-SCTP オプションの説明があれば `maxRetransmits` の意味（初回 + n 回再送、0 は再送なし）を明記。公開 API のシグネチャは変わらないので `npm run doc` 再生成は不要（TSDoc を追加した場合は再生成）。
- `SCTP.send()` の `maxRetransmits` に TSDoc（「再送回数の上限。0 は初回送信のみ」）を付けると今後の退行防止になる。

## 6. 検証コマンド

```sh
cd packages/sctp && npm test            # type + vitest
cd packages/webrtc && npx vitest run tests/transport/sctp.test.ts tests/integrate/datachannel.test.ts
npm run type && npm run test:small      # sctp と webrtc の両方に触れるため
npm run format
```

## 7. 完了条件（チェックリスト）

- [ ] `maybeAbandon` が `maxRetransmits === 0` を「再送なし」として扱い、`undefined` / `null` は無制限のまま。
- [ ] `maxRetransmits: 0` で T3-rtx・Fast Retransmit（reneging 含む）のいずれでも再送 DATA が出ず、FORWARD-TSN が送られ、`sentQueue` / `flightSize` が残らない。
- [ ] `maxRetransmits: 1`（および 2）は許容回数だけ再送後に破棄、未指定は再送継続、expiry の挙動は不変（`lifetime.test.ts` 全件 pass）。
- [ ] 分割メッセージ破棄が隣接メッセージを巻き込まず、ordered / unordered いずれも受信側が後続を配送できる。
- [ ] webrtc 層で `RTCDataChannel` の `maxRetransmits: 0` が送信側・DCEP 受信側の両方から `sctp.send()` に 0 として渡ることを検証するテストがある。
- [ ] 上記テストが `npm run test:small`（CI）に含まれ pass。`npm run type` pass、`npm run format` 済み。
- [ ] `changelog.md` 追記。

---

# 追加要件（2026-12-03, レビュー修正ラウンド 9 以降）

## 背景

本体のコードはラウンド 3 以降のレビューで正しいと判定されている。それ以降の非承認は、すべて「文書・コメントの記述が実装と食い違う」指摘だった（ラウンド 3: cwnd のアサーションが常に成立する／レビュー文書が古い、ラウンド 4・5: `fastRecoveryTransmit` が残る経路、ラウンド 9: changelog の「`null` は無制限」が `createDataChannel` の `null` → `0` 変換と矛盾）。原因は、指摘された 1 文だけを直し、同じ種類の誤りが他の場所に残っていたこと。

補足: §0 の「修正後は `maxRetransmits: 0` の破棄でも `bufferedAmount` が減ることを確認するとよい」は実装と異なる。`RTCSctpTransport` は `SCTP.send()` が `sent` で解決した時点（最後の断片の初回送信時）に `bufferedAmount` を減らし、破棄で解放されるのは未送信の断片（`SctpSendResult.abandoned`）だけである。changelog とレビュー文書はこの実際の挙動で記述している。

## 要件

1. diff 内のすべての主張（`changelog.md` の該当エントリ、`reviews/064f02f3-sctp-max-retransmits-zero.md` の全節、`sctp.ts` の差分のコメントと TSDoc、テストの Act / Assert コメント）を、公開 API → webrtc の transport → `SCTP` の経路まで含めて実装と突き合わせ、食い違いをまとめて直す。
2. changelog の主張には裏付けるテストを用意する（`createDataChannel({ maxRetransmits: null })` が `0` になり、`undefined` は信頼チャネルのまま: `packages/webrtc/tests/integrate/peerConnection.test.ts`）。
3. `fastRecoveryTransmit` の回帰テストは、内部状態を手で書き換えず実経路で再現し、各テストが対応する実装変更 1 つずつを単独で検出できるようにする。
   - loss 分岐（`= this.retransmitCount > 0`）: SACK 処理と transmit の間の状態を公開フック `onSackReceived` で観測する。
   - transmit 側（`retransmitCount === 0` なら下ろす）: 寿命付きチャンクに 3 回の miss を与え、`onSackReceived` の中で fake の `Date` を進めて transmit 前に寿命を切らす。
4. webrtc の追加テストは、失敗時も transport が残らないよう `stop()` を `finally` で呼ぶ。
5. 範囲外の既存事項（`maxPacketLifeTime: 0` は初回送信前に破棄される、T3-rtx の RTO バックオフなし、`SCTP.send()` が `maxRetransmits` の `NaN` / 負値を検証しない）は、develop と同じ挙動で本チケットの範囲外であることをレビュー文書 §6 に明記する。
6. 変更は未コミットのまま `ticket review`（`--review-agent-source` なし）で確認レビューに出し、承認は `ticket get` の `reviewStatus` だけで判断する。

## 完了条件（追加）

- [x] changelog・レビュー文書・コメント・TSDoc・テストコメントの主張が実装と一致している（ラウンド 9 の修正と本追加対応）。
- [x] changelog の移行注意（`null` → `0`）を裏付けるテストがある。
- [x] `fastRecoveryTransmit` の 2 件の回帰テストが実経路で再現し、loss 分岐・transmit 側の変更をそれぞれ元に戻すと対応するテストが 1 件ずつ失敗する（変異確認済み）。
- [x] webrtc の追加テストが `finally` で `stop()` する。
- [x] レビュー文書 §6 に範囲外の既存事項を明記した。
- [x] 確認レビューで `reviewStatus=approved`（2026-12-03 確認）。

# 追加要件（2026-12-03, レビュー修正ラウンド 10）

## 背景

- develop の取り込みで、changelog のエントリが公開済みの `## v0.29.2` の Bug Fixes に紛れ込んでいた（develop `7dda17488` と同じ種類の問題）。`v0.29.2` / `v0.29.3` はタグ付け・npm 公開済み（npm の最新は `0.29.3`）。§5 の「次版 Bug Fixes に追記」は `## Unreleased` を指す。
- `tests/maxRetransmits.test.ts` に未使用の import（`MockSctpTransport`, `sentChunks`, `SCTP`）があった。
- Fast Retransmit を起こす Arrange（先頭メッセージ + 信頼メッセージ 3 件 + Gap SACK 3 回）が 3 テストで重複していた（AGENTS.md Do 6）。

## 要件

1. changelog のエントリを `## Unreleased` に置く。バグ修正は `### 🐛 Bug Fixes`、`createDataChannel({ maxRetransmits: null })` が `0` になり再送しなくなる移行注意は、v0.29.3 と同じ形式の `### 🔄 Behavior changes` に独立した項目として置く。公開済みの節（`v0.29.2` 以前）には残さない。
2. 本チケットで追加・変更したテストファイルに未使用の import / 変数を残さない（`biome lint --only=correctness/noUnusedImports` で確認。`sctp.ts` と `sctp.test.ts` の既存の未使用 import は develop と同じで範囲外）。
3. Fast Retransmit の共通 Arrange / Act を `packages/sctp/tests/utils.ts` の `sendHeadWithThreeFollowers` / `reportHeadMissing` にまとめる。
4. レビュー文書の changelog 節を、置き場所（Unreleased / Behavior changes）に合わせて更新する。

## 完了条件（ラウンド 10）

- [x] changelog のエントリが `## Unreleased` の Bug Fixes と Behavior changes にあり、`## v0.29.2` から削除されている。
- [x] 追加・変更したテストファイルに未使用の import がない。
- [x] Fast Retransmit の共通 Arrange / Act が共有ヘルパーにまとまっている。
- [x] 確認レビューで `reviewStatus=approved`（2026-12-03, iteration 1/5 で承認）。

# 追加要件（2026-12-03, レビュー修正ラウンド 11）

## 背景

レビューの残る不確実性として、次の 3 点が挙がった（ブロッカーではない）。

- SCTP の損失プロパティテスト（`packages/sctp/tests/pbt/loss/lossProperty.test.ts`）は `expiry` だけを生成し、`maxRetransmits` を生成していなかった。そのため、回数による破棄は例示テストでしか確認されていなかった。
- RFC 8832 §6: `dataChannelFlush()` は DATA_CHANNEL_ACK の受信前でも `ordered: channel.ordered` で送る。本チケットの変更前からの挙動で、本チケットでは webrtc の `src` を変更していない。
- `maxRetransmits.test.ts` の損失ペアの 2 テストで、Arrange（損失ペアの作成と受信内容の記録）が重複していた。

## 要件

1. 損失プロパティテストで、寿命なしのメッセージの一部に `maxRetransmits`（0〜2）を付ける。`maxRetransmits: n` のメッセージの各 TSN が初回送信 + n 回を超えて送信されないことを不変条件に加え、再送回数による破棄が起きたことをカバレッジ確認に加える。メッセージ生成の乱数の引き順は変えない（再送上限は別のシード列から引き、各シードのメッセージのサイズ・ストリーム・順序・寿命を保つ。再送上限付きメッセージの破棄で送るパケットが変わると、それ以降の損失の割り当ては変わりうる）。
2. RFC 8832 §6 の件は本チケットの範囲外とし、レビュー文書 §6 の「範囲外の既存事項」に記載する（別チケットで対応する）。
3. 損失ペアの共通 Arrange を `packages/sctp/tests/utils.ts` の `createDataLossPair` にまとめる。

## 完了条件（ラウンド 11）

- [x] 損失プロパティテストが `maxRetransmits` を生成し、上限超えの再送を不変条件で検査する。`maybeAbandon()` を元の `!!` 判定に戻すと、100 シード中 31 シードで失敗する（変異確認済み）。
- [x] `npm run pbt:deep -- --suite loss --seeds 5000` が成功する。
- [x] RFC 8832 §6 の件がレビュー文書 §6 に範囲外として記載されている。
- [x] 損失ペアの共通 Arrange が `createDataLossPair` にまとまっている。
- [x] 確認レビューで `reviewStatus=approved`（2026-12-03, iteration 2/5 で承認）。

# 追加要件（2026-12-03, レビュー修正ラウンド 12）

## 背景

changelog の Behavior changes に「`null` を `undefined`（無制限）と同じに扱うのは `werift-sctp` の `SCTP.send()` だけ」と書いていたが、事実と異なる。`werift` が公開する `RTCDataChannelParameters` / `RTCDataChannel` を直接使う経路でも `null` は信頼チャネルのまま残る。`RTCDataChannelParameters` は `Object.assign` で `null` を保持し、`RTCDataChannel.maxRetransmits` は `?? null` を返す。`transport/sctp.ts` は `!== null` で DCEP の信頼性種別を決め、`?? undefined` で SCTP に渡す。

## 要件

1. changelog の該当文を「`null` を `0` に変換するのは `createDataChannel()` だけで、`SCTP.send()` と `new RTCDataChannelParameters({ maxRetransmits: null })` から直接作ったチャネルでは `null` は無制限（信頼チャネル）のまま」に直す。レビュー文書の同じ記述（§4 changelog、§6 影響範囲）とテストのコメントも揃える。
2. この記述を裏付ける webrtc テストを追加する（`packages/webrtc/tests/transport/sctp.test.ts`）。直接作ったチャネルの `maxRetransmits` が `null`、SCTP へは `maxRetransmits: undefined` で渡り、受信側のチャネルも `null`（DCEP で信頼チャネルとして通知）であることを確認する。
3. `maxRetransmits.test.ts` の Arrange 内の前提確認に日本語コメントを付け、コメント「Z だけが破棄されている」のとおり、破棄済みが Z だけであることも検査する。
4. `remotePartialReliability` の初期値が `true` で、相手が PR-SCTP を通知しなくても破棄と FORWARD-TSN が行われる件は、本チケットの範囲外（develop と同じ既存の挙動。別チケット）として、レビュー文書 §6 に記載する。→ 確認レビューで根拠のある問題とされたため、ラウンド 13 で本チケットで修正した（下記）。

## 完了条件（ラウンド 12）

- [x] changelog・レビュー文書・テストコメントの `null` の扱いの記述が、`createDataChannel()` / `RTCDataChannelParameters` の直接利用 / `SCTP.send()` の 3 経路について実装と一致している。
- [x] 直接作ったチャネルで `null` が信頼チャネルのまま残ることを確かめる webrtc テストがある。
- [x] Arrange 内の前提確認にコメントがあり、破棄済みが Z だけであることを検査している。
- [x] `remotePartialReliability` の件がレビュー文書 §6 に範囲外として記載されている（ラウンド 13 で修正に切り替え、範囲外の記載は削除）。
- [x] 確認レビュー（iteration 4/5）は未承認。残った指摘はラウンド 13 で対応。

# 追加要件（2026-12-03, レビュー修正ラウンド 13）

## 背景

確認レビュー（iteration 4/5）で、次が根拠のある問題とされた。`SCTP.remotePartialReliability` は初期値が `true` で、`sctp.ts` の中で読まれていない。そのため、PR-SCTP（Forward-TSN-Supported）を通知しない相手にも破棄と FORWARD-TSN が行われる。RFC 3758 §3.3 は、通知のない相手に FORWARD-TSN を送ることを禁じている。本変更で `maxRetransmits: 0` が実際に破棄されるようになったため、この経路に入りやすくなった。FORWARD-TSN（チャンク種別 `0xC0`）を知らない受信側はそれを読み飛ばして報告し（RFC 9260 §3.2）、破棄された TSN を待ち続けるので、その association の配送が止まる。

## 要件

1. `remotePartialReliability` の初期値を `false` にし、相手の INIT / INIT-ACK に Forward-TSN-Supported パラメータ（`0xC000`）があるか、Supported Extensions に FORWARD-TSN（`0xC0`）が載っているときだけ `true` にする。pion/sctp は後者だけで通知する。
2. `false` の間は、`expiry` / `maxRetransmits` によるメッセージの破棄を行わず（`maybeAbandon()` と `isExpired()` を false にする）、信頼送信する。FORWARD-TSN も送らない。送信待ちの寿命タイマーは何もせずに戻り、過去の期限で空回りしない。
3. `SCTP.send()` の `expiry` / `maxRetransmits` の TSDoc に、相手が PR-SCTP を通知しないときは無視されることを書く。changelog の Behavior changes に項目を加え、Bug Fixes の `maxRetransmits: 0` の説明にこの前提を書く。レビュー文書の該当箇所（§1、§4、§6、§7）も揃え、§6 の範囲外の記載から削除する。
4. テスト: INIT_ACK のパラメータごとの判定、werift 同士で両端が `true` になること、通知しない相手で `maxRetransmits: 0` / 寿命切れのメッセージが破棄されず再送され FORWARD-TSN が出ないこと、送信待ちの寿命タイマーが空回りしないこと。各変更を元に戻すと対応するテストが失敗することを確認する。
5. ブラウザ（Chrome / Firefox）が PR-SCTP を通知し、`RTCDataChannel` の挙動が変わらないことを相互接続で確認する。

## 完了条件（ラウンド 13）

- [x] `remotePartialReliability` が相手の通知で決まり、通知がなければ破棄も FORWARD-TSN も行わない。
- [x] 5 つの変更（初期値、Supported Extensions の判定、`maybeAbandon()`・`isExpired()`・寿命タイマーのガード）をそれぞれ元に戻すと、対応するテストが失敗する（変異確認済み）。
- [x] headless の Chrome / Firefox との DataChannel 接続で `remotePartialReliability` が `true` になり、`{ ordered: false, maxRetransmits: 0 }` のメッセージが届く（Playwright で確認。pion との接続は未実施）。
- [x] TSDoc・changelog・レビュー文書がこの挙動と一致している。
- [x] 確認レビュー（iteration 5/5、リトライ上限）は未承認。残った指摘はラウンド 14 で対応（再レビューは未実施）。

# 追加要件（2026-12-03, レビュー修正ラウンド 14 / リトライ上限到達後）

## 背景

確認レビュー（iteration 5/5）で、次が根拠のある問題とされた。restart（別の initiate tag の INIT）を受けても `remotePartialReliability` が `false` に戻らない。`getExtensions()` は通知があるときだけ `true` にし、通知がなければ前の値を残す。そのため、最初の association で PR-SCTP を通知した相手が、restart 後に通知しなくなっても、破棄と FORWARD-TSN が続く。

## 要件

1. `getExtensions()` は INIT / INIT-ACK を受けるたびに、`remotePartialReliability` を `false`、`remoteExtensions` を空に戻してから判定し直す。
2. テスト: PR-SCTP を通知した INIT_ACK の後、別の initiate tag で通知のない INIT を受けると `false` に戻る。この変更を元に戻すとテストが失敗する。
3. changelog とレビュー文書に反映する。

## 完了条件（ラウンド 14）

- [x] restart 後に PR-SCTP の通知がなければ `remotePartialReliability` が `false` に戻る（変異確認済み）。
- [x] changelog・レビュー文書に反映した。
- [ ] 確認レビューで `reviewStatus=approved`（リトライ上限 5/5 に達したため、本ラウンドの再レビューは未実施）。

# 追加要件（2026-12-03, レビュー修正ラウンド 15）

## 背景

iteration 4 の指摘（`remotePartialReliability` の初期値が `true` で、PR-SCTP を通知しない相手にも破棄と FORWARD-TSN が行われる）が再提示された。初期値を `false` にして相手の通知で決める修正はラウンド 13・14 で入っている（`sctp.ts` の `remotePartialReliability = false`、`getExtensions()`、`maybeAbandon()` / `isExpired()` / 寿命タイマーのガード）。指摘のうち「送信処理（`transmitOnce()`）がこの値を確認せず pending FORWARD-TSN を送る」点は残っていた。PR-SCTP が有効な間に作った FORWARD-TSN は、相手が restart で通知しなくなった後も T3-rtx で再送されうる。

## 要件

1. `transmitOnce()` は `remotePartialReliability` が `false` のとき、作成済みの FORWARD-TSN を送らない。
2. テスト: PR-SCTP が有効な間に FORWARD-TSN を作り、`remotePartialReliability` を `false` にした後の T3-rtx で FORWARD-TSN が送られない。ガードを外すとテストが失敗する。
3. changelog・レビュー文書に反映する。

## 完了条件（ラウンド 15）

- [x] 作成済みの FORWARD-TSN も、PR-SCTP を通知していない相手には送らない（変異確認済み）。
- [x] changelog・レビュー文書に反映した。
- [x] 確認レビュー（iteration 6、上限 5 を超過）は未承認。残った指摘はラウンド 16 で対応。

# 追加要件（2026-12-03, レビュー修正ラウンド 16 / リトライ上限超過後）

## 背景

確認レビュー（iteration 6）で、次が根拠のある問題とされた。`remotePartialReliability` が `false` の間、送信待ちの寿命タイマー（`outboundExpiryExpired`）は張り直さずに戻る。`getExtensions()` が PR-SCTP を有効にしても張り直す処理がない。そのため、ハンドシェイク前に `expiry` 付きで送り、cwnd / rwnd で送信待ちのまま寿命が切れたメッセージは、ハンドシェイク後も破棄されず、`send()` も解決しない。develop では初期値が `true` だったので起きなかった。`RTCDataChannel` は ESTABLISHED まで送らないので影響せず、`werift-sctp` を単体で使う場合に限られる。

## 要件

1. `getExtensions()` は PR-SCTP を有効にしたとき、送信待ちの寿命付きメッセージのうち最も早い期限で寿命タイマーを張り直す。
2. テスト: COOKIE_WAIT で受信ウィンドウ 0 のため送信待ちに残った寿命付きメッセージが、PR-SCTP 未通知の間は破棄されず、通知する INIT_ACK を受けた時点で破棄されて `send()` が `abandoned` で解決する。張り直しを外すとテストが失敗する。
3. changelog・レビュー文書に反映する。

## 完了条件（ラウンド 16）

- [x] 通知前に寿命が切れた送信待ちメッセージが、通知を受けた時点で破棄される（変異確認済み）。
- [x] changelog・レビュー文書に反映した。
- [ ] 確認レビューで `reviewStatus=approved`（リトライ上限を超えているため、本ラウンドの再レビューは未実施）。

# 追加要件（2026-12-04, レビュー修正ラウンド 17）

## 背景

確認レビューで、損失プロパティテスト（`packages/sctp/tests/pbt/loss/lossProperty.test.ts`）のカバレッジ検査の問題が指摘された（P2）。寿命の有無を問わず未配送のメッセージを `abandonedMessages` に数え、それを寿命による破棄のカバレッジとして検査していた。ラウンド 11 で追加した `maxRetransmits` 付きメッセージの破棄も同じカウンターに入るので、寿命による破棄が一度も起きなくても寿命のカバレッジ検査が通ってしまい、寿命の経路を検証している保証がなくなっていた。

## 要件

1. 寿命付きで未配送のメッセージだけを寿命用のカウンター（`lifetimeAbandonedMessages`）に数え、再送回数用のカウンター（`countAbandonedMessages`）とは独立に検査する。
2. 寿命と再送上限が 1 つのメッセージに同時に付かない（排他的に生成される）ことを各シードで確認する。
3. 寿命による破棄を無効にすると寿命のカバレッジ検査が、再送回数による破棄を無効にすると再送回数のカバレッジ検査が、それぞれ失敗することを確認する。
4. レビュー文書に反映する。

## 完了条件（ラウンド 17）

- [x] 寿命と再送回数の破棄を別々のカウンターで数え、それぞれ検査している。
- [x] 寿命と再送上限が排他的に生成されることを各シードで確認している。
- [x] `isExpired()` を常に false にすると寿命のカバレッジ検査（だけ）が、`maybeAbandon()` の再送回数の条件を常に false にすると再送回数のカバレッジ検査が失敗する（変異確認済み）。
- [x] レビュー文書に反映した。
- [x] 確認レビューで `reviewStatus=approved`（2026-12-04, iteration 1/5 で承認）。

---

# 受け入れテスト（2026-12-06）

## 目的（Before → After）

- `maxRetransmits: 0`（unordered / ordered）: Before は、損失したメッセージが T3-rtx で再送され、古いメッセージが後から届く（ordered では後続がその再送を待って詰まる）。After は、損失したメッセージは再送されず FORWARD-TSN で飛ばされ、後続のメッセージだけが届き続ける。
- `maxRetransmits` 未指定: 損失したメッセージは従来どおり再送され、すべて順番どおり届く（挙動は変わらない）。

## テスト

`packages/webrtc/tests/datachannel/maxRetransmits.acceptance.test.ts`（3 件、実際の `RTCPeerConnection` 2 つ）。チャネルが開いた後の最初の SCTP DATA パケットだけを、既存の共通ユーティリティ `injectDataLoss`（`dataChannelFlowUtils.ts`）で落とす。`injectDataLoss` には、送信した FORWARD-TSN の数（`forwardTsns`）を数える機能を追加した。

- 10 回連続で実行し、すべて成功（1 回あたり約 4.5 秒）。
- `tests/datachannel` 全体（11 ファイル 108 件）と webrtc の `npm run type` も成功。

## 検出力（実装を 1 か所ずつ壊した結果。各回の後に `src` を元に戻し、`git status` で差分がないことを確認）

| 壊した箇所 | unordered, 0 | ordered, 0 | 未指定 |
| --- | --- | --- | --- |
| `maybeAbandon()` の判定を旧来の `!!chunk.maxRetransmits` に戻す | 失敗 | 失敗 | 成功 |
| 未指定も 0 と扱う（`(chunk.maxRetransmits ?? 0) < chunk.sentCount`） | 成功 | 成功 | 失敗 |
| webrtc 層で `0` を落とす（`channel.maxRetransmits \|\| undefined`） | 失敗 | 失敗 | 成功 |
| PR-SCTP の通知を検出しない（`remotePartialReliability` が常に false） | 失敗 | 失敗 | 成功 |
| FORWARD-TSN を送らない | 失敗 | 失敗 | 成功 |

修正前のリビジョンを一時 worktree で実行する確認は行っていない。1 行目（旧来の判定に戻す変異）が、修正前の挙動に相当する。

## 範囲外（既存の個別テストで確認）

- PR-SCTP を通知しない相手との通信（werift 同士では常に通知されるため、公開 API の経路では作れない）: `packages/sctp/tests/maxRetransmits.test.ts`。
- `maxRetransmits: 1` / `2`、Fast Retransmit の経路、断片化したメッセージ、輻輳制御の副作用: `packages/sctp/tests/maxRetransmits.test.ts` と損失プロパティテスト。
- `createDataChannel({ maxRetransmits: null })` が `0` になる移行注意: `packages/webrtc/tests/integrate/peerConnection.test.ts`。

