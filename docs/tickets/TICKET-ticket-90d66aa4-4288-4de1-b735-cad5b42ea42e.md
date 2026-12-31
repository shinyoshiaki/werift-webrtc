# [ICE] ローカル候補収集のみで iceConnectionState が completed になる状態遷移を修正する

## 1. 目的と背景

### 下流での実例
[Rein #579](https://github.com/AOSSIE-Org/Rein/issues/579): 相手が SDP answer を返さないセッションでも ICE が `completed` になる。そのため 30 秒の handshake watchdog が解除され、セッションが残留する。下流の依存は werift `^0.25.0`。下流側で `connectionState` を監視する回避策も提案されているが、ICE の状態自体が誤っている。

### 仕様との乖離
W3C の [`completed`](https://www.w3.org/TR/webrtc/#dom-rtcicetransportstate-completed) は「gathering を終え、end-of-candidates を受け、全ペアのチェックを終えて接続を見つけた」状態である。ローカル候補の収集が終わっただけなら、それは `iceGatheringState` の `complete` に当たる。相手の answer（remote credentials / candidates）がない段階で `completed`（さらにその手前の `connected`）を公開するのは仕様違反である。

### 目的
接続可能な候補ペア（selected / nominated pair）がない状態では、`RTCIceTransport.state`、`RTCPeerConnection.iceConnectionState`、`werift-ice` の `Connection.state` のどれも `connected` / `completed` にしない。ローカル候補収集の進捗は gathering 系の状態だけで表す。

## 2. 現状調査（HEAD `6d3378c7a`、2026-12-13 実行で確認）

### 再現結果（実行済み）
一時スクリプトで確認した（`node --import ./tools/node-ts/register.mjs`、`packages/webrtc/src` を直接 import）。

| シナリオ | 観測された遷移 |
| --- | --- |
| DataChannel 付きの offer を `setLocalDescription` しただけ（remote なし）、3 秒待機 | `iceConnectionStateChange: completed`。最終状態は `iceConnectionState=completed`、`connectionState=new`、`iceGatheringState=gathering`、transport の `connection.localCandidatesEnd=false` |
| 通常の offer/answer 接続（offerer / answerer とも） | `completed → checking → connected`（接続後に `completed` へは戻らない） |

分かったこと:
- 問題の `completed` は **gathering 完了でさえない**。`Connection.gatherCandidates()` が resolve した時点（host 候補などの初回分）で出ており、`localCandidatesEnd` は false、`iceGatheringState` はまだ `gathering` のままである（STUN/TURN など残りのソケットは `waitForLocalCandidatesEnd()` 側で継続中）。
- 通常の接続でも `new → completed → checking → connected` という逆行した遷移を公開している。
- 実装上、`Connection` が `completed` を設定する経路は `gatherCandidates()` の 1 箇所だけである。接続成功時は常に `connected`（`ice.ts` の connect 内 `setState("connected")` 2 箇所）になる。つまり現状の `completed` は、実質「チェック開始前に初回 gathering が終わった」ことを示す内部シグナルになっている。

### 発生経路
| 層 | 箇所 | 内容 |
| --- | --- | --- |
| ice | `packages/ice/src/ice.ts` `gatherCandidates()`（L1111-1143 付近） | `generation` が不変、`state === "new"`、`!checksBegun` のとき `setState("completed")` |
| webrtc | `packages/webrtc/src/transport/ice.ts` コンストラクタ（L255-259） | `connection.stateChanged` をそのまま `RTCIceTransport.setState` に転送 |
| webrtc | `packages/webrtc/src/secureTransportManager.ts` `updateIceConnectionState()`（L766-） | 全 transport が `completed`/`closed` なら PC の `iceConnectionState` を `completed` にして `iceConnectionStateChange` を発火 |

### `completed` / `checksBegun` / `checksStarted` に依存する内部ロジックの棚卸し
| 箇所 | 依存内容 | 修正後の扱い |
| --- | --- | --- |
| `ice.ts` L1133-1142 | 上記の gathering 後 `completed` | **削除**（本チケットの本体） |
| `ice.ts` `switching.active`（L433）、consent 再開（L3019-3024）、`updateLinkState()`（L4202-4209） | `connected`/`completed` を「選択済みペアあり」とみなす | `completed` は nominated 後にしか出なくなるのでそのまま。ただし `updateLinkState` は `this.nominated!` を使うため、`linkMonitorEnabled()`（`!!this.nominated`）が先に守っていることを確認する |
| `ice.ts` `checksBegun`（L193、L682、L745、L915、L1297、L1973、L2542、L3600） | role 固定、check list の結論、nomination の `checking` 判定 | 意味は変えない。gathering 後の state 判定に使うのをやめるだけ |
| `transport/ice.ts` `checksStarted` の JSDoc（L175-180） | 「gathering を終えた agent は check 前に completed を報告するので state では判別できない」 | コメントを更新する。フィールドは restart/世代管理（`start()`、`transportActivation`）で使うので残す |
| `transport/sped.ts` L753-754 | コメント「Connection.state "completed" only means gathering finished」 | コメントを更新する（ロジックは `nominated` / `connected` 判定なので影響なし） |
| `negotiation/transportActivation.ts` L255、L333、L504 | `["connected","completed"].includes(iceTransport.state)` で ICE 準備完了と判定 | 現状は gathering だけで `completed` の transport も `iceReady=true` と誤判定しうる（`checksStarted` 経路で通常は上書きされる）。修正後は正しい判定になる |
| `transport/ice.ts` `start()` | `setState("checking")` の後、マイクロタスクで `connection.connect()`（ここで `checksBegun=true`） | この隙間に `gatherCandidates()` が resolve すると `checking → completed` に巻き戻る競合がある。修正で解消するので回帰テストで押さえる |
| `secureTransportManager.ts` `updateIceConnectionState()` | 集約ルール | 変更不要（入力が正しくなれば正しくなる） |

### 従来の `completed` を前提にしている既存テスト・サンプル
| ファイル | 内容 | 修正方針 |
| --- | --- | --- |
| `packages/ice/tests/ice/candidate-error.test.ts` L121, L158, L287 | gather 後に `connection.state === "completed"` | `"new"` の確認、または `localCandidatesEnd` / gathering 完了の確認に置き換える |
| `packages/ice/tests/ice/turn-connect-timeout.test.ts` L32, L66 | 同上 | 同上 |
| `packages/ice/tests/ice/restart-gather-options.test.ts` L303 | 同上（候補 0 の relay-only） | 同上 |
| `packages/ice/tests/ice/gather-generation.test.ts` L145 | 「遅れて終わった gather は state を動かさない」（`not.toContain("completed")`） | そのまま通るはず。意図を「gather は state を一切動かさない」に広げてよい |
| `packages/webrtc/tests/fixture.ts` L425-426（`preparedIceTransportPair`） | gather 後に `transport.state === "completed"` | `"new"` に変更する |
| `packages/webrtc/tests/transport/ice.test.ts` L1145-1146 | 同上 | 同上 |
| `packages/webrtc/tests/integrate/peerConnection.test.ts` L79 | `setLocalDescription(offer)` 後に `iceConnectionState === "completed"` を **明示的に期待**（バグを固定化している） | `"new"` を期待するように変更する |
| `packages/webrtc/tests/integrate/peerConnection.test.ts` `assertIceCompleted`（L1628-、L114・L165 で使用） | 接続後に `completed` イベントを待つ。接続後は `completed` にならないので待ちが成立しない（このホストで HEAD でも `modern_sdp` が失敗する既知事象との関連を確認すること） | `connected`（または `connected`/`completed`）待ちに変え、関数名も実態に合わせる |
| `packages/webrtc/tests/transport/sped.test.ts` L1238-1239 | 「Connection.state stays "new" (or "completed" after gathering)」として `ice.state = "completed"` を手で設定 | 前提を `"new"` に直す |
| `packages/webrtc/tests/utils.ts` L598、`negotiationTransactionUtils.ts`、`negotiationTransactionRegression.test.ts`、`lateSctpNegotiation.test.ts`、`pbt/model/oracles.ts` | `connected`/`completed` のどちらかを許容 | 変更不要。ただし「gathering 時の completed」を許容していないか確認する |
| `examples/untested/datachannel/local.ts` L47 | `iceConnectionStateChange` の `"completed"` を待つ | `"connected"` も扱うよう更新する（AGENTS.md: examples の追随） |
| `examples/e2e/tests/helpers/waitPeer.ts` L53 | `connected`/`completed` を許容 | 変更不要 |

## 3. 実装内容

### 3.1 必須
1. **`Connection.gatherCandidates()` から `setState("completed")` を削除する**（`packages/ice/src/ice.ts`）。
   - gathering は `Connection.state` を一切動かさない。gathering の完了は従来どおり `localCandidatesEnd`、`waitForLocalCandidatesEnd()`、`onIceCandidate(undefined)`、`RTCIceGatherer.gatheringState` で表す。
   - 直前のコメント（「Gathering that finishes after connectivity checks began … must not overwrite their state」）は「gathering は接続状態を動かさない」という不変条件の説明に書き換える。
2. **公開状態の不変条件**: `Connection.state` / `RTCIceTransport.state` が `connected` または `completed` のとき、`connection.nominated` が存在する（ICE-lite では peer が nominate したペア）。restart 直後の旧世代ペアの扱いは既存挙動に従う。
3. **遷移の正規化**: 修正後に期待する遷移は次のとおり。
   - offer だけで answer なし: `new` のまま（gathering は `new → gathering → complete`）。
   - 通常の接続: `new → checking → connected`（`completed` を経由しない）。
   - ICE restart: 既存の `→ new → checking → connected`。restart 後の gathering で `completed` を挟まない。
   - close: `→ closed`（イベントの有無は既存挙動のまま）。
4. **コメントの更新**: `transport/ice.ts` の `checksStarted` JSDoc、`transport/sped.ts` L753 のコメント。
5. **既存テスト・サンプルの修正**: 上の表のとおり。
6. **changelog**: `changelog.md` の `## Unreleased` に `🔄 Behavior changes`（または `🐛 Bug Fixes`）として追記する。`werift-ice` の `Connection.state` が gathering 完了で `completed` にならなくなった点と、gathering 完了の検知手段（`localCandidatesEnd` / `waitForLocalCandidatesEnd()` / `RTCIceGatherer.gatheringState` / `iceGatheringState`）を明記する。

### 3.2 任意（別チケットに切り出し可）
- 仕様どおりの `completed` を実装する: `nominated` があり、`localCandidatesEnd && remoteCandidatesEnd` で、check list の全ペアが結論済み（Waiting / In-Progress なし）になったら `connected → completed`。consent / failover / link monitor は既に `completed` を `connected` と同等に扱っているので壊れにくいが、restart・trickle 追加候補・failover 時の `completed → connected` への戻し方まで設計が要る。本チケットの完了条件には含めない。

## 4. 技術的アプローチ（調査結果の要約）
- 原因は 1 行（`gatherCandidates()` 末尾の `setState("completed")`）で、webrtc 層はそれを素直に転送・集約しているだけである。根本修正は ice 層でこの遷移をなくすこと。webrtc 層で `completed` を握りつぶすような対症療法は取らない（`werift-ice` 単体利用者にも同じバグが残るため）。
- `checking` は ice 層の `IceState` になく、`RTCIceTransport.start()` が自分で設定している。ice 層の `new` は「チェック未開始または進行中」を意味するので、gathering の後も `new` のままで webrtc 層の集約（`allMatch("new","closed") → "new"`、`anyMatch("new","checking") → "checking"`）は正しく動く。
- `checksBegun` / `checksStarted` は世代管理と role 固定に必要なので残す。今回は「state の判定材料としての completed」をなくすだけにする。
- gathering の完了通知（`iceGatheringState`、`onIceCandidate(undefined)`、SDP の `a=end-of-candidates`）は `RTCIceGatherer.gatherGeneration()` の `localCandidatesEnd` 判定で動いており、`Connection.state` に依存していない（`connection.state === "closed"` の判定だけ）。そのため影響はない見込み。テストで確認する。

## 5. 追加する回帰テスト
AGENTS.md に従い Arrange / Act / Assert で書き、Act / Assert には日本語コメントを付ける。共有の Arrange は各テスト領域で 1 つのユーティリティファイルにまとめる（例: `packages/webrtc/tests/transport/iceConnectionStateUtils.ts`、ice 側は既存の `tests/utils.ts` かテスト領域用 utils）。

| # | 層 | シナリオ | 検証内容 |
| --- | --- | --- | --- |
| T1 | ice | `gatherCandidates()` と `waitForLocalCandidatesEnd()` を完了させる（remote なし） | `stateChanged` が一度も発火せず、`state === "new"`、`localCandidatesEnd === true` |
| T2 | ice | gathering 完了後に通常接続 | `stateChanged` の列が `["connected"]` だけで、`completed` を含まない |
| T3 | ice | 接続後の `restart()` → 再 gather → 再接続 | restart 後の gather で `completed` が出ない |
| T4 | webrtc | `RTCIceTransport`: `start()` 直後（connect 前のマイクロタスク）に gathering が resolve する競合 | `checking` から `completed` に戻らない |
| T5 | webrtc PC | DataChannel 付き offer を `setLocalDescription` し、answer を与えない。`iceGatheringState === "complete"` まで待つ | `iceConnectionState === "new"`、`iceConnectionStateChange` に `connected`/`completed` がない、`connectionState === "new"`、SDP に候補と end-of-candidates が出る（non-trickle の既存挙動を維持） |
| T6 | webrtc PC | 正常な offer/answer 接続 | `iceConnectionStateChange` が `checking → connected` の順で、`checking` より前に `completed`/`connected` がない |
| T7 | webrtc PC | 接続後に `restartIce()` してから再ネゴシエーション | 再 gather の途中で `completed` が出ない。最終的に `connected` |
| T8 | webrtc PC | answer 未着の状態で `close()` | `closed` に遷移し、それまでに `completed`/`connected` がない |
| T9 | webrtc PC | 複数 transport（`bundlePolicy: "disable"` または `max-compat` で audio + DataChannel など）で、answer なし→あり | 集約状態が全 transport で `new` のまま → 接続後に `connected` |
| T10 | webrtc PC | Trickle ICE（候補を `onIceCandidate` で個別に渡す）と early check / provisional（pranswer）経路 | 既存テストが通ることに加え、選択ペアなしで `connected`/`completed` を公開しない |

PBT（任意）: `packages/webrtc/tests/pbt/model/oracles.ts` に「`iceConnectionState ∈ {connected, completed}` ⇒ 各 live transport に `nominated` がある」というオラクルを足すと、restart や negotiation の任意の系列で不変条件を検査できる。足した場合は `tests/pbt/suites.ts` を確認し、`npm run pbt:deep --workspace packages/webrtc` を実行する。

## 6. 制約・注意点
- **ユーザーから見える挙動の変更**: `iceConnectionState === "completed"` を「準備完了」として待っている利用者コードは、これまで（偶然）接続前に解除されていたが、今後は `completed` が来なくなる。changelog で明示し、`connected`/`completed` の両方を扱うよう案内する。AGENTS.md の方針では影響は限定的なバグ修正なので patch リリース扱いでよい。
- **`werift-ice` 単体の利用者**: `connection.state === "completed"` を gathering 完了の検知に使っているコードが壊れる。代替手段を changelog に書く。
- **維持するもの**: gathering 完了通知（`iceGatheringState` / `onicecandidate(null)` / `a=end-of-candidates`）、non-trickle 時に SDP へ候補を出すこと、Trickle ICE、ICE restart（`RTCIceTransport.restart()` の `new` 通知順と `onGatheringReset`）、early check / provisional checks（pranswer）、SPED、BUNDLE / 複数 transport の集約、ICE-lite。
- **範囲外**: ICE restart 中に `connected → new` へ戻る既存挙動（ブラウザは restart 中も `connected` を保つ）は別件。このチケットでは変えず、気づいた点だけ記録する。
- **モジュールスコープ状態や monkey-patch の禁止**（AGENTS.md）: テストの競合注入（T4）は `vi.spyOn` か既存の production seam（ソケット factory など）で行い、`src` 側には型付きの注入点だけを足す。
- **ホスト依存の既知失敗**: このホスト（複数 NIC）では HEAD でも一部のテスト（`modern_sdp`、setConfiguration 系、tcp active-only）が失敗する。比較が要るときは `git worktree add --detach <tmp> <rev>` で develop と並べて差分を判定する（作業中の worktree を checkout / stash しない）。
- **Docs**: `checksStarted` は `@internal` なので生成 docs には出ない見込み。公開型の JSDoc を変えたら `npm run doc:check` を実行する。

## 7. 完了条件
- [ ] answer / remote candidate を一切与えない offer 側の PeerConnection で、gathering が `complete` になっても `iceConnectionState` は `new` のまま。`iceConnectionStateChange` に `connected`/`completed` が出ない（T5）。
- [ ] `werift-ice` の `Connection` で、gathering（初回・restart 後・チェック開始後の遅延完了のすべて）が `state` を変えず、`stateChanged` も発火しない（T1・T3、既存の gather-generation テスト）。
- [ ] 通常接続の遷移が `new → checking → connected` で、`checking` より前に `completed` を経由しない（T2・T6）。`connected`/`completed` を公開しているときは必ず nominated ペアがある。
- [ ] `RTCIceTransport.start()` と gathering 完了の競合で `checking → completed` に戻らない（T4）。
- [ ] restart、close、複数 transport、Trickle、early check / pranswer の回帰テストが通る（T7〜T10）。
- [ ] gathering 完了通知、SDP の候補と end-of-candidates の出力が従来どおり動く（既存の `iceGatheringCompletion`、`end-of-candidates`、`trickle` 系テストが通る）。
- [ ] 第 2 節の表にある既存テスト・サンプル・コメントを新しい前提に更新した（`completed` を gathering 完了の意味で使う箇所がない）。
- [ ] `changelog.md` の Unreleased に挙動変更と代替手段を記載した。
- [ ] 検証が通る（ホスト依存の既知失敗は develop worktree と比べて差分なしと示す）:
  - `cd packages/ice && npm test`
  - `cd packages/webrtc && npm test`
  - `npm run type`、`npm run test:small`
  - ブラウザ相互接続の状態遷移に関わるので `npm run e2e`（Firefox は CI の `firefox-e2e`。ローカルで確認したら `cd e2e && npm run firefox:record` の記録をコミット）
  - examples を変えたら `npm run examples:e2e`
  - PBT オラクルを足したら `npm run pbt:deep --workspace packages/webrtc`
  - 公開 JSDoc を変えたら `npm run doc:check`
- [ ] レビュー前に `npm run format` を実行した。

## 8. 受け入れテスト

[`packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts`](../../packages/webrtc/tests/transport/iceConnectionState.acceptance.test.ts)（4 件、合計 1 秒前後、127.0.0.1 の実ソケット、モックなし）。

- **Before → After**: 候補を収集しただけで `iceConnectionState` が `completed` になり、answer のない offer が接続済みに見えていた。修正後は `new` のままで、answer が届くと `checking → connected` と進み、データが届く。
- 接続後に `completed` にならないのは 3.2 のとおり範囲外なので、期待は `["checking", "connected"]` とした。
- 実行: `cd packages/webrtc && npx vitest run tests/transport/iceConnectionState.acceptance.test.ts --retry=0`。10 回連続で通過した。

### 検出力の記録

`/tmp` のコピーで 1 か所ずつ壊して実行した（作業中の `src` は変更していない）。壊す前と後の対照は 4 件とも通過した。

| 壊した箇所 | 単一 transport / 複数 transport | 初回の glare | 一部を拒否する answer |
| --- | --- | --- | --- |
| `ice.ts` `gatherCandidates()`: 収集後の `setState("completed")` を戻す | 失敗 / 失敗 | 通過 | 失敗 |
| `transportActivation.ts`: rollback で作り直す条件から `gatheringState !== "new"` を外す | 通過 / 通過 | 失敗（収集完了が再通知されない） | 通過 |
| `secureTransportManager.ts` `isIdle()`: 常に偽を返す | 通過 / 通過 | 通過 | 失敗（`checking` で止まる） |
| `transport/ice.ts` `start()`: `checking` を通知しない | 失敗 / 通過 | 通過 | 失敗 |
| `transport/ice.ts` `start()`: ペアを得る前に `connected` を通知する | 失敗 / 失敗 | 通過 | 通過 |
| 修正前のリビジョン `b9c4b6271` | 失敗 / 失敗 | 通過 | 失敗 |

初回の glare が修正前でも通過するのは、`completed` をなくしたことで新たに起きうる退行（rollback 後に収集完了が再通知されない）を防ぐ件だからである。

## 参考
- 調査時の妥当性確認: 2026-12-11 JST、develop `ddbf9abfbac19a918e8f4545ec76bf2981edbfd1`（静的解析）。2026-12-13 に HEAD `6d3378c7a` で再現を実行して確認。
- 既存 Issue/PR を ICE completed、gathering、state、offer などで検索したが、同じ問題の起票はなかった。#878 は非同期 gathering の提案で別件。
- 仕様: <https://www.w3.org/TR/webrtc/#dom-rtcicetransportstate-completed>、<https://w3c.github.io/webrtc-pc/#dom-rtciceconnectionstate>
