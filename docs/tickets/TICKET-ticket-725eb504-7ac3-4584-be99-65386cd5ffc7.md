# [ICE] candidate pair の nomination 完了後に残る Ta の待機を解消し DTLS 開始を早める

- 調査基準: `047bf9f2e`（起票時に計測した `b37da4f70` を含む）。行番号はこの時点のもの。
- 事実と推測を分けるため、推測・未確認の内容には「未確認」と書く。試作と計測は一時 worktree で行い、リポジトリのコードは変更していない（一時 worktree は削除済み）。

## 1. 目的と背景

### 目的

ICE の pair が選択された時点で `Connection.connect()` を完了させ、後続の DTLS を最大 1 Ta（20 ms）早く始める。Ta によるチェックの送信間隔は変えない。

### 背景

[Perch / Roost の修正 fd9b0978](https://github.com/Just-Rice/perch/commit/fd9b0978c91f618cbea15c00a2abf09b9cf2be4e)（werift 0.25.0）は、`Connection.checkComplete()` で nominated を検知し、`connect()` の完了を待たずに暗号化処理を始める workaround を入れている。

### 原因（コードで確認）

1. `connect()` の scheduling loop は、チェックを 1 つ始めるたびに中断できない `await timers.setTimeout(20)` で待つ（`packages/ice/src/ice.ts:2142-2167`、待機は 2157 行）。
2. 選択は `checkComplete()`（同 3035 行）で成立する。`ICE_COMPLETED` を `checkListState` に入れて `checkListDone = true` にするが（3161-3165 行）、キューが読まれるのは loop を抜けた後（2169 行以降）なので、タイマーの満了まで何も起きない。
3. SPED 無効時の DTLS は、`iceTransport.start()`（中で `connection.connect()` を待つ）の後に始まる（`packages/webrtc/src/negotiation/transportActivation.ts`）。この待機はそのままクリティカルパスに入る。
4. 同じ待機は `restart()` / `restartRemote()` / `close()` でも中断されない。loop の先頭で `ended.aborted` を見るのは満了後になる。

ICE-lite 側の `connect()` はこの loop を通らないので影響を受けない（計測でも残余は 0.01 ms）。

### 計測（loopback、Node.js 24.18.0、中央値）

「試作」は 3 章の方針の最小パッチ。計測時のマシンは他の負荷が高く（16 コアで load average 21〜46）、絶対値は目安。

| 項目 | 現状 | 試作 |
| --- | ---: | ---: |
| nominated → `connect()` 完了、semi-aggressive（controlling / controlled） | 18.2 / 18.9 ms | 0.11 / 0.13 ms |
| 同、`nomination: "regular"` | 17.6 / 18.5 ms | 0.07 / 0.11 ms |
| 同、renomination | 18.4 / 18.8 ms | 0.07 / 0.09 ms |
| 同、相手が ICE-lite（controlling） | 18.8 ms | 0.09 ms |
| scheduling 中の `restart()` / `restartRemote()` / `close()` → `connect()` reject | 14.7 / 14.4 / 12.4 ms | 0.5 / 0.3 / 0.4 ms |
| answerer の `createAnswer()` 開始 → offerer の DataChannel open（`RTCPeerConnection` 同士、80 回 × 2） | 51.2、48.9 ms | 26.9、27.1 ms |

- 別に行った 20 回の DataChannel 計測では、試作側に最大 210.8 ms の外れ値が 1 回出た。続く 160 回では再現せず（最大 137.2 ms）、原因は未確認。完了条件に再確認を入れる。
- SPED 有効時の所要時間とブラウザ相手の短縮量は未計測。

### 関連 issue（重複ではない）

- #928（DTLS client の固定 100 ms 待機）: GitHub 上は open だが、修正コミット `e2415859d` は基準リビジョンと v0.29.5 に入っている。固定待機はなくなり、server の準備前に届いた ClientHello は `packages/webrtc/src/transport/dtls-early-handshake.ts` が保持する。ICE の完了が早まって両側の開始順がずれても、この処理が受け止める。
- #947 / #990 はチェックの再送間隔と期限、#735 / #852 は nomination 方針で、いずれも別件。

## 2. 変更内容

1. scheduling loop の Ta 待機を、次のときだけ途中で起きるようにする。
   - その世代の check list が決着した（`checkListDone` が true になった）。選択の成立（`checkComplete()`）と、nomination の断念（`nominationAbandoned()`、3827 行）の両方を含む。
   - その世代が終わった（`restart()` / `restartRemote()` / `close()`。既存の `remoteChecks` signal）。
2. 決着で起きたら、新しいチェックを始めずに loop を抜け、既存の完了処理を順に通す（結果の読み取り、残チェックの整理、`queryConsent()`、`setState("connected")`）。
3. 世代の終了で起きたら、既存の `connectError()` で決着させる（restart は `IceRestartedError`、close は `ICE negotiation failed`）。
4. 回帰テスト、`changelog.md`、古くなるコメントを更新する。

公開 API とオプションは増やさない。

### 対象外

- Ta の値、チェックの再送間隔（`connectivityCheckTiming`）、nomination の方針。
- `SelectionReplacement.checkOutrankingPairs()`（`nomination/selectionReplacement.ts:440`）と `FailoverMonitor` のペーシング。どちらも選択後のチェックの間隔で、`connect()` の完了を待たせていない。
- check list が尽きただけの状態（`concludeCheckListIfExhausted()` の `ICE_FAILED`）での起床。peer-reflexive pair で回復でき、`incomingCheckTimeout` の猶予で判定する既存の設計なので、最大 20 ms の差を縮める意味がない。

## 3. 実装アプローチ

### 推奨: `checkListDone` と対になる世代ごとの signal

`packages/ice/src/ice.ts` だけで完結する。

1. `private checkListEnd = new AbortController()` を `checkListDone` の隣に置く。
2. `checkListDone = true` にする 2 か所（3164 行、3832 行）で abort し、false に戻す 2 か所（`restart()` 796 行、`restartRemote()` 961 行）で作り直す。書き漏れを防ぐため、決着とリセットをそれぞれ 1 つの private メソッドにまとめるのが望ましい。
3. `connect()` の冒頭で、`ended` / `queue` と同じ場所（2014-2015 行）で現在の世代の signal を捕まえる。

   ```ts
   const pacing = AbortSignal.any([ended, this.checkListEnd.signal]);
   ```

4. loop を次のようにする。

   ```ts
   if (ended.aborted) throw this.connectError();
   if (this.state === "closed") break scheduling;
   if (this.checkListDone) break scheduling;
   if (!this.schedulingChecks()) break;
   await this.pace(pacing); // 20 ms。pacing の abort なら早く戻り、それ以外の例外は投げる
   ```

   既存の `nominated && iceControlling && replacesSelection()` の break は `checkListDone` に含まれるため置き換えられる。元のコメントの趣旨（上位 pair のチェックは `checkOutrankingPairs` が続ける）は残す。
5. 待機時間のリテラル 20 は、既存の `CONNECTIVITY_CHECK_TA_MS`（`connectivityCheck.ts:10`）に置き換えてよい。

### この形にする理由

- **起床の取りこぼしがない**: signal は状態として残るので、`schedulingChecks()` の中で同期的に決着しても次の待機がすぐ戻る。待機中だけ登録する waker では、登録前の決着を逃す。
- **旧世代が新世代を起こさない**: signal は世代ごとに別のオブジェクトで、旧世代の `connect()` は自分の signal だけを見る。
- **バーストが起きない**: abort 済みの signal では待機が 0 になるため、起きた後に `schedulingChecks()` へ進むと残った Waiting pair を間隔なしで送ってしまう。先頭の `checkListDone` 判定がこれを防ぐので、4 の判定と signal は必ず組で入れる。

### 採用しない案

- 外側の `Promise.race` で `connect()` を先に完了扱いにする案。元の loop が残り、完了処理が二重または後追いになる。
- `checkComplete()` から直接 `setState("connected")` する案。残チェックの整理と consent の開始が抜ける。
- Ta を短くする案。nomination 前の送信量が増える。

### 試作での確認結果

- `packages/ice` の全テスト: 4238 件成功、17 件 skip（変更前と同数。既定シードの property test と `tests/sped` を含む）。
- `packages/webrtc` の `transport` / `negotiation` / `issue` / `handover` / `integrate` / `interop` / `security` / `datachannel` / `media` / `setup` / `iceGatheringCompletion` と構造テスト 3 件: 失敗なし（一部は環境変数がないため skip）。
- 応答しない候補 8 個と応答する候補 1 個のチェック開始間隔: 現状は最小 19.81 ms、試作は最小 19.94 ms。開始数はどちらも 9 回。
- 未実行: `npm run type`、`pbt:deep`、ブラウザ E2E、pion / coturn 相互接続、WPT。

## 4. 制約と注意点

### 意図して変わる挙動

どちらも、選択から 20 ms 以上後に起きた場合の現状の挙動が、選択直後から適用されるもの。

1. **controlled 側で進行中の上位 pair のチェックが早く打ち切られる。** 完了処理は残りの In-Progress のチェックを取り消して Waiting に戻す（`checkCancelled()`、3539 行）。現状は選択後に最大 20 ms の猶予があり、その間の応答は採用されていた。試作では、選択の 0〜5 ms 後に上位 pair の経路が開く条件で、controlled 側の上位 pair のチェックが 1 回から 2 回に増えた。両側が上位 pair へ移る結果は semi-aggressive / renomination とも全 32 回で維持された。
2. **選択直後に Waiting になった pair を loop が送らなくなる。** controlled 側または regular nomination では、現状は残りの待機中に加わった pair を 1 回チェックし、その分 `connect()` も延びた（計測例: 33.8 ms。試作は 1.9 ms で、その pair は送らない）。RFC 8445 §8.1.2 は選択後に Waiting / Frozen の pair を外すと定めている。必要なチェックは相手からの triggered check、`FailoverMonitor`、`checkOutrankingPairs()` が担う。

### 守ること

- `ICE_COMPLETED` のキュー投入と `checkListDone` の順序や意味を変えない。`checkComplete()` の同期処理（prune、failover、SPED の fallback）が終わってから `connect()` が再開することも保つ。Promise 経由の再開なら満たされるので、同期 callback で完了処理を呼ばない。
- 待機の catch は、signal が abort したときだけ握る。
- `resetNominatedPair()` は `checkListDone` を戻さない（webrtc 層の renomination で使う）。signal も同じ扱いにし、作り直さない。
- `ice.ts` は Sans-I/O の対象外。marker 付きファイルへ timer や `AbortController` を持ち込まない。
- 状態は `Connection` のフィールドに置く（module scope の状態と monkey patch は構造テストが検出する）。
- `connected` になる時刻が最大 20 ms 早まるため、consent の開始や `iceconnectionstatechange` も早まる。選択から接続までの 20 ms を前提にしたテストが見つかったら、待機を足さずに条件待ちへ直す。

## 5. 完了条件

### 挙動

- [ ] 選択の成立後、Ta の残りを待たずに `connect()` が完了する（semi-aggressive / regular / renomination / 相手が ICE-lite、controlling / controlled）。
- [ ] 完了時に `state` が `connected`、consent が開始済みで、置き換え候補でない残チェックが取り消されている。
- [ ] scheduling 中の `restart()` / `restartRemote()` / `close()` と nomination の断念で、`connect()` が残りの Ta を待たずに現状と同じエラーで決着する。
- [ ] nomination 前のチェック開始間隔が 20 ms を下回らず、開始数も増えない。

### 追加するテスト

テストは Arrange / Act / Assert で書き、Act / Assert に日本語コメントを付ける。共通の準備は `packages/ice/tests/utils.ts` に置く。実時間のしきい値は不安定なので、原則として仮想時間で判定する（`createVirtualCheckPair` と fake timers。既存の利用テストは試作でも通った）。

| テスト | 確認すること | 使える既存 helper |
| --- | --- | --- |
| 残余待機の解消 | 仮想時間で nominated の時刻と `connect()` 完了の時刻が同じ。修正前のコードで失敗する | `createVirtualCheckPair`、`atFirstSelection` |
| ペーシング | 応答しない pair が複数あるとき、選択前の開始間隔が 20 ms 以上。選択後は loop から新しいチェックが出ない | `recordSentRequests` |
| 中断 | `restart` / `restartRemote` / `close` / 断念で、仮想時間を進めずに決着する | `createVirtualCheckPair`（`startConnectWaitingIn` は実ソケットと実時間なので、エラーの種類の確認に使う） |
| 世代の分離 | 旧世代の遅い成功や決着が、新世代の `connect()` を起こさず、成功もさせない。新世代は自分の選択で接続する | `restartGeneration`、`exchangeGeneration`、`ScriptedCheckProtocol`（`honorSignal: false`） |
| 上位 pair への移行 | 選択直後（0 ms、5 ms）に上位 pair の経路が開いても、両側が上位 pair へ揃う | `createDelayedPreferredPathPair` |
| trickle | end-of-candidates の前に選択が成立しても、すぐに完了する | `forwardLocalCandidates` |
| DTLS の開始（`packages/webrtc`） | SPED 無効で、ICE の選択後に固定待機なしで DTLS が始まり、DataChannel が開く | `tests/issue/926.helpers.ts` |

中断のテストは `generation-end.test.ts` に加える。既存テストの上限は 1 秒なので、今回の待機は検出できない。

### 文書とコメント

- [ ] `changelog.md` の Unreleased に追加する（`werift-ice` / `werift`）。「pair の選択後、最大 20 ms 早く接続が完了する」までにとどめ、DTLS やブラウザの短縮量は実測した範囲だけを書く。
- [ ] `packages/webrtc/tests/negotiation/harness/negotiationTransactionUtils.ts:1983` の「nominated は `connect()` より scheduling 1 回分早い」というコメントを直す。
- [ ] `src` のコメントからテストへリンクする場合は、実在するタイトルを書く（`sourceTestLinks.test.ts` が検査する）。

### 検証コマンド

1. `packages/ice`: `npm run type`、`npm test`、`npm run pbt:deep`。`pbt:deep` は `checkListGrace` / `selection` / `controlledSelection` / `regularNomination` / `nominationTimeout` / `triggeredCheck` / failover 系を必ず含める。失敗したシードは develop の worktree と比べて切り分ける。
2. リポジトリルート: `npm run type`、`npm run test:small`。
3. 相互接続: `npm run install:browsers` の後に `npm run e2e`（Chromium）。Firefox は CI の `firefox-e2e`、手元で確認するなら `cd e2e && npm run firefox:record`。
4. SPED の回帰: `packages/ice/tests/sped` と `packages/webrtc/tests/transport/sped.test.ts`（1 と 2 に含まれる）。可能なら pion との opt-in テストも実行する。
5. 変更前後で DataChannel open までの時間を 100 回以上測り、中央値の短縮と、200 ms 級の外れ値が増えていないことを確かめて PR に記録する。外れ値が再現したら、STUN の再送（200 ms 間隔）と DTLS の再送のどちらかを切り分ける。
