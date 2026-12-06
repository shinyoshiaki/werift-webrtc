# [ICE] Trickle ICE 向けに opt-in の非ブロッキング `setLocalDescription()` を追加する（TURN/STUN gathering は継続）

## 1. 目的と背景

### 問題 / downstream の事例

- [Sansad Showdown Bot commit 7fff388 (2026-11-21)](https://github.com/badman99dev/sansadshowdown-bot/commit/7fff388c2001a3514375d2429b2e39bdfd88a3ab) では、ゲームの ICE server に対する `setLocalDescription()` の待ちが **13–25 秒** あった。使える ICE candidate は 1 秒未満で出ていたという。
- downstream は次の回避策で動かしている。
  - `iceStunGatherTimeout: 1` と `iceTurnConnectTimeout: 3` に縮める。
  - `pc.setLocalDescription(offer).catch(...)` を **await しない**。
  - `onicecandidate` を polling で集めてから、早めに SDP を signaling に送る。
- この回避策には次の問題がある。
  - タイミングと polling 頼みで、`setLocalDescription()` の検証エラーが隠れる。
  - 全体の timeout を縮めるので、後から届く TURN fallback candidate を捨てる。
- 2022 年に close された #215（"trickle candidates"）では「await しない」が推奨された。このチケットは #215 の再オープンではないし、`onicecandidate` を作り直す話でもない。**「適用完了は await でき、失敗も受け取れる」明示的な API を足す**のが目的。

### develop の現状（コード調査結果）

| 箇所 | 現状 |
| --- | --- |
| `packages/webrtc/src/peerConnection.ts` `setLocalDescription()`（`markDescriptionApplied()` 直後、L1800 付近） | description を適用して `markDescriptionApplied()` を呼んだ後、`await this.gatherCandidates()` が終わるまで resolve しない。answer / pranswer の `connect()`、`sdpManager.setLocal()` による再描画、`iceRestartRequest.settle()`、`negotiationNeed.schedule()` も gathering の後に走る。 |
| `enqueueDescriptionOperation()`（L1080 付近） | operations chain の `done` / `applied` が分かれている。`addIceCandidate` だけが `afterApplied` で gathering を追い越せる。次の `setRemoteDescription()` / `setLocalDescription()` は `done`、つまり gathering 完了を待つ。 |
| `SecureTransportManager.gatherCandidates()`（`secureTransportManager.ts` L830） | `gatheringState === "new"` の各 `RTCIceTransport.gather()` を `Promise.allSettled` で待つ。 |
| `RTCIceTransport.gather()`（`transport/ice.ts` L1160） | `Connection.gatherCandidates()` を await する。その後、`localCandidatesEnd` が未成立なら `waitForLocalCandidatesEnd()` を **background** で待ち、end-of-candidates（`null`）と `"complete"` を出す。generation 比較と closed 判定はもうある。 |
| `Connection.gatherCandidates()` / `CandidateGatherer.candidatePromises()`（`packages/ice/src/ice.ts` L1057, `candidateGatherer.ts` L95–) | `primary` と `background` に分かれている。`primary` は host socket、**全 TURN allocation**、representative socket（wildcard / default-route）の srflx query。`background` は他の host socket の srflx。`primary` に TURN が入るので、遅い TURN（`iceTurnConnectTimeout` 既定 8 s。UDP TURN は STUN transaction timeout で数十秒）と遅い STUN（`stunGatherTimeout` 既定 5 s）が `setLocalDescription()` をそのまま止める。 |
| `packages/webrtc/src/negotiation/bundleTopology.ts` L192 (`stageLocalOffer`), L314 (`preparePending`) | 再ネゴで新しい BUNDLE owner transport を作るとき、`await transport.iceTransport.gather()` で同じように全 gathering を待つ。前者は `setLocalDescription(offer)` の中、後者は `createAnswer()` の中。 |
| ICE restart（`RTCIceTransport.commitLocalRestartIfStaged()`） | `regather` のときは gathering を **もう background にしている**（`void gathering.catch(...)`）。restart 側にはこのチケットの非ブロッキング化の前例がある。 |
| 後から届く candidate の扱い（`peerConnection.ts` L1215– `iceTransport.onIceCandidate.subscribe`） | `null` のときだけ `sdpManager.setLocal()` で localDescription を再描画する。非 null の candidate は event を出すだけで、`localDescription` の SDP には入らない（`addTransportDescription()` は `localCandidates` の配列 snapshot を使う）。`localDescription` が無いとき（rollback 後など）と、owner m-line が無い transport の candidate は捨てる。 |
| WPT wrapper（`packages/webrtc/tools/wpt-runner/runner.ts` `holdIceCandidatesDuring`） | 「werift は SLD の resolve 前に icecandidate を出す」前提で、WPT 実行中だけ resolve 後まで遅らせている。 |
| late TURN の pairing（#717 / PR #765, commit `7f9c0bcd6`） | ICE 層は修正済み。`packages/ice/tests/ice/turn-late-candidate.test.ts` と `packages/ice/tests/utils.ts` の `createLateRelaySetup()`（held proxy で relay を遅らせる）、`forwardLocalCandidates()`、`waitUntil()` が使える。 |
| 既存の timeout オプション | `iceStunGatherTimeout`（PR #670）と `iceTurnConnectTimeout`（PR #703, `peerConfig.ts` L120–131）は「待ちの上限」を決めるだけ。「待たない」を選ぶ手段ではない。 |

## 2. 実装すべき機能・変更内容

### 2.1 公開 API：新しい設定オプション

> **2026-12-06 の追加要件で変更（8 章）**：値は `"blocking" | "standard"` になった。`"background"`（host candidate を待って resolve）は廃止し、W3C / IETF に従う `"standard"` に置き換えた。`iceGatheringCompletion` は compatibility option になり、`compatibility: "standard"` preset（`werift/polyfill` の既定を含む）は `"standard"` を設定する。2〜6 章の `"background"` の記述は、resolve の時点（8 章）を除いて `"standard"` に読み替える。

