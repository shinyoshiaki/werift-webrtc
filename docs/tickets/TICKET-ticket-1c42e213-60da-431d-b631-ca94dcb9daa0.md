# [ICE] `iceGatheringCompletion: "standard"`：STUN / TURN の gathering を待たない W3C 準拠の `setLocalDescription()` を追加する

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

### develop の挙動（変更前）

- `setLocalDescription()` は description を適用した後、`gatherCandidates()` の完了まで resolve しない。待つのは host socket、**全 TURN allocation**、representative socket（wildcard / default-route）の srflx query。遅い TURN（`iceTurnConnectTimeout` 既定 8 s、UDP TURN は STUN transaction timeout で数十秒）と遅い STUN（`iceStunGatherTimeout` 既定 5 s）が、そのまま `setLocalDescription()` を止める。
- 再ネゴで新しい BUNDLE owner transport を作るとき（`bundleTopology.stageLocalOffer()` / `preparePending()`）も同じように全 gathering を待つ。
- 非 null の candidate は event を出すだけで、`localDescription` の SDP には入らない。
- `iceStunGatherTimeout` / `iceTurnConnectTimeout` は待ちの上限を決めるだけで、「待たない」を選ぶ手段ではない。

## 2. 仕様

### 2.1 公開 API

- `PeerConfig.iceGatheringCompletion: "blocking" | "standard"`。型は `IceGatheringCompletion`、値の一覧は `IceGatheringCompletionModes`。
- **compatibility option** として扱う（`CompatibilityOptionValues.iceGatheringCompletion = ["standard", "blocking"]`）。
  - 既定は `"blocking"`（werift 独自の従来の挙動）。core の `werift` の既定の挙動は変えない。
  - `compatibility: "standard"` は、値が指定されていなければ `"standard"` を設定する。明示した値が preset より優先する。
  - `werift/polyfill`（既定で `compatibility: "standard"`）と WPT runner（`tools/wpt-runner/browserConfig.ts`）の接続は `"standard"` になる。**これらの接続で挙動が変わることは許容する**（ユーザー判断、2026-12-06）。
  - 不正な値は `TypeError`。`setConfiguration()` で変更でき、preset の接続でも変更できる。値は各 `setLocalDescription()` 呼び出しの開始時に読み、その operation の間は変えない。
- `RTCIceTransport.gather({ until })`：`until: "complete"`（既定。従来の待ち）または `"start"`（gathering を始めて、candidate を待たずに resolve する。reject しない）。`"complete"` の呼び出しは、`"start"` で始まった同じ世代の gathering の終わりを待つ。

### 2.2 `"standard"` の `setLocalDescription()`

W3C webrtc-pc "set the session description" と RFC 8838（Trickle ICE）に従い、ブラウザと同じく振る舞う。

1. 同期検証のエラー（`InvalidModificationError`、`InvalidStateError` など）と、適用処理中のエラーは、返り値の Promise を reject する。
2. description を適用して gathering を始めたら resolve する。candidate は 1 つも待たない。resolve 時点の `localDescription` について次が成り立つ。
   - `a=ice-ufrag` / `a=ice-pwd` / `a=fingerprint` / `a=setup` / m-line / `a=mid` / BUNDLE group が確定していて、後から変わらない。
   - candidate はそれまでに集まったものだけが入る（初回の offer / answer では 0 個）。
   - `a=end-of-candidates` を含まず、`iceGatheringState` は `"gathering"`。
3. host / srflx / relay のすべての candidate は、resolve の後に `sdpMid` / `sdpMLineIndex` / `usernameFragment` が付いた `icecandidate`（`onicecandidate` / listener / `onIceCandidate`）として届く。続けて `pendingLocalDescription` / `currentLocalDescription` にも追記する（W3C "surface the candidate"。`bundleCandidates: "compatible"` なら tag m-line だけ）。
4. answer / pranswer は、gathering の完了を待たずに `connect()` / `connectPending()` を始める。後から届いた local candidate も pairing する。
5. 次の operation（`setRemoteDescription()`、`addIceCandidate()`、`createOffer()`）は gathering を待たない。
6. TURN allocation と STUN query は打ち切らず、timeout の既定値も変えない。失敗は `icecandidateerror`（701 / 7xx）と `onIceGatheringError` で届き、reject や unhandled rejection にはならない。
7. `createAnswer()` は、再ネゴで必要な新しい BUNDLE owner transport を返す前に gathering する（作る answer の一部のため）。

### 2.3 end-of-candidates と event の順序

- **`"standard"`**：PC の end-of-candidates（`candidate: null`）は、すべての ICE transport の最後の candidate の後に 1 回だけ出す（`null` に `sdpMid` は無く、相手は全 m-line の終わりと受け取るため）。集約 gathering の完了時は W3C "update the ICE gathering state" と同じ順にする。
  1. その gathering の 701（URL ごとに 1 回）
  2. `icegatheringstatechange`（`iceGatheringStateChange` / `onicegatheringstatechange` / listener）
  3. `null`（`onIceCandidate` / `onicecandidate` / listener。このとき `iceGatheringState` は `"complete"`）

  状態変化の handler が接続を閉じた場合は `null` を出さない。各 m-line の `a=end-of-candidates` は、その transport の終了時に SDP に入る。
