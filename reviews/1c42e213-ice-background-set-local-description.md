---
ide:
  viewer: review-document
  version: 1
  title: "iceGatheringCompletion standard のレビュー解説"
  dock: right
  baseCommit: "467c41844230b3fb9ea82e4a32b0f1df77abd6e2"
---
# `iceGatheringCompletion: "standard"` のレビュー解説

> 対象: ticket `1c42e213`（headCommit `467c41844`、最終承認時点）。`d50adcc99` の版から、develop の取り込み（`467c41844` の merge 解消）だけが進んでいます。この merge で入った SDP 上限・disconnected 関連の変更は別チケットの内容で、この文書の対象外です。以前の版にあった `"background"` の説明は、削除された機能なので全面的に置き換えています。

## 1. 概要

`PeerConfig` に `iceGatheringCompletion: "blocking" | "standard"` を追加しました。`"standard"` の `setLocalDescription()` は、description を適用して gathering を始めた時点で、candidate を 1 つも待たずに resolve します（W3C webrtc-pc と RFC 8838 に従う、ブラウザと同じ挙動です）。host / srflx / relay の candidate はすべて `icecandidate` で trickle され、最後に end-of-candidates の `null` が 1 回出ます。

背景は、遅い・応答しない STUN / TURN が `setLocalDescription()` を 13〜25 秒止めていた問題です。downstream は timeout を縮めて `await` をやめて回避していましたが、検証エラーが隠れ、後から届く TURN candidate も捨てていました。

このオプションは **compatibility option** です。core の `werift` の既定は `"blocking"` のままで変わりません。一方、`compatibility: "standard"` の preset、`werift/polyfill`、WPT runner の接続では `"standard"` になり、挙動が変わります。これはユーザーが 2026-12-06 に許容と判断した点です。

同じ ticket に、ICE 層の check list 枯渇判定の修正と、leak テスト P3 の heap 判定の分割（テスト側のみ）も含まれます。

### 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/iceGatheringCompletion/acceptance.test.ts](review-file:packages/webrtc/tests/iceGatheringCompletion/acceptance.test.ts) の 4 件で、実ソケット、ローカル TURN（datagram を保留する proxy の後ろ）と、応答しない STUN を使って確かめます。

| テスト | 確認すること |
| --- | --- |
| `(iceGatheringCompletion: standard)` / `(compatibility: standard)` 2.2 | server が応答しないまま SLD が 2 秒未満で resolve する（candidate 0 個、`"gathering"`）。TURN を通すと relay が resolve 後に trickle され、通知の時点で `localDescription` に入り、`null` が最後に 1 回出る |
| `(blocking, the default)` 2.1 | 既定は従来どおり TURN を待って resolve し、relay と `a=end-of-candidates` を含む。`null` も resolve の前に出る |
| `(standard)` 2.2 relay-only | candidate のない description を交換した後、遅れて trickle した relay で接続し、DataChannel のデータが届く |

実行は `cd packages/webrtc && npx vitest run tests/iceGatheringCompletion/acceptance.test.ts` で、約 4 秒です（10 回連続で合格）。`src` を 1 か所ずつ壊し、次の 6 か所すべてで落ちることを確かめました：SLD が gathering を待つ、preset が `"standard"` を設定しない、trickle した candidate を `localDescription` に入れない、`null` を出さない、既定を `"standard"` にする、遅れた local candidate を pairing しない。

## 2. 修正前と修正後の流れ