- `PeerConfig` に `iceGatheringCompletion: "blocking" | "background"` を足す（名前は TBD、下の「決めること」を参照）。
  - `"blocking"`（既定）：今と同じ。`setLocalDescription()` は gathering 完了（全 TURN allocation と representative srflx の決着）まで resolve しない。
  - `"background"`：description の検証・適用・signaling state の遷移が終わり、**host candidate が出揃ったら**（server への往復は待たない）resolve する。srflx / relay / end-of-candidates は resolve 後に `onicecandidate` / `icecandidate` / `onIceCandidate` で trickle する。
- `setConfiguration()` で変えられるようにする。値は各 `setLocalDescription()` 呼び出しの開始時に読み、その operation の間は変えない。
- ~~`compatibility: "standard"` preset には **今回は入れない**。「W3C 風の挙動を既定にするか」は別チケットで決める。~~ → 8 章の追加要件で preset に入れる。

### 2.2 `"background"` 時の `setLocalDescription()` の意味

1. 同期検証のエラー（`InvalidModificationError`、`InvalidStateError` など）と、適用処理中のエラーは、今と同じく返り値の Promise を reject する。
2. resolve 時点で `pc.localDescription` について次が成り立つ。
   - `a=ice-ufrag` / `a=ice-pwd` / `a=fingerprint` / `a=setup` / m-line / `a=mid` / BUNDLE group が確定していて、後から変わらない。
   - その時点の host candidate を含む。`iceTransportPolicy: "relay"` などで host が無ければ candidate 0 個でもよい。
   - `a=end-of-candidates` を **含まない**。gathering がもう完了していれば含む。
   - `pc.iceGatheringState === "gathering"`。server が無いなど、もう完了していれば `"complete"`。
3. resolve 後に届く srflx / relay は、`sdpMid` / `sdpMLineIndex` / `usernameFragment` が付いた `icecandidate` として通知する。続けて **`pendingLocalDescription` / `currentLocalDescription` にも追記**する（W3C "surface the candidate"）。このため、非 null の candidate を受けたときにも localDescription を再描画する経路が要る。`bundleCandidates: "compatible"` なら tag m-line だけに書く。
4. 最後に end-of-candidates（`candidate: null`）を 1 回出し、`iceGatheringState` を `"complete"` にする。`fireUnreachableServerErrors()` による 701 は `"complete"` への遷移より前に出す（今の順序を保つ）。
5. answer / pranswer では、`connect()` / `connectPending()` を gathering 完了を待たずに始める。ICE の checklist は、後から足された local candidate（late relay）も pairing する（#765 で ICE 層は対応済み）。
6. `iceRestartRequest.settle()`、`settleStoppingTransceivers()`、`negotiationNeed.schedule()`、`invalidateLastCreatedDescriptions()` は resolve の前に済ませる。

### 2.3 operations chain

- `"background"` では gathering を operation の外に出し、operation の `done` を resolve と同時に解放する。これで次の `setRemoteDescription(answer)` が gathering 中でも走れるようにする。
- background gathering の Promise は peer connection が持ち、`void ... .catch(log)` で unhandled rejection を出さないようにする。状態は transport / manager 側のフィールドに置く（module scope に置かない。`moduleState.test.ts`）。

### 2.4 ほかの blocking gather 経路

- `bundleTopology.stageLocalOffer()`（`setLocalDescription(offer)` の中）で新しい owner transport を作るときの `gather()` も、`"background"` なら待たない（host が出揃うまでは待つ）。
- `bundleTopology.preparePending()`（`createAnswer()` の中）の `gather()` を対象に含めるかは「決めること」で決める。含めない場合はドキュメントにその旨を書く。

### 2.5 gathering 完了を待つ手段（非 trickle の peer 向け）

- 既存の `iceGatheringStateChange` / `onicegatheringstatechange` / `icecandidate(null)` で完了を待てることを README に明記する。
- 必要なら、generation を正しく扱う helper（例：`pc.iceGatheringComplete(): Promise<void>`。close / restart でも settle する）を足す。足さない場合は README のサンプルで代わりにする。

### 2.6 ICE 層（`packages/ice`）の支援

- `Connection` に「host candidate が出揃った」ことを知る手段を足す。案は `gatherCandidates()` の結果を host 段階と server 段階に分けて受け取れる API（`gatherHostCandidates()` + 続きの Promise、または `hostCandidatesReady` Promise）。`RTCIceTransport.gather()` はそれで "host ready" と "complete" を別々に扱う。
- 既存の `primary` / `background` 分割と `waitForLocalCandidatesEnd()` を流用する。generation 比較と `untilSettledOrClosed` で、restart / close の打ち切りを今と同じに保つ。
- TURN allocation と STUN query は、早く SDP を送ったからといって **打ち切らない**。`iceTurnConnectTimeout` / `iceStunGatherTimeout` の既定値も変えない。

### 2.7 ドキュメント / example

- `peerConfig.ts` の JSDoc：新しいオプションを説明し、`iceStunGatherTimeout` の「`setLocalDescription()` waits ...」の記述を合わせて直す。
- `doc/README.md` に Trickle ICE の節を足す：「`await setLocalDescription()` → すぐ SDP を送る → `onicecandidate` で trickle → 非 trickle の peer は gathering 完了を待つ」のサンプル。
- `examples/ice/trickle/offer.ts` を `"background"` に切り替えるか、別の example を足す。examples/e2e catalog に載っていれば `npm run examples:e2e`。
- `changelog.md` の `Unreleased / 🚀 Features` に追記し、`npm run doc` で `packages/*/doc` を再生成する。

## 3. 技術的アプローチ（調査結果の要約）