- **gathering 中に増えた transport**：`setLocalDescription()` の resolve 後、gathering の終了前に `addTransceiver()` / `addTrack()` / `createDataChannel()` で増えた transport（BUNDLE していない場合）は、次の description まで gathering しない（`"new"` のまま）。end-of-candidates はこの transport を待たない。条件は「集約 `iceGatheringState` が `"gathering"` でない（`"complete"` か、W3C の集約で `"new"`）こと、かつ告知中の pending-only transport が gathering していないこと」（`everyGatheringEnded`）。集約状態が `"gathering"` から `"new"` に移ったときも、状態変化の後に保留中の `null` を出す。
- **ICE restart**：restart（`restartIce()` / `createOffer({ iceRestart: true })` / remote restart）が gatherer を `"new"` に戻すとき、保留中の `null` は出さずに捨てる（置き換わる世代の終わりは告知しない）。restart の gathering は自分の `null` を最後に 1 回出す。集約状態の購読は transport の `gatheringstatechange` より先に走るので、`RTCIceTransport.restart()` が gatherer を戻す前に出す内部 event `onGatheringReset` で捨てる（restart は transport を順に戻すため、gathering 中の transport が先でも後でも成り立つ）。
- **状態変化の handler**：`iceGatheringStateChange` / `onicegatheringstatechange` / listener はそれぞれ隔離して呼ぶ（例外はログに出す）。例外を投げる handler があっても、他の handler と `null` は出る。
- **閉じた transport**：他の socket の srflx を待つ段階で閉じた（停止、rollback での破棄）transport の gatherer は `"complete"` に進む（`null` は出さない）。保留中の `null` はそれをきっかけに再評価される。
- **`"blocking"`**：従来の順序を変えない。transport ごとに `null` を出し、すべて `setLocalDescription()` の resolve 前、状態変化より前に出す。
- **混在モード**：`setConfiguration()` で切り替えた後の `"blocking"` の transport が先に終わっても、`"standard"` の gathering がまだ trickle している間は `null` を保留し、最後の candidate の後に 1 回だけ出す。各 transport の後着 candidate と end-of-candidates は、その transport の gathering を始めた呼び出しのモードに従う（`gatheringModes`）。
- **新しい BUNDLE owner（pending-only transport）**
  - answer で commit されるまで、集約 `iceGatheringState` と PC の transport 一覧に入らない。
  - description が告知する（`markTrickling`）までの `icecandidateerror` / `onIceGatheringError` / `onIceServerReached` は保留し、`"standard"` は告知時に再生する。`"blocking"` は従来どおり破棄する。世代が置き換わった event と close 後の event は再生しない。
  - 701 は、その gathering の終了時（集約より後に終わる場合は end-of-candidates の直前）か、集約の終了後に保留を再生したときに判定する。どの handler からも `iceGatheringState` は `"gathering"` に見える。
  - 告知済み、またはこれから告知する pending-only transport が gathering している間、`null` を保留する。
  - 集約 `iceGatheringState` に入らないため、再ネゴの offer で新しい owner が gathering している間も状態は `"complete"` のままで、状態変化の event も出ない。非 trickle の peer の待ち方は `iceGatheringState` ではなく end-of-candidates の `null` を待つ方法として文書化する（README、changelog の Migration、`docs/polyfill/guide.md`、`PeerConfig.iceGatheringCompletion` の JSDoc）。
- **gathering のモード**：SLD の外で始まる gathering（`createAnswer()` の新しい BUNDLE owner、commit された ICE restart の再収集）は、直前の SLD のモードを使う。まだ gathering 中の transport を告知する SLD は、その SLD のモードを与える（残りの候補はその description が伝えるため）。
- **701 判定の記録**：閉じた transport は `gatheringServerOutcomes` / `judgedServerOutcomes` から閉じた時点で外す（leak metric `gathering.closedTransportOutcomes`、`STABLE_ZERO_METRICS`）。
- **lifecycle**：rollback / ICE restart / close が gathering 中に起きても、置き換わった世代の candidate / `null` / 701 を出さない。新しい `localDescription` に古い世代の candidate を入れない。TURN allocation と socket を leak しない。

### 2.4 ICE 層（`packages/ice`）