<div style="font-family:sans-serif;font-size:13px;line-height:1.5">
<svg viewBox="0 0 780 330" width="100%" role="img" aria-label="blocking と standard の setLocalDescription の流れ">
  <style>
    .t{font:12px sans-serif;fill:#222}
    .h{font:bold 13px sans-serif;fill:#222}
    .b{fill:#f1f3f5;stroke:#adb5bd}
    .bad{fill:#ffe3e3;stroke:#e03131}
    .ok{fill:#d3f9d8;stroke:#2f9e44}
    .a{stroke:#868e96;stroke-width:1.5;fill:none}
  </style>
  <text class="h" x="10" y="20">Before / "blocking"（core の既定。変更なし）</text>
  <rect class="b" x="10" y="30" width="150" height="40" rx="4"/><text class="t" x="20" y="54">description を適用</text>
  <rect class="b" x="190" y="30" width="150" height="40" rx="4"/><text class="t" x="200" y="54">gatherCandidates()</text>
  <rect class="bad" x="370" y="30" width="230" height="40" rx="4"/><text class="t" x="380" y="54">全 TURN + srflx の決着を待つ（13〜25 s）</text>
  <rect class="b" x="630" y="30" width="140" height="40" rx="4"/><text class="t" x="640" y="54">resolve（完全な SDP）</text>
  <path class="a" d="M160 50H190M340 50H370M600 50H630"/>
  <text class="h" x="10" y="130">After / "standard"</text>
  <rect class="b" x="10" y="140" width="150" height="40" rx="4"/><text class="t" x="20" y="164">description を適用</text>
  <rect class="ok" x="190" y="140" width="150" height="40" rx="4"/><text class="t" x="200" y="164">gather({ until: "start" })</text>
  <rect class="ok" x="370" y="140" width="230" height="40" rx="4"/><text class="t" x="380" y="164">resolve（candidate 0 個、gathering 中）</text>
  <path class="a" d="M160 160H190M340 160H370"/>
  <rect class="ok" x="190" y="205" width="410" height="40" rx="4"/><text class="t" x="200" y="229">host / srflx / relay を icecandidate で trickle（SDP にも追記）</text>
  <rect class="ok" x="190" y="260" width="410" height="40" rx="4"/><text class="t" x="200" y="284">701 → icegatheringstatechange("complete") → null を 1 回</text>
  <path class="a" d="M485 180V205M485 245V260"/>
  <text class="t" x="10" y="320">赤: 修正前に resolve を止めていた待ち。緑: 修正後の経路。灰: 変更なし。</text>
</svg>
</div>

`"blocking"` は `gather({ until: "complete" })` を `setLocalDescription()` の operation 内で await します。`"standard"` は `"start"` で始めるだけなので、次の `setRemoteDescription()` / `addIceCandidate()` / `createOffer()` も gathering を待ちません。

## 3. 主要変更

### 公開 API と設定

- [packages/webrtc/src/api/peerConfig.ts:226](review-file:packages/webrtc/src/api/peerConfig.ts:226) に `iceGatheringCompletion` を追加しました。既定は [packages/webrtc/src/api/peerConfig.ts:788](review-file:packages/webrtc/src/api/peerConfig.ts:788) の `"blocking"` です。不正な値は `TypeError` で、モードは各 `setLocalDescription()` の開始時に読みます。変更の全体は [packages/webrtc/src/api/peerConfig.ts](review-diff:packages/webrtc/src/api/peerConfig.ts) です。
- [packages/webrtc/src/api/compatibilityOptions.ts:43](review-file:packages/webrtc/src/api/compatibilityOptions.ts:43) で compatibility option 一覧に入れました（[diff](review-diff:packages/webrtc/src/api/compatibilityOptions.ts)）。明示した値は preset より優先します。
- `RTCIceTransport.gather({ until })`: [packages/webrtc/src/transport/ice.ts:755](review-file:packages/webrtc/src/transport/ice.ts:755)（[diff](review-diff:packages/webrtc/src/transport/ice.ts)）。`"start"` は candidate を待たずに resolve し、reject しません。

### gathering の終わり（end-of-candidates）の制御

中心は [packages/webrtc/src/peerConnection.ts](review-diff:packages/webrtc/src/peerConnection.ts) です。

- `endOfCandidates()`（[packages/webrtc/src/peerConnection.ts:1517](review-file:packages/webrtc/src/peerConnection.ts:1517)）は、`"standard"` の gathering が他に残っていれば `null` を保留（`endOfCandidatesPending`）し、最後の candidate の後に 1 回だけ出します。判定は `everyGatheringEnded()`（[packages/webrtc/src/peerConnection.ts:1548](review-file:packages/webrtc/src/peerConnection.ts:1548)）です。
- 集約 gathering の完了時の順序は、701 → `icegatheringstatechange` → `null` です（W3C の "update the ICE gathering state" と同じ）。状態変化の handler は個別に隔離し、例外を投げる handler があっても `null` は出ます（[packages/webrtc/src/peerConnection.ts:557](review-file:packages/webrtc/src/peerConnection.ts:557) 付近）。
- ICE restart が gatherer を `"new"` に戻すときは、保留中の `null` を捨てます。transport の内部 event `onGatheringReset`（[packages/webrtc/src/transport/ice.ts:254](review-file:packages/webrtc/src/transport/ice.ts:254)）を [packages/webrtc/src/peerConnection.ts:1369](review-file:packages/webrtc/src/peerConnection.ts:1369) が購読します。置き換わる世代の終わりは告知しません。
- 後着 candidate が従うモードは `gatheringModes`（[packages/webrtc/src/peerConnection.ts:279](review-file:packages/webrtc/src/peerConnection.ts:279)）で、その transport の gathering を始めた呼び出しのモードです。`setConfiguration()` で切り替えた混在モードでも `null` は 1 回です。

### 新しい BUNDLE owner（再ネゴ）

- 告知前の gathering event（`icecandidateerror` など）は保留し、告知時に再生します（[packages/webrtc/src/negotiationTransaction.ts:650](review-file:packages/webrtc/src/negotiationTransaction.ts:650) の `markTrickling`、保留は [packages/webrtc/src/negotiationTransaction.ts:60](review-file:packages/webrtc/src/negotiationTransaction.ts:60) の `heldGatheringEvents`、[diff](review-diff:packages/webrtc/src/negotiationTransaction.ts)）。commit / rollback で解放します。
- この transport は集約 `iceGatheringState` に入らないため、再ネゴ中も状態は `"complete"` のままです。非 trickle の peer は `iceGatheringState` ではなく、`null`（各 m-line の `a=end-of-candidates`）を待つ方式に変わります。README に判定の書き方を載せました。
- [packages/webrtc/src/negotiation/bundleTopology.ts](review-diff:packages/webrtc/src/negotiation/bundleTopology.ts) と [packages/webrtc/src/secureTransportManager.ts](review-diff:packages/webrtc/src/secureTransportManager.ts) は、`"standard"` で全 gathering を待たないようにしています。`createAnswer()` が返す新しい owner は、answer の一部なので従来どおり gather します。

### ICE 層（`packages/ice`）

- check list の枯渇判定 `concludeCheckListIfExhausted`（[packages/ice/src/ice.ts:1316](review-file:packages/ice/src/ice.ts:1316) から呼ぶ）。`connect()` が gathering 中に始まっても、全 pair が失敗し両側が candidate を足せなくなれば失敗を確定します（[diff](review-diff:packages/ice/src/ice.ts)）。
- 失敗は `incomingCheckTimeout`（既定 30 s）の猶予の後に reject します（[packages/ice/src/ice.ts:2272](review-file:packages/ice/src/ice.ts:2272) の `failureGraceSeconds`）。猶予中に届く相手の check や、新しい peer-reflexive pair で接続できます。`checkListEpoch`（[packages/ice/src/ice.ts:328](review-file:packages/ice/src/ice.ts:328)）で、失敗の後に pair が増えたら古い失敗として扱います。timer は Node の上限を超える値でも分割して待ちます。
- これは develop にあった「枯渇しても無期限に待つ」挙動を、猶予つきの確定した失敗にする変更です。`"blocking"` にも効きます。

### WPT runner（WPT 専用）

- [packages/webrtc/tools/wpt-runner/runner.ts](review-diff:packages/webrtc/tools/wpt-runner/runner.ts) の wrapper が、resolve 前に出る candidate と状態変化を resolve 後まで遅らせます（[packages/webrtc/tools/wpt-runner/runner.ts:913](review-file:packages/webrtc/tools/wpt-runner/runner.ts:913) の `emitIsolated` も対象）。`browserConfig.ts` は `compatibility: "standard"` を使うだけで、`src` の既定は変えていません（AGENTS.md Do 5）。

### blocking に依存していたテスト・example

- [examples/mediachannel/remote_player/server.ts:16](review-file:examples/mediachannel/remote_player/server.ts:16) は、polyfill のグローバル `RTCPeerConnection` で trickle せずに offer を送るため、`"blocking"` を明示しました。`examples/ice/trickle` は `"standard"` を使い、受信側は `setRemoteDescription(offer)` の解決まで candidate を溜めます。
- 同様に、offer munging の harness と polyfill acceptance の Arrange に `"blocking"` を指定しています（[diff](review-diff:packages/webrtc/tests/negotiation/harness/descriptionBehaviorUtils.ts)、[diff](review-diff:packages/webrtc/tests/nonstandard/polyfillTestUtils.ts)）。

### leak テスト P3 の heap 判定（テスト側のみ）

- [packages/webrtc/tests/memleak/heapUtils.ts:229](review-file:packages/webrtc/tests/memleak/heapUtils.ts:229) の `sampleMemory()` が `retainedHeapUsed` と `codeHeapUsed` を返し、`detectTailGrowth`（[packages/webrtc/tests/memleak/heapUtils.ts:434](review-file:packages/webrtc/tests/memleak/heapUtils.ts:434)）が後半 1/3 の傾きを判定します（[diff](review-diff:packages/webrtc/tests/memleak/heapUtils.ts)）。閾値 16 KiB/cycle、warmup、margin は変えていません。
- 根拠は計測です。seed 4 で HEAD と develop の傾きはほぼ同じ（17.35 と 17.19 KiB/cycle）で、約 13 KiB/cycle は V8 の最適化コード領域でした。JIT を止めると両側とも約 2.6 KiB/cycle になります。
- `negotiation.trickling` と `negotiation.heldGatheringEvents` を leak metric に足しました（[diff](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts)）。

## 4. 判断理由

| 論点 | 採用 | 採用しなかった案 |
| --- | --- | --- |
| resolve のタイミング | candidate を待たずに resolve（W3C / RFC 8838） | host candidate まで待つ `"background"`（中途半端なので削除。未リリース） |
| 既定値 | core は `"blocking"`、preset / polyfill / WPT は `"standard"` | 全体を `"standard"` にする（core の既存利用者を壊す） |
| `null` の発火 | 全 transport の最後の candidate の後に 1 回 | transport ごとに出す（相手は MID なしの `null` を全 m-line の終わりと受け取るため不可） |
| `"blocking"` の順序 | 従来どおり | W3C 順に統一 |
| check list 枯渇 | 猶予（30 s）つきで失敗を確定 | 無期限に待つ（develop）、即失敗 |
| leak P3 | 指標を分けて判定を足す。閾値は変えない | 既知の失敗リスト、heap 全体を判定から外す |

## 5. レビュアーが確認すべき点・リスク

- **polyfill / preset 利用者の挙動変更**: `werift/polyfill` と `compatibility: "standard"` では、resolve 時点の `localDescription` に candidate が入らなくなります。trickle しない利用者は `iceGatheringCompletion: "blocking"` を指定するか、`null` を待つ必要があります。`changelog.md` の Behavior changes と `docs/polyfill/guide.md` を確認してください（[changelog.md](review-diff:changelog.md)）。リリース version の patch / minor は、リリース時に決めます（このチケットでは上げません）。
- **非 trickle の待ち方**: 新しい BUNDLE owner がある再ネゴでは `iceGatheringState === "complete"` では足りません。README の判定（BUNDLE tag と BUNDLE 外の m-line が `a=end-of-candidates` を持つまで）が正しいかを確認してください（[packages/webrtc/README.md](review-diff:packages/webrtc/README.md)）。
- **`"blocking"` の不変性**: 既定の event 順序と resolve 時点の SDP が変わっていないこと。`iceGatheringMultiNic.test.ts` / `iceGatheringError.test.ts` / `iceCandidateError.test.ts` が変更なしで通ります。
- **operation の並行**: `"standard"` では次の operation と gathering が並行し、rollback / ICE restart / close が gathering 中に割り込めます。古い世代の candidate / `null` / 701 が出ないことは、lifecycle matrix と property `gatheringEnd`（[packages/webrtc/tests/pbt/gatheringEnd/gatheringEndProperty.test.ts](review-diff:packages/webrtc/tests/pbt/gatheringEnd/gatheringEndProperty.test.ts)）で確認します。
- **ICE の失敗確定**: `connect()` が失敗を確定する条件（`checkListEpoch` と猶予）は `"blocking"` にも効きます。猶予の既定は 30 s で、RFC 8863 の推奨 39.5 s とは異なります。
- **gathering 中に増えた transport**: 次の description まで gathering せず、end-of-candidates はこの transport を待ちません。意図した仕様です。
- **未実施**: `integration/werift-mediasoup-interop` は `node_modules` がなく実行していません。mediasoup は ICE-lite で client の candidate を signaling で受け取らないため、影響は小さいと見ています（推定です）。

## 6. 検証結果

この文書の作成時には、テストやビルドを再実行していません。以下は ticket の「検証結果」節の記録で、HEAD `d617d0e69` に未コミットの変更を当てた作業ツリー（2026-12-08、CI キュー）の結果です。その後の merge 後のコミット `467c41844` では再実行の記録を確認していません。

- `npm run type`、`npm run build` は成功。`npm run test:small` は全 workspace で合格（webrtc 4341 件、import-test の型検査を含む）。
- `npm run wpt`: PASS 641、REGRESSION 0。
- `npm run e2e`: Chrome の 77 件と 31 件がすべて合格。Firefox E2E（`firefox:ci`）は 68 件合格、失敗 0、skip 9。
- `npm run examples:e2e`: 71 件すべて合格。
- `npm run pbt:deep`（webrtc の既定 suite と ice の全 suite）: 失敗 0。develop の worktree を用意できず、baseline との比較はしていません。
- `npm run doc` で再生成済み（コミット後に `doc:check` が通る見込み）。
- 主なテスト: [packages/webrtc/tests/transport/iceGatheringCompletion.test.ts](review-diff:packages/webrtc/tests/transport/iceGatheringCompletion.test.ts)、[packages/ice/tests/ice/check-list-before-candidates-end.test.ts](review-diff:packages/ice/tests/ice/check-list-before-candidates-end.test.ts)、[packages/webrtc/tests/pbt/leak/heapVerdict.test.ts](review-diff:packages/webrtc/tests/pbt/leak/heapVerdict.test.ts)。