1. **ICE（`packages/ice/src/ice.ts`, `candidateGatherer.ts`）**：`gatherGeneration()` の中で、host socket の bind と host candidate の `appendLocalCandidate()` が終わった時点を Promise で外に出す（ICE restart の再広告は同期で済むので即 resolve）。`Connection.gatherCandidates()` の既存の意味（`primary` 完了で返る）は変えず、追加 API にする。
2. **`RTCIceTransport`（`packages/webrtc/src/transport/ice.ts`）**：`gather({ until: "host" | "complete" })` のように分けるか、`gather()` が `{ hostReady, done }` を返すようにする。`complete()`、generation / closed の判定、`reportGatheringError` は今の実装をそのまま使う。参考：`commitLocalRestartIfStaged()` の `regather` 分岐。
3. **`SecureTransportManager.gatherCandidates(mode)`**：`"background"` では各 transport の `hostReady` を待って返し、残りの `done` は `Promise.allSettled(...).then(log)` でつなぐ。
4. **`RTCPeerConnection.setLocalDescription()`**：モードに応じて `await gatherCandidates()` を「host を待つ + 残りは background」に切り替える。`assertOpenAfterYield()` は host を待った後に呼ぶ。2 回目の `sdpManager.setLocal()` は host 段階の後に呼び、残りは candidate event での再描画に任せる。
5. **非 null candidate での localDescription 再描画**：`iceTransport.onIceCandidate.subscribe` の非 null 分岐で、`applyingIceRestart` / pending-only transport / owner 無しのガードを通った後に `sdpManager.setLocal(this._localDescription, ...)` を呼ぶ。`setLocal()` は applied description の generation を保つ（`describedLocalGeneration({ applied })`）ので、置き換わった generation の candidate は入らない。両モードで有効にするか、`"background"` 限定にするかは決めること。
6. **WPT wrapper**：`holdIceCandidatesDuring` は resolve 後の event をそのまま通すので、`"background"` でも壊れない。WPT 既定の挙動は変えない（AGENTS.md Do 5）。

## 4. 制約・注意点

- **後方互換**：既定は `"blocking"` のまま（8 章：`compatibility: "standard"` を使う接続と `werift/polyfill` の接続では挙動が変わることを許容する）。既定モードの event 順序（host candidate が SLD の resolve 前に出る）、SDP の内容（resolve 時点で `a=end-of-candidates` 付きの完全な SDP）、タイミングは変えない。
- **generation スコープ**：rollback（`setLocalDescription({type:"rollback"})`）、ICE restart（`createOffer({iceRestart:true})` / `restartIce()`）、`close()` が gathering 中に起きたとき、次を守る。
  - 置き換わった generation の candidate / end-of-candidates / 701 を出さない。
  - 新しい `localDescription` に古い generation の candidate が混ざらない。
  - TURN allocation / socket を leak しない（`turn-allocation-cleanup`、`turn-close-during-allocation` と同じ水準）。
  - blocking では gathering 中に rollback / restart が割り込めなかったが、background では割り込める。**新しく起こりうる組み合わせ**であることに注意する。
- **operations chain**：`done` を早く解放すると、次の operation と background gathering が並行する。`negotiation.takePreparedCandidateTransports()`、`emitStagedIceCandidates()`、`heldCandidateEvents` などの二重発火、description operation の deadlock、answer の SDP を二度書き換えることが起きないか確認する。
- **error 伝播**：検証エラーは reject で返す。後からの失敗は `icecandidateerror`（701 / 7xx）、`onIceGatheringError`（`gathering-failed` / `no-candidates` など）、`iceGatheringState` で出し、unhandled rejection は出さない。
- **module state 禁止**：background の Promise やフラグは transport / manager のフィールドに置く（AGENTS.md Don't）。
- **erasable syntax**：`enum` を使わず、`as const` オブジェクトと union 型にする。
- **ホスト依存のテスト**：multi-NIC / default-route 系はホスト環境で結果が変わる。既存テストに倣い、`node:os` と `getDefaultRouteAddresses` を mock して決定的にする。
- **review の観点**：rollback × restart × close × モード × phase（host 前 / host 後 / TURN 待ち中）をまとめた matrix テストを最初から用意する。lifecycle 変更は組み合わせごとに指摘されやすいため。

## 5. 決めること（実装前に確定）

- オプション名と値：`iceGatheringCompletion: "blocking" | "background"`（推奨。ticket 案のまま）か、`"complete" | "host"` などか。
- `"background"` の resolve 時点：**host candidate が出揃った後**（推奨。resolve 直後の localDescription が単体で使える）か、W3C / Chrome と同じく適用直後（candidate 0 個）か。後者は将来 `"standard"` 値として足せる。
- 非 null candidate による localDescription 再描画を両モードに入れるか（W3C 準拠。blocking でも background srflx は SDP に入る）、`"background"` 限定にするか。
- `createAnswer()` 内の `preparePending()` の gather を対象に含めるか。
- gathering 完了を待つ helper を公開 API として足すか。

## 6. 完了条件

### テスト（Arrange / Act / Assert、Act / Assert に日本語コメント、共通の Arrange は 1 ファイルの utility にまとめる）

1. **遅い / 応答しない STUN・TURN**：無応答 UDP server（`createSilentUdpServer` 系）、hanging TLS（`createHangingTlsServer`）、held proxy（`createLateRelaySetup`）で 13–25 s 相当を作る。fake timer か短い timeout で決定的に再現する。`"background"` では `await setLocalDescription(offer)` が server を待たずに resolve し、`iceGatheringState === "gathering"` で、その後 gathering が正常に `"complete"` になることを確認する。
2. **event の順序**：host（resolve 前後）→ 遅い srflx / relay → `null` が 1 回だけ。`null` の後に candidate が出ない。`localDescription` には trickle 済みの candidate が入り、最後に `a=end-of-candidates` が付く。
3. **late relay で接続**：relay だけが通る構成（`iceTransportPolicy: "relay"` か、host pair を落とす構成）で、remote peer（werift 同士。可能なら Chrome E2E か Pion interop）が resolve 後に trickle された relay candidate で接続できる。
4. **blocking の回帰**：既定と `"blocking"` を明示した場合で、resolve 時点の SDP が完全（全 candidate と `a=end-of-candidates` 付き）で、event 順序が今と同じ。既存の `iceGatheringMultiNic.test.ts` / `iceGatheringError.test.ts` / `iceCandidateError.test.ts` がそのまま通る。
5. **エラー**：検証エラーは呼び出し側の await で reject される。background gathering の失敗（mock agent の `gatherCandidates` 失敗、TURN 認証失敗、DNS 失敗）は `icecandidateerror` / `onIceGatheringError` で出て、unhandled rejection が無い（vitest の unhandled 検出で確認）。
6. **lifecycle matrix**：{close, rollback, ICE restart} × {host 段階前, host 段階後・TURN 待ち中} × {offer 側, answer 側} で、次を確認する。
   - 古い generation の candidate / `null` / 701 が出ない。
   - TURN allocation / socket が leak しない（`getActiveResourcesInfo` などで確認）。
   - 新しい description に古い candidate が入らない。
   - SLD の Promise が必ず settle する。