- check list の枯渇判定：`connect()` が gathering 中に始まっても、全 pair が失敗し、両側とも candidate を足せなくなったら check list は失敗する。判定は local candidate の終了（primary の完了、他の socket の srflx の完了、例外）と、相手の end-of-candidates の受信のどちらでも行う（`concludeCheckListIfExhausted`）。
- 失敗の猶予（RFC 8863 の PAC timer の役割。RFC 8863 は check の transaction timeout と同じ値、既定値で 39.5 s を推奨するが、既定は既存の `incomingCheckTimeout` の 30 s のままにする）：枯渇しても、`connect()` の開始から `incomingCheckTimeout`（既定 30 s、`PeerConfig.iceIncomingCheckTimeout`、0 は即失敗）が過ぎるまでは reject しない（`failureGraceSeconds`）。その間に届く相手の check（既知のアドレスからの FAILED pair への triggered check、新しい peer-reflexive pair）で接続できる。猶予が過ぎた時点でまだ枯渇していれば reject する（"ICE negotiation failed"）。triggered check が進行中なら、その結果を待つ。develop は枯渇しても無期限に待っていたため、answer の到着が check の timeout（約 1.55 s）より遅い相手とも接続できた。この挙動を猶予の間は保つ。
- 失敗は pair が加わるたびに進む `checkListEpoch` に結び付ける。失敗の後に新しい pair（相手の check による peer-reflexive を含む）ができたら、その失敗は古いものとして扱い、その pair を check する。猶予の終了時には、epoch が同じで、いまも枯渇していることを確かめてから reject する（`checkListFailedForGood` / `checkListExhausted`）。
- `waitForLocalCandidatesEnd()` は ICE restart / close で settle し、待ちの登録を残さない。
- host 段階の待ち（`Connection.waitForHostCandidates()`、`candidatePromises()` の `host`）は持たない。

### 2.5 WPT runner（WPT 専用、AGENTS.md Do 5）

- `browserConfig.ts` は `compatibility: "standard"` を使い、`iceGatheringCompletion` を上書きしない。
- `runner.ts` の wrapper は、resolve 前に出る `icecandidate`（`"blocking"`、告知時に出る新しい BUNDLE owner や restart の候補）を resolve 後まで遅らせる。同じ列で `icegatheringstatechange`（`onicegatheringstatechange` を含む）も遅らせ、candidate → `"complete"` → `null` の順を保つ。listener は `emitIsolated` で呼ばれる（例外を隔離する）ため、wrapper は `emit` と `emitIsolated` の両方で遅らせる（`emitIsolated` を素通りさせると `RTCPeerConnection-addIceCandidate-connectionSetup.html` が TIMEOUT になる）。

### 2.6 blocking に依存するテスト / サンプル

- WPT 以外の既存のサンプルコードとテストコードで、`"standard"` の接続（preset / polyfill）が blocking の挙動に依存している箇所には、`iceGatheringCompletion: "blocking"` を明示する。依存とは、resolve 時点で SDP に全 candidate が入っていることや、resolve 前の candidate event を前提にすることを指す。
  - `tests/negotiation/harness/descriptionBehaviorUtils.ts` の `CONFIGURATIONS`（offer munging / track event order。trickle せずに description を交換する）
  - `tests/nonstandard/polyfillTestUtils.ts` の `arrangePolyfilledProducer`（polyfill の acceptance）
- 変更しないもの
  - `installPolyfill` を使う examples のうち、接続を core の `RTCPeerConnection`（既定 `"blocking"`）で作るもの（`examples/mediachannel/red/send.ts`、`sendonly/*`、`examples/save_to_disk/rtp.ts`、`examples/interop/client.ts`、`examples/untested/*`）は影響しない。
- `examples/mediachannel/remote_player/server.ts` は polyfill のグローバル `RTCPeerConnection` で接続を作り、trickle せずに offer を送るので、`installPolyfill({ peerConnectionConfig: { iceGatheringCompletion: "blocking" } })` を指定する（develop と同じく candidate 入りの offer を送る）。examples でグローバルの `RTCPeerConnection` を使うのはこのファイルだけ（2026-12-08 に確認）。
- 非 trickle の待ち方（README の Trickle ICE 節）：`localDescription` の BUNDLE tag と BUNDLE 外の m-line（rejected を除く）がすべて `a=end-of-candidates` を持つまで、`icecandidate` ごとに確かめる。最初の offer / answer、gathering を始めない再ネゴ、新しい BUNDLE owner のどれでも settle する（`null` だけを待つと gathering を始めない再ネゴで止まる）。
  - `tests/interop/develop` は trickle しているので変えない。
- `examples/ice/trickle/offer.ts` は `"standard"` を使う。`answer.html` は最初から 1 つの `onmessage` で受け、`setRemoteDescription(offer)` が解決するまで届いた candidate を溜めてから `addIceCandidate()` する。

### 2.7 ドキュメント

- `IceOptions.incomingCheckTimeout`：Node の timer の上限（2^31−1 ms）を超える値や `Infinity` でも、猶予と空の check list の待ちは timer を分割して待つ（即失敗しない）。
- `peerConfig.ts`（`iceGatheringCompletion`、`iceStunGatherTimeout`、`iceTurnConnectTimeout`、`iceIncomingCheckTimeout`、`compatibility`）と `IceOptions.incomingCheckTimeout`と `compatibilityOptions.ts` の JSDoc
- `packages/webrtc/README.md`：Trickle ICE 節（送信側のサンプル、受信側が早く届いた candidate を溜める必要、非 trickle の peer は `"blocking"` を使うか end-of-candidates の `null` を待つこと。新しい BUNDLE owner があると `iceGatheringState` の `"complete"` では足りないこと）と Compatibility options 表
- `docs/polyfill/guide.md`（既定の表と、従来の挙動に戻す方法）、`docs/browser-api-compatibility.md`、`packages/webrtc/AGENTS.md`、`browserConfig.ts`
- `changelog.md`：🚀 Features に `iceGatheringCompletion`、🔄 Behavior changes に polyfill / preset 利用者への影響と移行方法（`iceGatheringCompletion: "blocking"` を指定する、または end-of-candidates の `null` を待ってから送る）、🐛 Bug Fixes に ICE 層の check list 枯渇（`incomingCheckTimeout` の猶予の後に失敗する）、🧪 Testing & tooling に leak P3 の判定
- `npm run doc` で `doc/` と `packages/*/doc` を再生成する。
- リリース時のバージョン（patch / minor）は、polyfill 利用者への影響を踏まえてリリース時に決める（AGENTS.md Do 13）。このチケットではバージョンを上げない。

