---
ide:
  viewer: review-document
  version: 1
  title: "iceGatheringCompletion background のレビュー解説"
  dock: right
  baseCommit: 0d1e4fcbd212bdfcdf7af0e37762686a380139aa
---
# `iceGatheringCompletion: "background"` のレビュー解説

> 対象: ticket `1c42e213`（headCommit `0d1e4fcbd`、reviewIteration 1 の再レビュー承認時点）。develop との merge 済みの状態を対象にしています。

> **2026-12-06 追記（この解説は古い）**：追加要件で `"background"` は廃止され、W3C / IETF に従う `"standard"`（candidate を 1 つも待たずに resolve し、host も含めて全 candidate を trickle する）に置き換わりました。`iceGatheringCompletion` は compatibility option になり、`compatibility: "standard"`（`werift/polyfill` の既定）で `"standard"` になります。`Connection.waitForHostCandidates()` と `gather({ until: "host" })` は削除されました。現在の仕様はチケットの 8 章と `peerConfig.ts` の JSDoc を参照してください。

## 1. 概要

`PeerConfig` に `iceGatheringCompletion: "blocking" | "background"` を追加しました。既定は `"blocking"` で、従来の挙動は変えません。`"background"` では、`setLocalDescription()` が description の適用と host candidate の出揃いだけを待って resolve します。TURN allocation と STUN の問い合わせは resolve の後も続き、srflx / relay candidate は `onicecandidate` で trickle され、最後に end-of-candidates の `null` が 1 回出ます。

背景は、遅い・応答しない STUN / TURN が `setLocalDescription()` を 13〜25 秒止めていた問題です。downstream は timeout を縮め、`await` をやめて回避していました。それでは検証エラーが隠れ、後から届く TURN の candidate を捨ててしまいます。本変更は「適用完了を await でき、失敗も受け取れる」明示的な opt-in を足します。

同じ ticket に、leak テスト P3 の heap 判定を「保持されるヒープ」と「コード領域」に分ける変更（テスト側のみ）も含まれます。

## 2. 修正前と修正後の流れ