7. **operations chain**：`"background"` の SLD 直後に `setRemoteDescription(answer)` / `addIceCandidate()` / 次の `createOffer()` を続けても deadlock しない。offer / answer の SDP を二度書き換えない。candidate event が二重に出ない。
8. **`setConfiguration()`**：途中でモードを変えると次の SLD から効く。不正な値は `TypeError`。

### 検証コマンド

- `cd packages/ice && npm test`、`cd packages/webrtc && npm test`
- `npm run type`、`npm run test:small`（packages をまたぐ変更のため）
- `npm run doc` → `npm run doc:check`（公開 API が増えるため）
- `cd packages/webrtc && npm run pbt:deep`（negotiation model / leak への影響を確認。develop と同じ既知 seed は `--baseline` で除外する）
- `npm run wpt`（WPT baseline が後退しないこと）
- browser interop を変えた場合は `npm run e2e`。example を変えた場合は `npm run examples:e2e`
- `npm run format`

### ドキュメント

- `peerConfig.ts` の JSDoc、`doc/README.md` の Trickle ICE 節、`changelog.md`、生成 doc が実装と一致している。

## 7. 追加要件：leak P3 の heap 判定を「保持されるヒープ」と「コード領域」に分ける（2026-11-29 追加）

### 背景

- `pbt:deep --baseline` で leak P3 heap seed 4（seed 2 も同じ構造）が confirmed になり、レビュー承認を阻んでいた。
- 計測（2026-11-29、HEAD `d5987b287` / develop `f5917590b`、seed 4 を交互に 8 回）では次のとおり。
  - heapUsed の傾きは HEAD 17.35、develop 17.19 KiB/cycle で、どちらも閾値 16 を超える。
  - そのうちコード領域（`code_space`、`code_large_object_space`、`trusted_space`、`trusted_large_object_space`）が HEAD 13.48、develop 13.32 KiB/cycle。それ以外は 3.90 と 3.89 で差がない。
  - コード領域の傾きは前半・中盤・後半で 25 → 12 → 8 KiB/cycle と減る。V8 の最適化コンパイルの立ち上がりであり、保持（リーク）ではない。
  - JIT を止める V8 フラグ（`--no-maglev --no-turbofan --no-sparkplug --max-lazy`）を付けると、両側とも約 2.6 KiB/cycle で合格する。
- `sameFailure()` は両側の最大超過量を比べるため、この分布では deep search の判定が実行ごとに揺れる。

### 要件（テスト側の変更だけ。機能本体は変えない）

- `tests/memleak/heapUtils.ts`
  - `sampleMemory()` に `retainedHeapUsed`（コード領域以外）と `codeHeapUsed`（コード領域）を加える。どちらも `v8.getHeapSpaceStatistics()` から求める。
  - 対象の領域名は 1 か所の定数（`CODE_HEAP_SPACES`）にまとめる。
  - 想定した領域名が 1 つも見つからない場合は判定不能として扱い、テストを失敗させる（スキップしない）。
  - `detectLeak` は対象の指標を options で指定できるようにする。既定は heapUsed のままにし、`npm run memleak` の既定の判定は変えない。
- P3 の判定は次の 2 つにする。
  - (a) `retainedHeapUsed` に、今と同じ `detectLeak` を同じ閾値・warmup・margin で適用する。
  - (b) `codeHeapUsed` の後半 1/3 の傾きが 16 KiB/cycle 以下であること（`new Function` など、コード自体のリークを見逃さない）。
  - どちらの失敗メッセージにも `STATISTICAL_FAILURE_MARKER` を付ける。
  - `suites.ts` の `HEAP_VERDICT` と `heapVerdictExcess` は両方の形を読み、両方の超過量を比較できる数値で返す。読めない形は NaN（confirmed）になる。
- 変えてはいけないもの。
  - 閾値（16 KiB/cycle）、warmup、marginRatio 0.3、cycle 数。
  - `deep.ts` の `sameFailure`。
  - 既知の失敗リストは作らない。
  - P3 の判定から heap 全体を外さない（コード領域にも判定を残す）。
  - 機能本体を JIT コード量に合わせて書き換えない。
- leak テストの冒頭 JSDoc と `packages/pbt/README.md` の P3 の説明を、測定対象と分けた理由に合わせて直し、閾値を変えていないことを明記する。
- 確認レビュー（2026-11-29）の指摘を受けて、次を加える。
  - (c) `heapUsed`（heap 全体）の後半 1/3 の傾きも、同じ閾値 16 KiB/cycle で判定する（`detectTailGrowth`）。保持とコードに分かれて (a)・(b) それぞれは閾値内に収まるリークも、和で検出するため。
  - 測定の根拠（HEAD と develop の比較、注入したリークの検出結果）を leak テストの JSDoc に、変更の意図を `changelog.md` の「🧪 Testing & tooling」に残す。

### background の host 段階と default-route probe（確認レビュー 2026-11-29 の指摘）