## 3. 制約・注意点

- 既定（`"blocking"`）の event 順序、resolve 時点の SDP（全 candidate と `a=end-of-candidates`）、タイミングは変えない。
- 状態（Promise、フラグ、保留した event）は transport / manager / PC のフィールドに置き、module scope に置かない（`moduleState.test.ts`）。monkey-patch しない。
- `enum` を使わず、`as const` オブジェクトと union 型にする（erasable syntax）。
- multi-NIC / default-route 系のテストは `node:os` と `getDefaultRouteAddresses` を mock して決定的にする。

## 4. 追加要件：leak P3 の heap 判定を「保持されるヒープ」と「コード領域」に分ける（テスト側の変更だけ）

### 背景

- `pbt:deep --baseline` で、leak P3 heap seed 4（seed 2 も同じ構造）が confirmed になった。HEAD でも develop でも、heapUsed の傾き（17.35 / 17.19 KiB/cycle）が閾値 16 を超えていた。
- 内訳は、コード領域（`code_space`、`code_large_object_space`、`trusted_space`、`trusted_large_object_space`）が 13.48 / 13.32 KiB/cycle で、それ以外は 3.90 / 3.89 KiB/cycle だった。コード領域の傾きは 25 → 12 → 8 KiB/cycle と減るので、V8 の最適化コンパイルの立ち上がりであり、リークではない（JIT を止めると両側とも約 2.6 KiB/cycle で合格する）。

### 要件

- `tests/memleak/heapUtils.ts`
  - `sampleMemory()` に `retainedHeapUsed`（コード領域以外）と `codeHeapUsed`（コード領域）を足す。領域名は定数 `CODE_HEAP_SPACES` にまとめる。
  - 想定した領域名が 1 つも見つからないときは、スキップせずに失敗させる。
  - `detectLeak` は対象の指標を options で指定できるようにする。既定は heapUsed のままにする（`npm run memleak` の既定の判定は変えない）。
- P3 は次の 3 つで判定し、どの失敗にも `STATISTICAL_FAILURE_MARKER` を付ける。
  - (a) `retainedHeapUsed`：今と同じ `detectLeak`（同じ閾値・warmup・margin）
  - (b) `codeHeapUsed`：後半 1/3 の傾きが 16 KiB/cycle 以下
  - (c) `heapUsed`：後半 1/3 の傾きが 16 KiB/cycle 以下（`detectTailGrowth`。(a) と (b) にまたがるリークを検出する）
- `suites.ts` の `HEAP_VERDICT` / `heapVerdictExcess` は (a)〜(c) のどれでも読み、超過量を比較できる数値で返す。読めない形は NaN（confirmed）にする。
- 変えてはいけないもの：閾値（16 KiB/cycle）、warmup、marginRatio 0.3、cycle 数、`deep.ts` の `sameFailure`。既知の失敗リストは作らない。P3 から heap 全体の判定を外さない。機能本体を JIT コード量に合わせて書き換えない。
- 測定の根拠を leak テストの JSDoc と `packages/pbt/README.md` に、変更の意図を `changelog.md` に書く。
- `leakFootprint` に `negotiation.trickling` と `negotiation.heldGatheringEvents` を足し、`STABLE_ZERO_METRICS` に入れる（commit と rollback で解放されるため）。`"standard"` で BUNDLE の分割・統合と両側の rollback を繰り返す固定 cycle（P2）"a standard-mode BUNDLE split releases what it announced and held" を置く。

## 5. 完了条件

### テスト（Arrange / Act / Assert、Act / Assert に日本語コメント、共通の Arrange は 1 ファイルの utility にまとめる）

`packages/webrtc/tests/transport/iceGatheringCompletion.test.ts`（共通の準備は `iceGatheringCompletionUtils.ts`）で次を確かめる。

1. **遅い / 応答しない STUN・TURN**："resolves before any candidate while the TURN allocation and STUN query hang"。server を待たずに candidate 0 個で resolve し、`"gathering"` から `"complete"` になる。
2. **trickle と SDP**：
   - "trickled candidates are added to localDescription"
   - "without servers the host candidate and end-of-candidates follow the resolve"
   - "relay-only policy: resolves with no candidate"
