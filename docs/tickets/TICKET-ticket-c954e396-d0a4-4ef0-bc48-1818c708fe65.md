# [RTP] 帯域逼迫時にNACK再送が新規メディアを圧迫しないよう、送信側に再送予算を設ける

行番号は `eaff03e76` 時点。「推奨」は本詳細化での設計提案、「事実」はコード・外部ソース・実測で確認したもの。

## 1. 目的と背景

### 目的

NACK 再送の合計に、送信側で任意の帯域上限を設ける。帯域が足りないときは新規メディアを先に送り、間に合わない再送を捨てる。**設定しなければ現在の挙動を一切変えない。**

### 発端 (Perch)

[Perch の変更 12e3ea7](https://github.com/Just-Rice/perch/commit/12e3ea74acce488b3089046db0a94d4c8a98990c) は、狭帯域で再送が新規映像を圧迫したため、同梱の werift 0.25.0 の映像 NACK 処理を差し替えている。差分で確認した内容:

- 同一パケットは `max(20 ms, RTT)` に 1 回。送信から 1000 ms を超えたら再送しない。
- 直近 128 パケットは目標ビットレートの 30%、それより古いものは 5% の別枠 (1 秒窓)。
- 古いパケットは、混雑中と混雑後 3 秒間は再送しない。直近分は混雑中も枠内で再送する。
- 再送は `dtlsTransport.sendRtp` へ直接書き、RTX・TWCC・ペーシングを通らない。この方式は werift には持ち込まない。

同じ変更でエンコーダの下限も 300 → 120 kbps に下げているため、ベンチマークの改善幅は再送制御単独の効果とはみなさない。比率も既定値にしない。

### 現行 HEAD での確認

トランスポートをモックし、1200 B のメディアを 30 個送った後、別々の 20 パケットを 1 回で NACK し、直後に新規メディアを 1 個送った (`minRetransmitIntervalMs: 80`)。

| 条件 | 再送 | 新規メディアより先に出た再送 | 新規メディアの遅延 |
| --- | --- | --- | --- |
| lightweight (既定)、RTX あり | 20 個 / 23,800 B | 20 個 | 5 ms |
| GCC、pacing を 600 kbps に固定、RTX あり | 20 個 / 23,800 B | 20 個 | **240 ms** |
| lightweight、RTX なし | 20 個 / 23,760 B | 20 個 | 1 ms |
| GCC、pacing を 600 kbps に固定、RTX なし | 20 個 / 23,760 B | 20 個 | **240 ms** |

つまり問題は経路によって違う。

- **GCC**: 再送はペーシングされるが、FIFO なので後から来た新規メディアが再送の後ろで待つ。
- **lightweight / disabled**: キューもペーシングもなく、NACK された分が一気に出る。

実回線での映像劣化は未再現。

### 範囲外

- 履歴の保持量と固定間隔の抑制 (#877 / #900 で対応済み)
- 受信側の NACK 生成 (#655) とジッタバッファ (#654)
- 複数 sender にまたがるトランスポート単位の予算・ペーシング (README に非目標と明記済み)
- エンコーダのビットレート制御

## 2. 実装する機能

### 2.1 公開オプション (推奨)

`RTCRtpSenderOptions` と `PeerConfig` に `retransmissionBudget` を追加し、`retransmissionHistory` に RTT 連動の間隔を 1 項目追加する。名前は実装時に調整してよいが、意味は次のとおりとする。

```ts
type RetransmissionBudgetOptions = {
  /** 帯域推定 (availableBitrate) に対する再送の上限割合。例: 0.2 */
  bitrateRatio?: number;
  /** 再送の絶対上限 (bps)。帯域推定がないときの上限にもなる */
  maxBitrateBps?: number;
  /** 最初の送信からこの時間を過ぎた再送は、キュー待ち中でも送らない */
  maxPacketAgeMs?: number;
};

type RetransmissionHistoryOptions = {
  // 既存: durationMs, maxPackets, maxBytes, minRetransmitIntervalMs
  /** 同じパケットの再送間隔を RTT の倍数で指定する。例: 1 */
  minRetransmitIntervalRtt?: number;
};
```

- 既定はすべて未指定 = 無効。推奨比率を既定値にしない。
- 不正値 (NaN、0 以下、非数値) は、既存の `resolveRetransmissionHistoryOptions` と同じく未指定として扱う。
- `PeerConfig` では入力を複製し、`setConfiguration()` の変更は以後に作る sender にだけ効く (`retransmissionHistory` と同じ)。

### 2.2 上限の決まり方

| 帯域推定 | `bitrateRatio` のみ | `maxBitrateBps` のみ | 両方 |
| --- | --- | --- | --- |
| あり (> 0 の有限値) | 推定 × 割合 | 絶対値 | 小さい方 |
| なし (0) | **制限しない** | 絶対値 | 絶対値 |

推定がない状態は、TWCC 未交渉、推定器が disabled、開始直後、推定器やトランスポートの交換直後に起きる。根拠なく絞ると回復率を落とすため、割合だけの指定では現状どおり送る。常に上限が必要な利用者は `maxBitrateBps` も指定する。

### 2.3 同一パケットの抑制

| RTT | 有効な間隔 |
| --- | --- |
| 計測済み | `max(minRetransmitIntervalMs, minRetransmitIntervalRtt × RTT)` |
| 未計測 | `minRetransmitIntervalMs` だけ (未指定なら 0) |

- 間隔は従来どおり、**実際に書き込んだ時刻**から数える。書き込めなかった再送は起点にしない。
- どちらかを指定していれば、書き込み待ちの再送がある間は同じパケットを重ねて送らない (RTT 未計測でも同じ)。

### 2.4 混雑時の動作 (上限を指定した sender だけ)

1. NACK 受信時に予算を判定し、超えた分は RTX で包む前に捨てる。
2. GCC の送信キューでは、待っている新規メディアを再送より先に取り出す。メディア同士、再送同士の順序は変えない。
3. キュー上限を超えたら、padding → 再送 → メディアの順に捨てる。
4. `maxPacketAgeMs` は、NACK 受信時、キューからの取り出し時、ペーシング待ちの直後 (書き込み直前) に確認する。

専用の「混雑フラグ」は設けない。メディアがペーサーを埋めている間は再送が後回しになり、期限を過ぎて消えるので、「混雑中は古い再送を抑える」が 2 と 4 で成り立つ。`maxPacketAgeMs` は単独でも使え、その場合は送信順を変えない。

### 2.5 統計

`sender.getRetransmissionBudgetStats()` (werift 独自) を追加し、少なくとも次を返す。

- 予算で許可したパケット数・バイト数
- 予算超過で捨てたパケット数・バイト数
- 期限切れで捨てたパケット数
- 現在の上限 (bps。無制限なら `undefined`)

既存の `getRetransmissionHistoryStats()` の各値の意味は変えない。RTT による抑制は、既存の `suppressed` に含める。

## 3. 技術的な実装アプローチ

### 3.1 調査結果

パスの基準は `packages/webrtc/src/`。

| 項目 | 場所 | 事実 |
| --- | --- | --- |
| NACK 処理 | `media/rtpSender.ts:1476` `retransmit()` | `lost` を順に処理し、履歴参照 → `wrapRtx` → `dispatchOutgoing(kind: "rtx")`。全体の上限はない |
| 送信経路 | `media/rtpSender.ts:993` `dispatchOutgoing()` | GCC はキュー経由。lightweight / disabled は直接送信 |
| 送信キュー | `media/sender/outgoingQueue.ts:58,77,138` | 種別を問わない FIFO。上限 (映像 48 個 / 512 KiB / 500 ms) を超えると padding、次に最古を捨てる。再送が原因で待機中のメディアが捨てられうる |
| 世代チェック | `media/rtpSender.ts:1285-1300` | sender 停止、推定器の世代、`sourceEpoch`、`sendFormatEpoch` を書き込み前に確認 |
| 固定間隔 | `media/sender/retransmissionHistory.ts:190-235` | パケットごとに `lastRetransmitAt` と `retransmitPending` を持つ |
| `durationMs` | 同上 | NACK 受信時の履歴参照でだけ効く。キュー待ち中の期限にはならない |
| RTT | `media/sender/senderStats.ts:65,125` | RR の LSR/DLSR から得た平滑値 (秒、`private`)。SR は 0.5〜1.5 秒間隔なので、開始直後は値がない。トランスポート交換でも消えない |
| 帯域推定 | `media/sender/bandwidthEstimator.ts` | `availableBitrate` は共通インターフェース (bps)。GCC は有効な TWCC を受けるまで 0、disabled は常に 0 |
| 受信側 NACK | `media/receiver/nack.ts:13,43,263` | werift の受信側は 5 ms 間隔で約 10 回要求して諦める (約 50 ms)。1 回に最大 150 個 |
| 設定の配線 | `api/peerConfig.ts:509-519,954,977,1111`、`transceiverManager.ts:588` | `retransmissionHistory` と同じ形で追加できる |

**libwebrtc との比較** (リポジトリが参照している `0fda16159` のソースで確認):

- 再送全体を 500 ms 窓で、目標ビットレート以下に制限する (`RateLimiter`、`kRetransmitWindowSizeMs`)。窓内に実績がなければ、低レートでも 1 個は通す。
- 再送済みのパケットは、`平均 RTT + 5 ms` 以内なら再送しない。
- 優先順位は**映像の再送が新規映像より上**。本チケットの「新規メディア優先」はこれと逆なので、上限を指定したときだけ有効にし、README に違いを書く。

### 3.2 実装手順 (推奨)

1. **予算モジュール**: `media/sender/retransmissionBudget.ts` を新設する。時刻と推定値を引数で受け取るトークンバケットとし、Sans-I/O にする (1 行目に `// werift:sans-io`)。
   - 容量は「上限レートの 500 ms 分」と「今回の 1 パケット」の大きい方。満杯なら低レートでも 1 個は必ず通す。
   - レート変更時は、旧レートで補充してから切り替え、容量に丸める。
2. **予約と返却**: `retransmit()` で、履歴ヒット後・`wrapRtx` 前に予約する。1 つの NACK の全パケットは同期的に処理されるため、書き込み後の計上では上限を守れない。書き込めなければ既存の `finally` で 1 回だけ返却する。
3. **予算超過時**: `cancelRetransmission()` で保留状態を解き、次の NACK で再判定できるようにする。RTX の番号は消費しない。
4. **キュー**: `OutgoingQueue` に、メディア優先と破棄順の切り替えを渡す。配列は到着順のまま保ち、取り出し時に最初のメディアを選ぶ。こうすると `trim()` の「先頭 = 最古」が保たれる。
5. **期限**: `sendRtpInternal` の再送用オプションに期限を渡し、既存の世代チェックと並べて確認する。元の送信時刻は履歴の `sentAt` を使う。
6. **RTT**: `SenderStatistics` から平滑 RTT を読めるようにし、間隔 (ms) に直して履歴へ渡す。トランスポート交換後は、新しい計測が来るまで抑制に使わない (統計の累積値は残す)。
7. **配線**: `PeerConfig`、`TransceiverManager`、型の export、テスト用 fixture (`tests/fixture.ts`、`tests/media/twccTestUtils.ts`) に追加する。

計上するバイト数は、RTX で増える 2 バイトを含む RTP ヘッダ + ペイロードとする。SRTP タグと下位層のヘッダは含まない。この定義を README と型のコメントに書く。

## 4. 制約と注意点

- **推定値の選び方**: `sender.pacingBitrateBps` は使わない。probe 目標や 2.5 倍の係数を含むため、予算が過大になる。
- **lightweight の推定は回線容量ではない**: 実際の送受信レートの小さい方なので、送信量が少ない場面 (静止画の画面共有など) では小さくなる。割合だけの指定は絞りすぎになりうることを README に書く。
- **過剰抑制のリスク**: werift の受信側は約 50 ms で要求をやめる。予算超過や RTT 抑制で断った再送は、次の NACK が来ず回復しないことがある。ブラウザ受信側とは結果が変わりうるので、両方で測る。
- **メディア優先のリスク**: 新規メディアがペーサーを埋め続けると、再送がすべて期限切れになりうる。GCC のペースは推定の 1.1 倍なので、推定に従うアプリには余裕が残るが、超過送信するアプリでは回復率が落ちる。シミュレーションで確認する。
- **割り込みはしない**: すでにペーシング待ちに入った再送 1 個は追い越せない。新規メディアが待つ再送は最大 1 個とする。
- **予算は sender ごと**: BUNDLE で複数 sender がある場合、合計の上限にはならない。別 sender の音声も優先できない。README に明記する。
- **既存インターフェース**: `BandwidthEstimator` は利用者も実装できる。必須メンバーを追加しない。
- **維持する挙動**: 再送ごとの新しい TWCC seq、`SentInfo.isRetransmission`、ソース切替・コーデック再交渉・停止での破棄、履歴エントリの不変性。送信停止方向でも再送する現行の挙動。
- **RTX の欠番**: 番号は `wrapRtx` 時に決まる。期限切れで捨てた再送の番号は欠番になる (既存のキュー破棄と同じ)。
- **リポジトリ規約**: モジュールスコープに状態を置かない。`src` で他モジュールのオブジェクトを書き換えない。Sans-I/O の印を付けたファイルから通常のモジュールを import しない。

### 実装前に測って決めること

- メディアを常に優先するか、再送に最低限の送信枠を残すか。まず常時優先で実装し、5.3 の回復率が基準に届かなければ最低枠を足す。
- 予算内でどの欠落を優先するか。まず NACK の順 (werift では古い順) を維持する。Perch のような新旧 2 枠は、差が測定で示された場合だけ検討する。

## 5. 完了条件と確認方法

### 5.1 機能

- [ ] 未指定では、送信順、再送数、統計、キューの破棄順が変更前と同じ。
- [ ] 上限を指定すると、RTX あり・なし、GCC・lightweight のすべてで、任意の期間の再送量が「上限 × 期間 + バースト容量」以内に収まる。
- [ ] 帯域推定あり・なし・途中での変化・推定器の交換・トランスポート交換で、2.2 の表どおりに動く。
- [ ] RTT あり・なしと固定間隔の組み合わせで、2.3 の表どおりに動く。
- [ ] 1 章の GCC の条件に上限を設定すると、新規メディアより先に出る再送が最大 1 個になる。
- [ ] 期限切れの再送は、キュー待ちやペーシング待ちの後でも書き込まれない。
- [ ] 書き込み失敗、size 0、キュー破棄、ソース切替、再交渉、停止で予約が 1 回だけ返却される。返却で容量を超えない。
- [ ] 極端に低い推定値でも、時間が経てば 1 パケットは再送できる。

### 5.2 テスト

- 単体: `packages/webrtc/tests/media/` に予算モジュール、キューの優先順位、sender 統合のテストを追加する。
- 結合: `connectVideoRelay` (`tests/media/retransmissionHistoryTestUtils.ts`) を使い、実際の ICE / DTLS / SRTP 上で、予算内の欠落が RTX で回復することを確認する。
- プロパティ: `tests/pbt/retransmissionHistory` に RTT 間隔を加える。予算用スイートを新設して `tests/pbt/suites.ts` に登録し、NACK・書き込み成否・レート変更・交換・時間経過の乱数列で、上限と返却の不変条件を調べる。
- Arrange / Act / Assert に分け、Act / Assert に日本語コメントを付ける。

### 5.3 比較測定

`packages/webrtc/simulations/` に再送予算のシナリオを追加する。現在の `BottleneckLink` はキュー溢れの損失しか作れないため、シード付きのランダム損失とバースト損失を加える。`peerHarness.ts` には、再送オプション、推定器の選択、種別ごとの送信時刻と欠落の記録を加える。

| 軸 | 条件 |
| --- | --- |
| 回線 | 通常 (容量に余裕、1% ランダム損失)、通常 (短いバースト損失)、狭帯域 (約 300 kbps で送信が容量を超える) |
| 設定 | 未指定、固定間隔のみ、RTT 間隔のみ、予算 + RTT 間隔 + 期限 |
| 推定器 | GCC、lightweight |

| 指標 | 定義 |
| --- | --- |
| 再送バイト数 | 書き込んだ再送の合計と、全送信に占める割合 |
| 新規メディアの送出遅延 | `writeRtp` から DTLS 書き込みまでの p50 / p95 |
| 回復率 | 経路で失われたメディアのうち、再送で受信側に届いた割合 (期限内と全体) |
| 補助 | 新規メディアの破棄数、ボトルネックでの破棄数 |

合格基準の案 (最初に未指定の値を複数シードで測り、ばらつきを見て確定する):

- [ ] 通常回線: 予算ありの回復率が、未指定の試行間のばらつきを超えて下がらない。
- [ ] 狭帯域 + GCC: 新規メディアの p95 送出遅延が、未指定より短い。
- [ ] 狭帯域: 再送バイト数が設定した上限内に収まり、期限内の回復率の変化を結果に記録する。
- [ ] Chrome 受信側でも `e2e/simulations` で未指定と予算ありを比べる。実施できなければ、未確認として PR に書く。
- [ ] 測定条件、シード、全設定の結果を PR に載せる。比率の効果をエンコーダ設定の変更と混ぜない。

### 5.4 文書

- [ ] `packages/webrtc/README.md` の「NACK retransmission history」付近に、オプション、2.2 と 2.3 の表、計上するバイト数、sender 単位であること、libwebrtc との優先順位の違いを書く。
- [ ] `changelog.md` の Unreleased / Features に追記する。
- [ ] `npm run doc` で生成文書を更新する。
- [ ] 新しい Sans-I/O モジュールを `tools/sans-io/scriptc/webrtc.entry.mts` と `webrtc.exports.json` から呼ぶ。

### 5.5 実行する検証

```bash
npm run format
npm run type
npm run test:small
npm run doc:check
npm run sans-io:scriptc

cd packages/webrtc
npm test
npm run pbt:deep -- --suite twcc,bwe,sender,receiver,simulcastRtx,retransmissionHistory   # 新しい予算スイートも加える
npm run test:interop-develop
npm run test:sim

cd ../../e2e && npm run test:sim
```

ビルド後に `npm run test:types --workspace import-test` も実行し、公開型を確認する。

## 6. 未確認事項

- 実回線・実ブラウザで、現行版の再送が映像をどの程度劣化させるか。
- 適切な比率、期限、RTT 倍率。README の例も 5.3 の結果を見て決める。
- Chrome / Firefox / Safari が、予算で断られた後にどの程度再要求するか。
- RTT が輻輳で伸びたとき、RTT 連動の間隔に上限が必要か (libwebrtc の該当箇所に上限は見当たらない)。