- host candidate の追加は、設定した STUN / TURN サーバーへの経路 probe（`getDefaultRouteAddresses`）を待つ。この probe は develop から存在し、default route の host candidate に最上位の local preference を与える（multi-NIC 対応）。
- Trickle で送った candidate の優先度は後から変えられない。そのため、background でもこの待ちを外さない仕様とする。
- 待つのはサーバーの応答ではなく、ローカルの処理だけである。
  - ホスト名の解決は 1 s で打ち切る。
  - UDP socket の `connect()` は packet を送らない。
  - 応答しない resolver の場合、resolve が最大約 1 s 遅れる。
- `peerConfig.ts`、`packages/webrtc/README.md`、`changelog.md`、`Connection.waitForHostCandidates()`、`RTCIceTransport.gather()` の説明をこの挙動に合わせる。
- 解決が終わらない DNS で、host 段階が約 1 s で進み、TURN を待たないことをテストで確認する（`packages/ice/tests/ice/host-candidates-ready.test.ts`）。

### 確認レビュー（2026-11-29、3 回目）の指摘への対応

- **check list の失敗（ICE 層）**
  - local candidate の終了（primary の完了、他の socket の srflx の完了、gathering の例外）と、相手の end-of-candidates の受信のどちらでも、`checksBegun` なら check list の失敗を判定する（`concludeCheckListIfExhausted`）。
  - `connect()` の完了待ちは、1 つの pair の失敗による ICE_FAILED を無視してきた。check list が尽きた（全 pair が失敗し、両側とも candidate を足せない）ときの ICE_FAILED では reject する（ICE-lite の経路も同じ）。これは develop からある「全 pair 失敗で `connect()` が終わらない」問題で、background の初回接続で起きやすくなっていた。
  - 回帰テスト：host 段階で connect して全 pair が失敗し、TURN が認証で失敗して gathering が relay なしで終わると reject される。相手の end-of-candidates が全 pair の失敗の後に届いたときも reject される（`packages/ice/tests/ice/host-candidates-ready.test.ts`）。
- **end-of-candidates の `null`（background、複数 transport）**
  - PC レベルの `null` は、集約 `iceGatheringState` が `"complete"` になったときに 1 回だけ出す。`iceGatheringState` はその時点で `"complete"` を返す。
  - 各 m-line の `a=end-of-candidates` は、その transport の終了時に SDP へ入る。
  - `"blocking"` は develop と同じく transport ごとに `null` を出す（すべて resolve の前）。既定モードの event を変えないため。
  - テスト：max-compat の 2 transport と TURN の遅延で、`null` が 1 回だけ最後に出る。blocking では transport ごとの `null` が resolve 前に出る。
- **新しい BUNDLE owner の gathering event**
  - pending-only として登録されてから告知（`markTrickling`）までの `icecandidateerror` / `onIceGatheringError` / `onIceServerReached` は保留する。
  - background の description が transport を告知するときに、保留した event を再生する。
  - 世代が置き換わった event と、close 後の event は再生しない。
  - blocking は develop と同じく破棄する。
- **`stillGathering`**：実際に告知した（`mediaIndex >= 0`）transport からだけ求める。
- **`RTCIceGatherer.gather()`**：`waitForHostCandidates` が同期で throw しても例外を外に出さず、gathering 全体の完了を待つ。後続の transport の gathering も止まらない。
- **Firefox の記録**：レビュー CLI は未コミットの差分をレビューするため、記録は未コミットの作業ツリー（`-dirty`）で取る。旧記録の整理は `firefox:record` 自身の保持数（最新 20 件）に任せる。

### 確認レビュー（2026-11-29、4 回目）の指摘への対応：新しい BUNDLE owner の 701

- 新しい BUNDLE owner（pending-only）は、answer で commit されるまで集約 `iceGatheringState` にも、PC の ICE transport の一覧にも入らない。
- **701 の判定対象**：閉じていない transport のうち、gathering event をまだ保留している transport だけを除外する。告知した pending-only transport は対象に含める。
- **判定のタイミング**
  - 集約 gathering の終了時に判定する（従来どおり）。
  - 告知済みの pending-only transport の gathering が集約より後に終わったときは、その end-of-candidates の直前に判定する。
  - 保留した event を、集約 gathering が終わった後に再生したときは、その場で判定する。
  - 判定は、その gathering でそれまでに判定した結果と合わせて行う。同じ URL の 701 は gathering ごとに 1 回で、他の transport が到達した URL では出さない。
- **新しい gathering の扱い**：集約 gathering の外で transport が gathering を始めたら、新しい gathering として判定結果をリセットする。
- **end-of-candidates の `null`**：告知済み、またはこれから告知する pending-only transport が gathering している間は待つ（ICE restart と同時に新しい BUNDLE owner を作る offer で、`null` が途中で出ないようにする）。transport の gathering が終わるたびに、保留中の `null` を出せるか確かめる。
- **テスト**
  - 告知後に応答しない STUN の 701 が 1 回だけ出る。
  - 告知前に保留した 701 が、集約 gathering の終了後の告知時に出る。
  - ICE restart と同時に作った新しい BUNDLE owner が長く gathering しても、`null` は最後に 1 回だけ出る。

### 確認レビュー（2026-11-29、5 回目）の指摘への対応

- **古い ICE_FAILED（ICE 層）**
  - check list の失敗を、pair が加わるたびに進む epoch（`checkListEpoch`）と結び付ける。
  - `connect()` は、失敗を確定した epoch から pair が増えていないときだけ、読んだ ICE_FAILED で終わる。
  - 失敗の後で相手の check から peer-reflexive pair ができたら、その失敗は古いものとして扱う。その pair を check し、それも失敗すれば改めて失敗する。
  - テスト：相手の candidate がないまま end-of-candidates を受けた後でも、相手の check による peer-reflexive pair で接続する。full agent と ICE-lite の両方で確かめる（`host-candidates-ready.test.ts`）。