3. **late relay で接続**："relay-only %s: connects once its relay candidate trickles"
4. **blocking の回帰**：
   - "%s: the description is complete when it resolves"（既定と、`"blocking"` を明示した場合）
   - "blocking keeps one end-of-candidates per transport, all before it resolves"
   - `iceGatheringMultiNic.test.ts`、`iceGatheringError.test.ts`、`iceCandidateError.test.ts` が変更なしで通る。
5. **設定**：
   - "a change applies from the next setLocalDescription()"
   - "a change during setLocalDescription() does not affect it"
   - "a change queued behind a pending setLocalDescription() does not affect the queued call"
   - "blocking after a standard setLocalDescription() waits for the gathering still running"
   - "an invalid value %j is a TypeError"（`"background"` を含む。`tests/pbt/gatheringConfig` の `fixed:` へ移動）
   - "compatibility: standard sets standard unless iceGatheringCompletion is given"
   - `tests/integrate/compatibilityOptions.test.ts` の compatibility option の一覧
6. **operations chain**："the next operations do not wait for the gathering that trickles"
7. **エラー**：検証エラーの reject、TURN 認証失敗、名前解決の失敗、gathering の失敗（非同期と同期の throw）が event で届き、reject しない。
8. **lifecycle matrix**："%s %s on the %s"。{close, rollback, ICE restart} × {host candidate の前, TURN 待ち} × {offerer, answerer} で、古い世代の event が出ないこと、leak しないこと、SLD の Promise が settle することを確かめる。
9. **end-of-candidates の順序**：
   - "with two transports end-of-candidates comes once, after the last candidate"
   - "a blocking transport that ends first does not end the candidates of a standard gathering"
   - "the 701s of the gathering come before its end-of-candidates"
   - "a new BUNDLE owner that gathers longer than the others ends the candidates once"
   - "the state change comes before the end-of-candidates on every surface"
   - "iceGatheringState stays complete while a new BUNDLE owner gathers; its end-of-candidates marks the end"
   - "%s while it gathers: end-of-candidates still comes once"（`tests/pbt/gatheringEnd` の `fixed:` へ移動。`addTransceiver` / `createDataChannel` / `addTrack`。修正前は `null` が出ずに失敗することを確かめた）
   - "a transport closed while its other sockets still gather ends its gathering"
   - "%s with an end-of-candidates held: the replaced gathering announces none"（`tests/pbt/gatheringEnd` の `fixed:` へ移動。`createOffer({ iceRestart: true })` / `restartIce()`。修正前は restart で `null` が出て失敗する）
   - "a state-change handler that throws does not lose the end-of-candidates"
   - "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner"
   - "the server outcomes the 701 judgment keeps hold no closed transport"
   - property `tests/pbt/gatheringEnd/gatheringEndProperty.test.ts`（`pbt:deep` の suite `gatheringEnd`）：gathering 中の追加・SLD・rollback・ICE restart・待ちの列で、E1（最後の候補の後に `null` が 1 回）、E2（`null` は状態変化の後）、E3（`null` の後に次の gathering まで候補も `null` も出ない）、E4（`createOffer({ iceRestart: true })` から次の gathering までに `null` が出ない。restart 修正を外すと 100 seed 中 1 seed が失敗する）。修正前のコードでは 20 seed 中 3 seed が失敗した。
10. **新しい BUNDLE owner**：
    - "a new BUNDLE owner transport trickles"
    - "%s: the events it had before its offer was applied are reported: %s"
    - "a server it does not reach after the offer announced it fires one 701 at the end of the gathering"
    - "a 701 held until the offer announced it fires then, after the gathering ended"
11. **ICE 層**（`packages/ice/tests/ice/check-list-before-candidates-end.test.ts`。共通の Arrange は `packages/ice/tests/utils.ts`）：
    - gathering 中に全 pair が失敗した後、relay なしで gathering が終わると、猶予の後に reject する。
    - 相手の end-of-candidates が全 pair の失敗の後に届いても、猶予の後に reject する。
    - "a late check from the peer recovers a check list whose every pair failed"（`packages/ice/tests/pbt/checkListGrace` の `fixed:` へ移動）：相手が check を捨てている間に全 pair が失敗しても、猶予の間に相手が check を始めれば（既知の pair と同じアドレス）接続する。猶予 0 では失敗することを確かめた。
    - "a grace of %s longer than a Node timer does not end at once"（30 日 / `Infinity`。分割前のコードでは失敗する）
    - "connect() rejects once the grace ends when the peer never checks"（同じく `fixed:` へ移動）：猶予（3 秒）より前には reject せず、過ぎたら reject して `failed` になる。
    - 失敗の後の peer-reflexive pair で接続する（full agent / ICE-lite）。
    - `waitForLocalCandidatesEnd()` が restart で settle し、登録を残さない。"repeated waits in one generation leave no registration behind" は pending の `localCandidatesEndPromise` を差し込んで実際に登録させる（cleanup を外すと失敗することを確かめた）。
12. **leak P3**：`heapVerdict.test.ts`。領域名が見つからないときは失敗する。合成したサンプル列で (a)〜(c) が失敗と合格を判定する。検出力は一時的な注入で確かめ、確認後に戻す。合成した系列の判定は property `packages/webrtc/tests/pbt/heapVerdict` でも確かめる（5.6）。