<div style="font-family:sans-serif;font-size:13px;line-height:1.5">
<svg viewBox="0 0 760 300" width="100%" role="img" aria-label="blocking と background の setLocalDescription の流れ">
  <style>
    .t{font:12px sans-serif;fill:#222}
    .h{font:bold 13px sans-serif;fill:#222}
    .b{fill:#f1f3f5;stroke:#adb5bd}
    .bad{fill:#ffe3e3;stroke:#e03131}
    .ok{fill:#d3f9d8;stroke:#2f9e44}
    .a{stroke:#868e96;stroke-width:1.5;fill:none}
  </style>
  <text class="h" x="10" y="20">Before / "blocking"（既定。変更なし）</text>
  <rect class="b" x="10" y="30" width="130" height="40" rx="4"/><text class="t" x="20" y="54">適用 markDescriptionApplied</text>
  <rect class="b" x="170" y="30" width="130" height="40" rx="4"/><text class="t" x="185" y="54">host candidate</text>
  <rect class="bad" x="330" y="30" width="230" height="40" rx="4"/><text class="t" x="340" y="54">全 TURN + srflx の決着を待つ（13〜25 s）</text>
  <rect class="b" x="590" y="30" width="150" height="40" rx="4"/><text class="t" x="600" y="54">resolve（完全な SDP）</text>
  <path class="a" d="M140 50H170M300 50H330M560 50H590"/>
  <text class="h" x="10" y="130">After / "background"</text>
  <rect class="b" x="10" y="140" width="130" height="40" rx="4"/><text class="t" x="20" y="164">適用 markDescriptionApplied</text>
  <rect class="ok" x="170" y="140" width="130" height="40" rx="4"/><text class="t" x="185" y="164">host candidate</text>
  <rect class="ok" x="330" y="140" width="150" height="40" rx="4"/><text class="t" x="340" y="164">resolve（host のみ）</text>
  <path class="a" d="M140 160H170M300 160H330"/>
  <rect class="ok" x="330" y="205" width="410" height="40" rx="4"/><text class="t" x="340" y="229">srflx / relay を trickle → null 1 回 → "complete"</text>
  <path class="a" d="M405 180V205"/>
  <text class="t" x="10" y="275">赤: 修正前に resolve を止めていた待ち。緑: 修正後の経路。灰: 変更なし。</text>
</svg>
</div>

`"blocking"` は `gatherCandidates("complete")`、`"background"` は `gatherCandidates("host")` を `setLocalDescription()` の operation 内で await します（[packages/webrtc/src/peerConnection.ts:2099](review-file:packages/webrtc/src/peerConnection.ts:2099)）。残りの gathering は operation の外に出るので、次の `setRemoteDescription()` / `addIceCandidate()` / `createOffer()` は gathering を待ちません。

## 3. 主要変更

### ICE 層（`packages/ice`）

- [packages/ice/src/ice.ts:1406](review-file:packages/ice/src/ice.ts:1406) に `Connection.waitForHostCandidates()` を追加しました。現在の generation の host candidate が出揃った時点で resolve します。既存の `gatherCandidates()` の意味は変えていません。[packages/ice/src/iceBase.ts](review-diff:packages/ice/src/iceBase.ts) の `IceConnection` には optional メソッドとして足しています。
- host 段階は、設定した STUN / TURN への経路 probe（`getDefaultRouteAddresses`）を待ちます。Trickle で送った candidate の優先度は後から変えられず、multi-NIC の default route に高い優先度を付ける develop の仕様を保つためです。待つのはローカル処理だけで、ホスト名の解決は 1 秒で打ち切ります。
- check list の失敗判定を整理しました。`concludeCheckListIfExhausted`（[packages/ice/src/ice.ts:3089](review-file:packages/ice/src/ice.ts:3089)）が、local candidate の終了時と相手の end-of-candidates 受信時に check list の失敗を確定します。`checkListEpoch` と `checkListFailedForGood`（[packages/ice/src/ice.ts:3736](review-file:packages/ice/src/ice.ts:3736)）で、pair が増えたら古い失敗として扱います。これは develop からある「全 pair 失敗で `connect()` が終わらない」問題の修正で、background の初回接続で顕在化しやすくなっていたためです。変更の全体は [packages/ice/src/ice.ts](review-diff:packages/ice/src/ice.ts) です。

### webrtc 層

- 公開オプション: [packages/webrtc/src/api/peerConfig.ts:198](review-file:packages/webrtc/src/api/peerConfig.ts:198)。不正な値は `TypeError` です（[packages/webrtc/src/api/peerConfig.ts:1023](review-file:packages/webrtc/src/api/peerConfig.ts:1023)）。モードは各 `setLocalDescription()` の開始時に読みます（[packages/webrtc/src/peerConnection.ts:1612](review-file:packages/webrtc/src/peerConnection.ts:1612)）。
- `RTCIceTransport.gather({ until: "host" })`（[packages/webrtc/src/transport/ice.ts:747](review-file:packages/webrtc/src/transport/ice.ts:747)）と `SecureTransportManager.gatherCandidates(until)`（[packages/webrtc/src/secureTransportManager.ts:849](review-file:packages/webrtc/src/secureTransportManager.ts:849)）が、host 段階だけを待つ経路です。
- 後着 candidate の SDP への追記、end-of-candidates の `null` の 1 回化、701 の判定、後着 candidate が従うモード（`gatheringModes`）は [packages/webrtc/src/peerConnection.ts](review-diff:packages/webrtc/src/peerConnection.ts) にあります。
- 新しい BUNDLE owner transport が告知される前の gathering event は保留し、告知時に再生します（[packages/webrtc/src/negotiationTransaction.ts:647](review-file:packages/webrtc/src/negotiationTransaction.ts:647)）。保留分は commit / rollback で解放されます。`bundleTopology.stageLocalOffer()` は background で待ちません（[packages/webrtc/src/negotiation/bundleTopology.ts](review-diff:packages/webrtc/src/negotiation/bundleTopology.ts)）。`createAnswer()` 内の `preparePending()` は従来どおり gather します。

### `null` の順序と、混在する収集モードでの end-of-candidates

background の end-of-candidates は、701 → `icegatheringstatechange` → `null` の順で出ます（W3C の "update the ICE gathering state" と同じ）。状態変化の handler が接続を閉じた場合、`null` は出しません。`"blocking"` は transport ごとの `null` を状態変化より前に出す従来の順序のままです。回帰テストは [packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:1006](review-file:packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:1006) です。

最新コミット `0d1e4fcbd` の指摘対応です。background で開始した transport がまだ gathering 中に `setConfiguration()` で `"blocking"` へ切り替え、別の transport が先に収集を終えると、MID なしの `null`（全 m-line の終了）が後着の relay candidate より前に出ていました。相手が `null` 以降の candidate を無視すると、relay だけが到達可能な経路で接続できません。

[packages/webrtc/src/peerConnection.ts:1461](review-file:packages/webrtc/src/peerConnection.ts:1461) の `endOfCandidates()` は、終了した transport が blocking でも、`backgroundGatheringRunning()`（[packages/webrtc/src/peerConnection.ts:1503](review-file:packages/webrtc/src/peerConnection.ts:1503)）が真の間は `null` を保留します（`endOfCandidatesPending`）。変更の核は [packages/webrtc/src/peerConnection.ts](review-diff:packages/webrtc/src/peerConnection.ts) です。回帰テストは [packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:841](review-file:packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:841) です。MID 0 を保留 TURN の background、MID 1 をサーバーなしの blocking にし、MID 1 が先に完了しても `null` が出ないこと、TURN を通した後に relay、最後に `null` が 1 回だけ出ること、両 m-line に `a=end-of-candidates` が付くことを確認します。共有 Arrange の `clearIceServersOf` は [packages/webrtc/tests/transport/iceGatheringCompletionUtils.ts](review-diff:packages/webrtc/tests/transport/iceGatheringCompletionUtils.ts) にあります。

### ドキュメント・example

- [packages/webrtc/README.md](review-diff:packages/webrtc/README.md) に Trickle ICE の節、[changelog.md](review-diff:changelog.md) に Features、`npm run doc` で再生成した `doc/` を更新しました。
- [examples/ice/trickle/offer.ts](review-diff:examples/ice/trickle/offer.ts) は `"background"` を使い、[examples/ice/trickle/answer.html](review-diff:examples/ice/trickle/answer.html) は `setRemoteDescription(offer)` の解決まで candidate を溜めます（background の srflx / relay は offer の直後に届くため）。

### leak テストの heap 判定（テスト側のみ）

- [packages/webrtc/tests/memleak/heapUtils.ts:229](review-file:packages/webrtc/tests/memleak/heapUtils.ts:229) の `sampleMemory()` が `retainedHeapUsed` と `codeHeapUsed` を返し、`detectLeak`（[packages/webrtc/tests/memleak/heapUtils.ts:344](review-file:packages/webrtc/tests/memleak/heapUtils.ts:344)）は指標を options で選べます。`detectTailGrowth`（[packages/webrtc/tests/memleak/heapUtils.ts:434](review-file:packages/webrtc/tests/memleak/heapUtils.ts:434)）は後半 1/3 の傾きを判定します。
- P3 は (a) 保持ヒープに従来の `detectLeak`、(b) コード領域の後半 1/3 の傾き、(c) heap 全体の後半 1/3 の傾き、の 3 判定です。閾値 16 KiB/cycle、warmup、marginRatio、`sameFailure` は変えていません。`suites.ts` の `HEAP_VERDICT` は両方の形式を読みます。
- 根拠は ticket の計測です。seed 4 で HEAD と develop の傾きはほぼ同じ（17.35 と 17.19 KiB/cycle）で、約 13 KiB/cycle は V8 の最適化コード領域でした。JIT を止めると両側とも約 2.6 KiB/cycle になります。

## 4. 判断理由

| 論点 | 採用 | 採用しなかった案 |
| --- | --- | --- |
| resolve のタイミング | host candidate が出揃った後（resolve 直後の SDP が単体で使える） | W3C 同様の適用直後（candidate 0 個）。将来 `"standard"` として足せる |
| 既定値 | `"blocking"`、`compatibility: "standard"` にも入れない | W3C 風を既定にする（別 ticket で決める） |
| `createAnswer()` の gather | 待つ（従来どおり、README に明記） | background 化 |
| `blocking` の `null` の順序 | 従来どおり（既定モードの event 順序を変えない） | W3C 順に統一 |
| leak P3 | 指標を分けて判定を足す。閾値は変えない | 既知の失敗リストを作る、heap 全体を判定から外す |

## 5. レビュアーが確認すべき点・リスク

- **互換性**: 既定の `"blocking"` の event 順序と SDP 内容が変わっていないこと。`iceGatheringMultiNic.test.ts` / `iceGatheringError.test.ts` / `iceCandidateError.test.ts` が対象です。
- **公開 API**: `PeerConfig.iceGatheringCompletion`、`RTCIceTransport.gather({ until })`、`Connection.waitForHostCandidates()`、`IceConnection.waitForHostCandidates`（optional）が増えます。
- **operation の並行**: `"background"` では次の operation と gathering が並行します。rollback / ICE restart / close が gathering 中に割り込めるのは新しい組み合わせです。古い generation の candidate / `null` / 701 が出ないことを、lifecycle matrix のテストで確認してください。
- **ICE の check list**: `connect()` が ICE_FAILED を確定として扱う条件（`checkListEpoch`）は、挙動が変わる箇所です。develop からの既存問題の修正ですが、blocking にも効きます。
- **"blocking" と "background" の `null` 順序の違い**は意図的で、`peerConfig.ts` に書いてあります。
- **resolver 遅延**: 応答しない DNS で resolve が最大約 1 秒遅れます。
- **混在モード**: 既定の `"blocking"` のみで使う限り `backgroundGatheringRunning()` は常に偽で、挙動は変わりません。`setConfiguration()` でモードを切り替えたときだけ、`null` が最後の candidate の後に 1 回になります。
- **未対応として残した点**: 前回レビューで「承認を妨げない」とされた、破棄された新 BUNDLE owner が gathering 中のときに `null` が失われうるケースは、このコミットでは変更していません。

## 6. 検証結果

この文書の作成時には、テストやビルドを再実行していません。以下は diff とコミットから読み取った内容です。実行結果は、レビューの報告側に記録されています。

- 最新コミットで追加した回帰テスト: [packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:841](review-file:packages/webrtc/tests/transport/iceGatheringCompletion.test.ts:841)。
- そのほかの主なテスト: [packages/ice/tests/ice/host-candidates-ready.test.ts](review-diff:packages/ice/tests/ice/host-candidates-ready.test.ts)、[packages/webrtc/tests/pbt/leak/heapVerdict.test.ts](review-diff:packages/webrtc/tests/pbt/leak/heapVerdict.test.ts)。leak scene の追加は [packages/webrtc/tests/pbt/leak/scenes.ts](review-diff:packages/webrtc/tests/pbt/leak/scenes.ts) です。
- ticket の「打開策による最終修正」節は、ブラウザ E2E と `examples:e2e` を、wire 上の挙動を変えないローカルのイベント順序の修正であることを理由に再実行しない、としています。
- `doc/` と `changelog.md`、`peerConfig.ts` の JSDoc は、最新コミットで混在モードの説明に更新されています。