- **701 と状態の順序**：保留した event の再生と、新しい BUNDLE owner の終了時の判定も `fireUnreachableServerErrors()` を通す。どちらの handler からも `iceGatheringState` は `"gathering"` に見える。
- **end-of-candidates の event の形**：`onicecandidate` と `icecandidate` の両方に `{ type: "icecandidate", candidate: undefined }` を渡す。
- **保留中の `null`**：新しい gathering（集約が `"gathering"`）が始まったときだけ破棄する。集約が `"new"` になっても保持し、gathering する transport を待つ。
- **後着候補のモード**：各 transport の gathering を始めた `setLocalDescription()` のモードに従う（`gatheringModes`）。後の呼び出しのモードには影響されない。

### 打開策による最終修正（2026-11-29、Hook Chat `bc6e2bc36`）

- **今回の修正：集約 gathering の終了時の順序**
  - 順序は「その gathering の 701 → 保留していた `null` → `icegatheringstatechange`」とする（チケット 2.2(4)「701 は complete への遷移より前」）。
  - `secureManager.iceGatheringStateChange` では、`gathering` 以外の状態でまず `fireUnreachableServerErrors()` を呼ぶ。保留中の `null` を出すのは、`complete` かつ `everyGatheringEnded()` のときだけにする。
  - transport の `gatheringstatechange` 経路でも、保留中の `null` を出す前に `fireUnreachableServerErrors()` を呼び、条件を確かめ直す。
  - 回帰テスト：`iceGatheringCompletion.test.ts` "the 701s of the gathering come before its end-of-candidates"（max-compat の 2 transport と、応答しない STUN）。
    - 期待値は、701 が URL ごとに 1 回、`null` より先に出ること。
    - 701 の handler からは `"gathering"`、`null` の handler からは `"complete"` が見える。
- **変えない判断**
  - blocking の挙動（transport ごとの `null` を resolve 前に出す）は変えない。保留中の `null` が立つのは background だけなので、この並べ替えは blocking に影響しない。
  - `gatheringstatechange` 経路には専用テストを追加しない。この経路は、集約に入らない新しい BUNDLE owner が最後に終わる場合に、集約経路と同じ順序を保つためのものである。条件と出し方は集約経路と同じで、新しい BUNDLE owner の 701 の既存テスト 2 件（告知後、replay）が `"gathering"` に見えることを確かめている。
  - leak P3 の判定と閾値には手を入れない。
  - `firefox:record` は取り直さない。wire 上の挙動を変えない、ローカルのイベント順序の修正のため。
- **最終検証**：結果はレビュー報告に記録する。ブラウザ E2E と examples:e2e は、同じ理由で実行しない。

### 確認レビュー（2026-11-29、承認後の再レビュー）の指摘への対応

- **trickle example**
  - `examples/ice/trickle/answer.html` は最初から 1 つの `onmessage` で受け、`setRemoteDescription(offer)` が解決するまで candidate を溜める。解決後にまとめて `addIceCandidate()` する。
  - background の offerer の srflx / relay は offer の直後に届く。このため `getUserMedia()` の待ちの間に届いた candidate も捨てない。
  - `packages/webrtc/README.md` の Trickle ICE 節にも、受信側が早く届いた candidate を溜める必要があることを書く。
  - `doc/_media` のコピーは `npm run doc` で再生成する。
- **leak metric**
  - `leakFootprint` に `negotiation.trickling` と `negotiation.heldGatheringEvents`（保持している closure の総数）を足す。どちらも commit と rollback で解放されるので、`STABLE_ZERO_METRICS` に入れる。
  - background の BUNDLE 分割と統合、および両側の rollback を繰り返す固定 cycle（P2）"a background BUNDLE split releases what it announced and held" を足す。
  - 解放を外す一時的な変更で、`negotiation.trickling` が cycle ごとに増えて検出されることを確かめた（確認後に戻した）。
- **FAILED pair の triggered check**
  - epoch は進めない。理由は `checkListFailedForGood` の TSDoc に書く。
    - 全 pair が失敗し、両側とも candidate を足せない check list は Failed で、RFC 8445 では確定的に扱う。
    - `connect()` は最後の pair が失敗した時点で失敗を読む。そのため、遅れて届く相手の check を待つことにはならない（試作した回帰テストでもそうだった）。
  - 新しい pair（peer-reflexive を含む）ができたときだけ、その失敗を古いものとして扱う。
- **イベント順序**
  - 当初は「background の `null` を 701 の後、`icegatheringstatechange` の前に出し、W3C と違うことを文書に書く」としていた。この方針は次の再レビューの指摘で改めた（次節）。

### 確認レビュー（2026-11-29、承認後の再レビュー 2 回目）の指摘への対応：`null` と状態変化の順序

- background で保留した `null` は、集約 gathering の完了時に次の順で出す（W3C「update the ICE gathering state」と同じ順序）。
  1. その gathering の 701
  2. `icegatheringstatechange`（`iceGatheringStateChange` / `onicegatheringstatechange` / listener）
  3. `null`（`onIceCandidate` / `onicecandidate` / listener）
- 状態変化の handler が接続を閉じた場合、`null` は出さない。
- blocking は従来の順序を変えない（transport ごとの `null` を状態変化より前に出す。既定モードの event 順序を変えない、というチケット 4 章の制約による）。この違いは `peerConfig.ts` に書く。
- 回帰テスト：`iceGatheringCompletion.test.ts` "the state change comes before the end-of-candidates on every surface"（max-compat の 2 transport と、遅れる TURN）。6 つの面の順序を確かめる。修正前のコードでは失敗する。
- 集約の状態変化を伴わない経路（新しい BUNDLE owner の終了、transport の `gatheringstatechange`）では、接続の `icegatheringstatechange` が出ないため、順序の問題は起きない。

### 確認レビュー（2026-12-03）の指摘への対応：混在する収集モードの end-of-candidates