### 検証コマンド

- `cd packages/ice && npm test`、`cd packages/webrtc && npm test`
- `npm run type`、`npm run build` の後に `npm run test:small`（import-test の型検査を含む）
- `npm run doc` → `npm run doc:check`
- `npm run wpt`（baseline から後退しないこと。WPT は `"standard"` のまま）
- `npm run pbt:deep -- --baseline <develop worktree>` を全 suite で実行し、confirmed 0。develop でも同じく失敗する seed は、seed ごとに develop での結果を書く。
- `npm run e2e`、`npm run examples:e2e`、Firefox の E2E（今の実装で取った記録をコミット対象に含める。`"background"` 方式のころの `-dirty` の記録は使わない）
- 変更したファイルの format（`npm run format` は関係のないファイルも書き換えるので、変更したファイルだけに biome を当てる）

## 5.5 受け入れテスト

`packages/webrtc/tests/iceGatheringCompletion/acceptance.test.ts`（148 行、約 4 秒、10 回連続で合格）。目的を次の 1 文にした。

- `"standard"`（明示、または `compatibility: "standard"`）：遅い・応答しない STUN / TURN があっても `setLocalDescription()` はすぐ resolve し、candidate はすべて resolve 後に trickle されて `localDescription` にも入り、`null` が最後に 1 回出る。相手は遅れて trickle された relay で接続し、データが届く。
- `"blocking"`（既定）：従来どおり gathering を待って resolve し、description は完成している。

検出力（`src` を 1 か所ずつ書き換えて対象ファイルだけを実行し、元に戻した）：

| 壊した箇所 | 落ちた件 |
| --- | --- |
| `applyLocalDescription` の gathering を `"standard"` でも `"complete"` まで待つ | standard 2 件、relay-only の 1 件 |
| `compatibility: "standard"` が `iceGatheringCompletion` を設定しない | `(compatibility: standard)` |
| trickle した candidate を `localDescription` に入れない（surface the candidate） | standard 2 件（通知の時点の `localDescription` で検出） |
| end-of-candidates の `null` を出さない | standard 2 件 |
| 既定を `"standard"` にする | `(blocking, the default)` |
| 遅れて集まった local candidate を pairing しない（`pairLocalProtocol`） | relay-only の 1 件 |

最初の版は、2 か所を検出できなかった。SLD の待ちを壊した書き換えは、再ネゴの経路（`stageLocalOffer`）に当たっていた。また `localDescription` は end-of-candidates の時点で作り直されるため、最後の SDP だけを見ていた。後者に対しては、通知の時点で candidate が `localDescription` に入っていること（W3C）を確かめる Assert に直した。修正前のリビジョン（develop）での実行は、develop の worktree を用意できない（submodule の更新が制限されている）ため行っていない。develop にはこのオプションがなく、SLD は TURN を待つので、standard の件は失敗する。

## 5.6 property テストへの置き換え

このチケットで足したテストのうち、「任意の入力で成り立つ」主張を property にした。元の具体例は `fixed:` の件として property のファイルに残した。

| property | 主張 | 置き換えた個別テスト |
| --- | --- | --- |
| `packages/webrtc/tests/pbt/gatheringConfig`（純粋、200 seed） | 不正な値だけが constructor / `setConfiguration()` で `TypeError`。mode は明示した値、preset、未指定（現在の値を保つ）の規則で決まる | "an invalid value %j is a TypeError" |
| `packages/webrtc/tests/pbt/heapVerdict`（純粋、300 seed） | (b)(c) は後半 1/3 の傾きで判定し、(c) は保持とコードに分かれたリークを見つける。(a) はコード領域に左右されない。24 cycle 未満は判定できない | `heapVerdict.test.ts` の "(b) on $name"、"(b) cannot judge too few cycles"、"(a), (b) and (c) on $name" |
| `packages/ice/tests/pbt/checkListGrace`（実時間、6 seed） | 猶予の内に相手が check を始めれば接続し、猶予の後か始めなければ、猶予の後に失敗する | "a late check from the peer recovers a check list whose every pair failed"、"connect() rejects once the grace ends when the peer never checks" |
| `packages/webrtc/tests/pbt/gatheringEnd`（E5 を追加） | 最後が SLD で gathering が終わっていれば、README の非 trickle 判定で description は完成している | "%s while it gathers: end-of-candidates still comes once"、"%s with an end-of-candidates held: the replaced gathering announces none"（`fixed:` として移動） |

heapVerdict の property は、`detectTailGrowth` が短い系列で線形の傾きを低く読むことを見つけた。5 点の移動中央値が末端を平らにするためで、17 KiB/cycle が 24 cycle では 13.2、200 cycle では 16.93 になる。P3 は 200 cycle に固定しているので判定への影響は 0.5 % 未満で、判定ロジックは変えていない（4 章：閾値・cycle 数は変えない）。property は 150〜300 cycle に限り、閾値から 1 KiB/cycle 以上離れた傾きを使う。