- 指摘の内容：background で始めた収集（TURN 保留中）が残っているときに、`setConfiguration` で blocking に切り替えて追加した transport が先に収集を終えると、その transport の `null` がすぐに出ていた。結果の順序は `host(0) → host(1) → null → relay(0) → null` だった。
- 修正（`peerConnection.ts` `endOfCandidates` / `backgroundGatheringRunning`）：終了した transport が blocking でも、background モードの収集を続けている他の transport があれば、`null` を保留する（`endOfCandidatesPending`）。保留した `null` は、既存の経路（集約状態の complete、または新しい BUNDLE owner の `gatheringstatechange`）で 1 回だけ出す。イベントを保留している、まだ告知していない pending-only transport は判定に含めない。
- background の収集が残っていない場合、blocking の挙動は従来どおり（transport ごとの `null` を resolve 前に出す）。既定の blocking を使うテストは変更なしで合格している。
- 同種の経路も確認した。blocking の SLD が告知の直後に呼ぶ `endOfCandidates(gatheringCompletion)`（`ending` なし）も同じ判定を通る。逆の順序（background が先に終わり、blocking の transport が後で終わる）は、blocking の `null` が最後の候補の後に 1 回出るので問題ない。
- 回帰テスト：`iceGatheringCompletion.test.ts` "a blocking transport that ends first does not end the candidates of a background gathering"。共通の準備は `iceGatheringCompletionUtils.ts` の `clearIceServersOf` に置いた。修正前のコードでは、`null` が保留されずに失敗することを確認した。
- 文書：`peerConfig.ts` の JSDoc、README の Trickle ICE 節、`changelog.md` に追記した。`npm run doc` で再生成した。

### 完了条件

- 検出力の確認（一時的な注入で確認し、確認後は戻す）。
  - 毎周期 `injectSyntheticLeak(20 * 1024)` を入れると (a) が失敗する。
  - 16〜17 KiB の境界付近の量を入れ、閾値をまたぐ挙動を確認する。
  - 毎周期、中身の違う `new Function` を保持すると (b) が失敗する。
  - 保持とコードに分かれたリークで (a)・(b) が閾値内のとき、(c) が失敗する。
- 変更後の測定で seed 1〜4 を HEAD と develop（テスト側の変更だけを当てた worktree）で 3 回ずつ実行し、全部合格すること、(a) の傾きに差がないことを表にする。
- 恒久テストを追加する（Arrange / Act / Assert、日本語コメント、共通の準備は既存の utility に置く）。
  - 領域名が見つからないときに失敗すること。
  - 合成したサンプル列で、(a) と (b) がそれぞれ失敗と合格を判定すること。
- `npm run pbt:deep -- --baseline <develop worktree>` を全 suite で実行し、confirmed 0 を確認する。develop でも同じく失敗する seed は、seed ごとに develop での結果を書く。
- 6 章の検証コマンドに加え、`npm run e2e` と `cd e2e && npm run firefox:record` を実行する。Firefox の記録はコミット対象に含める。

## 8. 追加要件：`"background"` を W3C / IETF 準拠の `"standard"` に置き換え、compatibility preset に含める（2026-12-06 追加）

### 背景

- `"background"` は host candidate が出揃うまで待ち（既定経路の probe で最大約 1 s）、W3C とも従来の挙動とも違う中間の挙動で、中途半端だった。
- ユーザーの判断で、値を `"blocking"` と W3C / IETF に従う `"standard"` の 2 つにする。`"standard"` の接続で挙動が変わることは許容する。

### 要件

1. `IceGatheringCompletion` = `"blocking" | "standard"`。`"background"` は受け付けない（`TypeError`）。未リリースなので別名は残さない。
2. `"standard"`：W3C webrtc-pc "set the session description" と RFC 8838 に従い、description を適用して gathering を始めたら resolve する。candidate は 1 つも待たない。host を含むすべての candidate を resolve 後に `icecandidate` で trickle し、`pendingLocalDescription` / `currentLocalDescription` に追記する。resolve 時点の localDescription には、それまでに集まった candidate だけが入る（初回の offer / answer では 0 個）。`a=end-of-candidates` は入らず、`iceGatheringState` は `"gathering"`。end-of-candidates の順序、混在モード、新しい BUNDLE owner、701 の扱いは `"background"` で決めたとおりにする。
3. `iceGatheringCompletion` を compatibility option（`CompatibilityOptionValues.iceGatheringCompletion = ["standard", "blocking"]`）にする。既定は `"blocking"`。`compatibility: "standard"` は、値が指定されていなければ `"standard"` を設定する。明示した値は preset より優先する。`setConfiguration()` で変更でき、次の `setLocalDescription()` から効く。
4. `werift/polyfill`（既定で `compatibility: "standard"`）と WPT runner（`browserConfig.ts`）は `"standard"` になる。WPT は上書きしない。
5. WPT 以外の既存のサンプルコードとテストコードで、blocking の挙動（resolve 時点で SDP に全 candidate が入っていること、resolve 前の candidate event など）に依存する箇所は、`iceGatheringCompletion: "blocking"` を明示して影響が出ないようにする。
6. host 段階の待ちがなくなるので、ICE 層の `Connection.waitForHostCandidates()` / `IceConnection.waitForHostCandidates`、`candidatePromises()` の `host` 一覧、`RTCIceTransport.gather({ until: "host" })` は削除する（未リリース）。`gather()` は `until: "start" | "complete"` にする。ICE 層の check list 枯渇の判定（`checkListEpoch` など）は残す。
7. 文書：`peerConfig.ts` / `compatibilityOptions.ts` の JSDoc、README（Trickle ICE 節と Compatibility options 表）、`docs/polyfill/guide.md`（既定の表と、従来の挙動に戻す方法）、`docs/browser-api-compatibility.md`、`changelog.md`（🔄 Behavior changes に polyfill / preset 利用者への移行方法、🚀 Features を `"standard"` に更新）、`browserConfig.ts`、`packages/webrtc/AGENTS.md` を直し、`npm run doc` で再生成する。

### 完了条件