個別テストのまま残したもの：
- lifecycle matrix、701 の順序、新しい BUNDLE owner、README の待ち方（再ネゴ・新しい owner を含む具体的な手順）。2 つの peer と BUNDLE の分割が必要で、AGENTS.md の「timing、concurrency、special environments と concrete ICE / BUNDLE の値は individual tests」に当たる。
- ICE 層のうち、gathering 中の枯渇、相手の end-of-candidates の後の枯渇、peer-reflexive による回復、timer の上限（30 日 / `Infinity`）、`waitForLocalCandidatesEnd()` の登録。いずれも特定の境界値か、特定の状態の組み合わせを確かめるテストのため。

検証（2026-12-10、HEAD `94028c704` に未コミットの変更を当てた作業ツリー、CI キュー）：`npm run type`、`npm run build`、`npm run test:small`（webrtc 5662 件、受け入れテストと新しい property を含む）が合格。`pbt:deep` は webrtc の `gatheringEnd` / `gatheringConfig` / `heapVerdict` が各 300 seed、ice の `checkListGrace` が 60 seed で、すべて失敗 0。`src` の変更はテストへのリンクのコメントだけで、`npm run doc` の再生成結果は 2 回とも同じ。

各 property は、実装を壊すと失敗することを確かめた：

| property | 壊した箇所 | 結果 |
| --- | --- | --- |
| gatheringConfig | `"background"` を有効な値に加える | 20 件失敗 |
| heapVerdict | 判定がすべて heapUsed を読む | 131 件失敗 |
| heapVerdict | (c) が codeHeapUsed を読む | 97 件失敗 |
| checkListGrace | 猶予を 0 にする | 9 件すべて失敗 |

## 5.7 コードコメントのテストへの置き換え（2026-12-10）

このチケットで足した `src` / `tools` のコメント（JSDoc を含む）は 483 行から 156 行に減った。残りのうち 79 行はテストへのリンク（`tests/... "タイトル"`。`packages/webrtc/tests/sourceTestLinks.test.ts` が実在を確かめる）。それ以外は JSDoc の区切りと、公開 API の短い説明（`PeerConfig.iceGatheringCompletion` などの詳しい挙動は README の Trickle ICE 節に任せた）。test helper、examples、`tests/pbt/suites.ts` のコメントも、名前と README で足りるものを削った。

対応するテストがなかった主張には、テストを足した。いずれも、実装を壊すと失敗することを確かめた。

| 追加したテスト | 主張 | 壊した箇所 |
| --- | --- | --- |
| "a state-change handler that closes the connection fires no end-of-candidates" | 状態変化の handler が接続を閉じたら `null` を出さない | `!this.isClosed` を外す |
| "gather() until start resolves once the gathering started and never rejects" | start は始まった時点で resolve し、失敗は gathering-failed で届く | start も完了を待つ |
| "gather() until complete joins a gathering a start call began" | complete は start が始めた gathering の終わりを待つ | 合流をやめる |
| "gather() until complete rejects when the gathering it starts fails" | 自分で始めた complete は失敗で reject する | — |
| "gather() on a gathering that already ended resolves at once" | 終わった gathering をやり直さない | 状態の確認を外す |
| `packages/ice` "a triggered check still running when the grace ends is waited for" | 猶予の終わりに進行中の triggered check があれば、その結果を待つ | 猶予の終わりで無条件に失敗する |
| "a rollback and a commit release what a standard offer announced for a new BUNDLE owner" | rollback と commit で `trickling` / `heldGatheringEvents` が空になる（leak の scene はテンプレートのタイトルのため、リンクできる個別テストを置いた） | snapshot の復元で `trickling` を戻さない |
| examples e2e `remotePlayer.test.ts` の Assert | `remote_player/server.ts` の offer は candidate を含む（`"blocking"` でも他の interface の srflx が残ると `a=end-of-candidates` は付かないので、それは確かめない） | — |

検証（HEAD `21f19f750` に未コミットの変更を当てた作業ツリー、CI キュー）：`npm run type`、`npm run build` は成功。`packages/webrtc` の `npm test`（5668 件、`sourceTestLinks.test.ts` を含む）、`packages/ice` の `npm test`（3346 件）、`npm run examples:e2e`（72 件）が合格した。`pbt:deep` の `gatheringEnd` / `gatheringConfig`（各 300 seed）と `npm run wpt`（REGRESSION 0）は、この修正の 1 回目の実行で合格している。

使われていなかった処理を 1 つ外した。SLD が gathering 中の transport を告知するときにモードを上書きする処理で、上書きする値はいつも同じだった（新しい owner は同じ SLD の中で集め始め、`createAnswer()` の owner は告知の前に集め終わるため）。

## 6. 現在の状態（2026-12-08）

### 実装済み