- `iceGatheringCompletion.test.ts` を `"standard"` に合わせて更新する。resolve 時点で candidate が 0 個であること、host も resolve 後に trickle して localDescription に入ること、preset で `"standard"` になり、明示した値が優先され、preset の接続でも `setConfiguration()` で変更できることを確かめる。
- blocking に依存する既存テスト / サンプルを洗い出して `"blocking"` を明示し、`packages/webrtc` の `npm test`、`npm run type`、`npm run test:small` が通る。
- `npm run wpt` を実行し、baseline からの REGRESSION を確認する（WPT は `"standard"` のまま）。
- `npm run doc` で再生成し、`doc:check` が再生成後の内容と一致する。

### 対応結果（2026-12-06）

- 実装
  - `compatibilityOptions.ts` に `iceGatheringCompletion: ["standard", "blocking"]` を追加した。`IceGatheringCompletion` 型と `IceGatheringCompletionModes` はそこから導く。`peerConfig.ts` の個別の検証は、compatibility option の共通の検証（`TypeError`、`setConfiguration()` で変更できる一覧）に置き換えた。
  - `RTCIceGatherer.gather({ until: "start" })`：gathering を始めて、candidate を待たずに resolve する（reject しない）。`"complete"` の呼び出しは、`"start"` で始まった同じ世代の gathering の終わりを待つ。`setLocalDescription()` と `stageLocalOffer()` は `"standard"` のとき `"start"` を使う。trickle / end-of-candidates / 701 / 混在モードの扱いは、`"background"` の判定をそのまま `"standard"` に置き換えた。
  - ICE 層：`Connection.waitForHostCandidates()`、`IceConnection.waitForHostCandidates`、`candidatePromises()` の `host` を削除した（`candidateGatherer.ts` は develop と同じに戻した）。check list 枯渇の判定は残し、そのテストを `check-list-before-candidates-end.test.ts` に改名した（host 段階の待ちは、host candidate の出現を待つ方法に置き換えた）。
- blocking に依存していたテスト / サンプル（WPT 以外）の洗い出し
  - preset / polyfill の接続で、candidate を trickle せずに description を交換するものに `iceGatheringCompletion: "blocking"` を明示した：`tests/negotiation/harness/descriptionBehaviorUtils.ts` の `CONFIGURATIONS`（offer munging / track event order）、`tests/nonstandard/polyfillTestUtils.ts` の `arrangePolyfilledProducer`（acceptance）。
  - 変更しなかったもの：`installPolyfill` を使う examples（`examples/mediachannel/*`、`save_to_disk/rtp.ts`、`interop/client.ts`、`untested/*`）。これらは polyfill を `navigator.mediaDevices` にしか使わず、接続は core の `RTCPeerConnection`（既定 `"blocking"`）で作るので影響しない。`tests/interop/develop` は trickle しているので変えていない。
  - `examples/ice/trickle/offer.ts` / `answer.html` は `"standard"` に切り替えた。
- WPT runner（WPT 専用の wrapper、`tools/wpt-runner/runner.ts`）：`icecandidate` を SLD の解決後まで保留している列に、`icegatheringstatechange`（`onicegatheringstatechange` を含む）も入れて順序を保つようにした。`"standard"` では保留中に host だけの gathering が終わり、`"complete"` が候補より先に届くことがあった。`RTCPeerConnection-addIceCandidate-connectionSetup.html` は `"complete"` の時点で集めた候補だけを相手に渡すので、2 件が TIMEOUT になっていた。修正後、単独実行で 3/3 PASS になった。
- 検証（HEAD `a15f958ff` に未コミットの変更を当てた状態）
  - `iceGatheringCompletion.test.ts` 47 件、`compatibilityOptions.test.ts`、`tests/negotiation` / `tests/nonstandard` / `tests/tools` / `binaryType.test.ts` の 42 ファイル 658 件：合格。
  - `packages/ice` `check-list-before-candidates-end.test.ts` 6 件：合格。
  - 変更前の `packages/webrtc` `npm test`：3 件が失敗した（compatibility option の一覧、offer munging の preset 版、polyfill acceptance）。いずれも上の対応で合格した。
  - `npm run wpt`：PASS 641、REGRESSION 0（前回 635）。`protocol/candidate-exchange.https.html` の "Candidates always arrive after setLocalDescription(offer/answer) resolves" が新しく PASS になった。
  - `npm run type`：成功。`npm run build` の後の `npm run test:small`：全 workspace で合格（`packages/webrtc` 3753 件、import-test の型検査を含む）。
  - `npm run doc` で再生成した。もう一度再生成しても差分は同じだった（コミットすれば `doc:check` は通る）。
  - `npm run pbt:deep -- --suite leak`（`packages/webrtc`、`"standard"` の場面を含む）：48 shard、655 件すべて合格、confirmed 0。ほかの suite（fuzz / model / scenario）の deep 実行はしていない。
- 未実施：全 suite の `pbt:deep`、`integration/werift-mediasoup-interop`（`node_modules` がない）。mediasoup は ICE-lite で、client の candidate を signaling で受け取らないので、影響はないと見ている。ブラウザ E2E、`examples:e2e`。

## 参考

- Downstream：https://github.com/badman99dev/sansadshowdown-bot/commit/7fff388c2001a3514375d2429b2e39bdfd88a3ab
- Source：`packages/webrtc/src/peerConnection.ts`（`setLocalDescription` / `enqueueDescriptionOperation` / `createDtlsTransport` の candidate 購読）、`packages/webrtc/src/secureTransportManager.ts`、`packages/webrtc/src/transport/ice.ts`、`packages/webrtc/src/negotiation/bundleTopology.ts`、`packages/ice/src/ice.ts`、`packages/ice/src/candidateGatherer.ts`
- 先行対応：#215（closed）、#717 / PR #765（late TURN pairing）、PR #670（`iceStunGatherTimeout`）、PR #703（`iceTurnConnectTimeout`）
- 仕様：W3C webrtc-pc §4.4.1.6 "set the session description"（SLD は gathering を待たない）、"surface the candidate"、RFC 8838（Trickle ICE）、RFC 8840（SIP 以外での end-of-candidates の signaling）