- 2 章の仕様と 4 章の leak P3 の判定。`"background"`（host candidate を待って resolve）と ICE 層の host 段階の待ちは、未リリースのまま削除した。
- CI 対応（`bac3652a2`）：offer munging の preset 版と polyfill acceptance のテストに、`PEER_CONNECTION_TEST_TIMEOUT_MS`（15 s）を付けた。接続ヘルパーの最大待機 10 s を CI の負荷で超えないようにするため。
- 2026-12-08 のレビュー対応：
  - check list の枯渇後に `incomingCheckTimeout` の猶予を入れた（2.4）。
  - 新しい BUNDLE owner がある再ネゴで `iceGatheringState` の `"complete"` を待つ方法が成り立たないため、非 trickle の待ち方を end-of-candidates の `null` に改め、その挙動をテストで固定した（2.3）。
  - `PeerConfig.iceGatheringCompletion` の JSDoc の 701 の記述を実装に合わせた。
  - Firefox の記録：`"background"` 方式のころの `-dirty` の記録 4 件を消し、develop の記録 4 件（`20261116T*`）を戻して、今の実装の記録を 1 件（`20261208T003730Z-3dbcd5857-dirty.json`）加えた。

- 2026-12-08（2 回目）のレビュー対応：
  - gathering 中に増えた transport が end-of-candidates を止める問題を直した（2.3）。
  - 他の socket の srflx を待つ段階で閉じた transport の gatherer を `"complete"` に進めた。
  - SLD が告知する gathering 中の transport にその SLD のモードを与えた。
  - 701 判定の記録から閉じた transport を外し、leak metric を足した。
  - RFC 8863 の記述（推奨 39.5 s、既定は 30 s のまま）を直した。
  - 空振りしていた "repeated waits in one generation leave no registration behind" を直した。
  - blocking の `null` の但し書き、harness のコメントを直した。
  - property `gatheringEnd` を足した。
  - Firefox の記録は今回の実装で取り直した（`20261208T021329Z-26a167fbe-dirty.json`）。

- 2026-12-08（3 回目）のレビュー対応：
  - ICE restart で置き換わる世代の `null` を出さないようにした（`onGatheringReset`）。
  - `examples/mediachannel/remote_player/server.ts` に `"blocking"` を指定した。
  - 状態変化の handler を隔離した。WPT wrapper も `emitIsolated` を遅らせる。
  - 非 trickle の待ち方を、必ず settle する SDP 判定にした（README、changelog、guide、JSDoc）。
  - `incomingCheckTimeout` の timer を分割した。
  - ICE テストの共通 Arrange を `packages/ice/tests/utils.ts` へ移した。
  - property `gatheringEnd` に restart と E4 を足した。
  - Firefox の記録は今回の実装で取り直した（`20261208T040618Z-d617d0e69-dirty.json`）。

### 検証結果（HEAD `d617d0e69` に未コミットの変更を当てた作業ツリー、2026-12-08、CI キューで実行）

- `npm run type`、`npm run build` は成功。`npm run test:small` は全 workspace で合格（webrtc 4341 件、import-test の型検査を含む）。
- `npm run wpt`：PASS 641、REGRESSION 0。
- `npm run e2e`：Chrome 77 件と 31 件がすべて合格。
- Firefox E2E（`firefox:ci`）：68 件合格、失敗 0、skip 9（Firefox で除外しているテスト）。
- `npm run examples:e2e`：71 件すべて合格。
- `npm run pbt:deep`（webrtc の既定 suite：leak 655、fuzz 306、model 375、scenario 2163、gatheringEnd 300。ice の全 suite）：失敗 0。failure がないため baseline との比較は不要だった（develop の worktree は submodule の更新が制限されていて準備できない）。dtls / rtp / sctp は今回の変更の対象外で、同日 1 回目の実行で失敗 0。
- `npm run doc` で再生成した（コミットすれば `doc:check` は通る）。

### 未実施

- `integration/werift-mediasoup-interop`：`node_modules` がないため実行していない。mediasoup は ICE-lite で、client の candidate を signaling で受け取らないので、影響はないと見ている。

## 参考

- Downstream：https://github.com/badman99dev/sansadshowdown-bot/commit/7fff388c2001a3514375d2429b2e39bdfd88a3ab
- Source：
  - `packages/webrtc/src/peerConnection.ts`（`setLocalDescription` / `endOfCandidates` / `createDtlsTransport` の candidate 購読）
  - `packages/webrtc/src/api/peerConfig.ts`、`packages/webrtc/src/api/compatibilityOptions.ts`
  - `packages/webrtc/src/secureTransportManager.ts`、`packages/webrtc/src/transport/ice.ts`、`packages/webrtc/src/negotiation/bundleTopology.ts`、`packages/webrtc/src/negotiationTransaction.ts`
  - `packages/ice/src/ice.ts`
  - `packages/webrtc/tools/wpt-runner/runner.ts`、`packages/webrtc/tools/wpt-runner/browserConfig.ts`
- 先行対応：#215（closed）、#717 / PR #765（late TURN pairing）、PR #670（`iceStunGatherTimeout`）、PR #703（`iceTurnConnectTimeout`）
- 仕様：W3C webrtc-pc §4.4.1.6 "set the session description"（SLD は gathering を待たない）、"surface the candidate"、"update the ICE gathering state"、RFC 8838（Trickle ICE）、RFC 8840（SIP 以外での end-of-candidates の signaling）、RFC 8445 §6.1.2.1 / §8.1.2（check list の Failed）
