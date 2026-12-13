---
ide:
  viewer: review-document
  version: 1
  title: "DCEP ACK より先に届いたデータで DataChannel を open にする"
  dock: right
  baseCommit: "a6261df4bbf28495c643ef06feab4ae22b974761"
---
# DCEP ACK より先に届いたデータで DataChannel を open にし、初期送信を ordered にする

自分から作った in-band の DataChannel（`createDataChannel`）で、相手のユーザーデータが `DATA_CHANNEL_ACK` を追い越して届いても、チャンネルが `open` になってから message が通知されるようになりました。これまでは `connecting` のまま `onmessage` が呼ばれ、`onopen` は ACK が届くまで遅れていました。あわせて、ACK かユーザーデータを受け取るまでは unordered チャンネルのメッセージも ordered で送ります（RFC 8832 §6）。open 前の message は破棄します（W3C webrtc-pc §6.2.8）。`open` イベントの中で `close()` された場合は配送しません。`open` イベントの中で rollback などの記述操作を呼んだ場合は、その操作の結果が出るまで message を保留し、association と channel が残っていれば届いた順に配送します。

## 1. 何が起きていたか（同じ入力で Before / After）

入力は、Firefox が `ondatachannel` の直後に unordered で送ったメッセージ M です。werift の `DATA_CHANNEL_ACK` は ordered で届くため、M が先に届くことがあります。

<div style="display:flex;gap:16px;flex-wrap:wrap;font:13px/1.5 sans-serif">
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="修正前のフロー">
<text x="10" y="18" font-weight="bold" fill="#c0392b">Before: connecting のまま message を通知</text>
<rect x="20" y="30" width="320" height="34" rx="6" fill="#eee" stroke="#999"/><text x="30" y="52">datachannelReceive(M)  state=connecting</text>
<line x1="180" y1="64" x2="180" y2="88" stroke="#999" marker-end="url(#a)"/>
<rect x="20" y="88" width="320" height="34" rx="6" fill="#fdecea" stroke="#c0392b"/><text x="30" y="110">closing/closed 以外なら onmessage を呼ぶ</text>
<line x1="180" y1="122" x2="180" y2="146" stroke="#999"/>
<rect x="20" y="146" width="320" height="34" rx="6" fill="#fdecea" stroke="#c0392b"/><text x="30" y="168">onmessage が open 前に実行される</text>
<line x1="180" y1="180" x2="180" y2="204" stroke="#999"/>
<rect x="20" y="204" width="320" height="34" rx="6" fill="#fdecea" stroke="#c0392b"/><text x="30" y="226">ACK 到着で初めて open（message → open の順）</text>
</svg>
<svg viewBox="0 0 360 250" width="360" role="img" aria-label="修正後のフロー">
<text x="10" y="18" font-weight="bold" fill="#1e8449">After: ACK と同等に扱い、open を先に通知</text>
<rect x="20" y="30" width="320" height="34" rx="6" fill="#eee" stroke="#999"/><text x="30" y="52">datachannelReceive(M)  state=connecting</text>
<line x1="180" y1="64" x2="180" y2="88" stroke="#999"/>
<rect x="20" y="88" width="320" height="34" rx="6" fill="#e9f7ef" stroke="#1e8449"/><text x="30" y="110">awaitingDcepAck.delete(channel) が true か</text>
<line x1="180" y1="122" x2="180" y2="146" stroke="#999"/>
<rect x="20" y="146" width="320" height="34" rx="6" fill="#e9f7ef" stroke="#1e8449"/><text x="30" y="168">setReadyState("open") → onopen / open</text>
<line x1="180" y1="180" x2="180" y2="204" stroke="#999"/>
<rect x="20" y="204" width="320" height="34" rx="6" fill="#e9f7ef" stroke="#1e8449"/><text x="30" y="226">状態を再検証してから message を配送</text>
</svg>
</div>

赤が修正前の問題の経路、緑が修正後に変わった経路です。分岐点は「`connecting` の channel が OPEN を送り済みか」です。送り済みならデータをハンドシェイク完了の根拠にします。そうでなければ破棄します。

## 2. 主要変更

### 2.1 ハンドシェイク待ちの集合 `awaitingDcepAck`

[packages/webrtc/src/transport/sctp.ts:134](review-file:packages/webrtc/src/transport/sctp.ts:134) に、「OPEN を SCTP に渡したが ACK もデータも未受信」のチャンネルの集合を追加しました。`unannounced` に入っていないことでは判定できません。negotiated やリモート起点のチャンネルも入っていないためです。

- 追加: `dataChannelFlush` で OPEN を渡すとき（[sctp.ts:1081](review-diff:packages/webrtc/src/transport/sctp.ts:1081)）。
- 削除: ACK 受信（[sctp.ts:833](review-file:packages/webrtc/src/transport/sctp.ts:833)）、データ受信（[sctp.ts:884](review-file:packages/webrtc/src/transport/sctp.ts:884)）、peer reset で closing になる時点（[sctp.ts:522](review-file:packages/webrtc/src/transport/sctp.ts:522)）、closed、association の作り直し（[sctp.ts:350](review-file:packages/webrtc/src/transport/sctp.ts:350)）、`stop`、`rejectOpenOnStreamInUse` など。
- 状態は transport のインスタンスフィールドに置いており、AGENTS.md の module state 禁止に沿っています。

### 2.2 受信側：データを ACK と同等に扱う

[packages/webrtc/src/transport/sctp.ts:884](review-diff:packages/webrtc/src/transport/sctp.ts:884) 付近で、未知 stream、未知 PPID、`closing` / `closed` を先に弾きます。残った `connecting` の channel は、`awaitingDcepAck` に入っていれば open にします。入っていなければ破棄してログを出します。

open の listener は同期的に `close()` や `pc.close()` を呼べます。そのため、[sctp.ts:893-918](review-file:packages/webrtc/src/transport/sctp.ts:893) で次を再確認します。満たさなければ破棄します。

- `this.stopped` が false。
- 受信時に捕捉した association と現行の `this.sctp` が同じ。
- `this.dataChannels[streamId] === channel`。
- `channel.readyState === "open"`。

そのうえで、listener が記述操作をキューに積んでいれば、2.3 の保留に回します。

### 2.3 open listener 内の記述操作は結果が出るまで保留する

rollback は description キューで非同期に適用されます。そのため、open listener 内で `setLocalDescription({type:"rollback"})` を呼んでも、状態はすぐには変わりません。状態の再確認だけでは検出できません。また、呼び出し時点では、その操作が association を捨てるかどうかは決まりません（先行する操作が状況を変えたり、操作が reject されたりします）。

- [peerConnection.ts:1636](review-file:packages/webrtc/src/peerConnection.ts:1636) の `holdEarlyMessagesUntilSettled` が、`setLocalDescription` / `setRemoteDescription` の操作（キューの Promise）を、関係する SCTP transport（[negotiationTransaction.ts:528](review-file:packages/webrtc/src/negotiationTransaction.ts:528) の `sctpTransports()`: 現行と rollback baseline のもの）に `trackDescriptionOperation`（[sctp.ts:242](review-file:packages/webrtc/src/transport/sctp.ts:242)）で渡します。予測はしません。
- 受信側は open を通知する前後で操作の数を比べます。listener が操作を積んでいれば、その channel の message を `heldDeliveries` に保留します（[sctp.ts:257](review-file:packages/webrtc/src/transport/sctp.ts:257) の `holdDeliveries`）。保留中に届いた後続の message も、同じ列の後ろに並びます。
- 保留中の操作がすべて settle したら、association・channel・`readyState` を再確認し、残っていれば届いた順に配送します（統計もこのとき数えます）。association を捨てた rollback の場合は破棄します。association を保つ rollback や reject された rollback の場合は配送します。
- association を作り直すと（`bindAssociation`、[sctp.ts:328](review-file:packages/webrtc/src/transport/sctp.ts:328)）保留も捨てます。
- listener の外で呼ばれ、message の前から進行中の rollback では保留しません。

### 2.4 送信側：ACK かデータを受け取るまで ordered

[packages/webrtc/src/transport/sctp.ts:1105](review-diff:packages/webrtc/src/transport/sctp.ts:1105) で `ordered: channel.ordered || this.awaitingDcepAck.has(channel)` にしました。判定は SCTP に渡す時点で行うので、OPEN と同じ flush で渡すメッセージも ordered になります。`maxRetransmits` と `expiry` は変えません。negotiated とリモート起点の channel は従来どおり設定どおりに送ります。

### 2.5 ドキュメントとテスト

- 変更履歴は [changelog.md](review-diff:changelog.md) の Unreleased に追記しました。
- 単体テストは [packages/webrtc/tests/datachannel/earlyMessage.test.ts](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts) で、共通の Arrange は [dataChannelFlowUtils.ts](review-file:packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts) にまとめています。
- E2E は [e2e/tests/datachannel/earlyMessage.test.ts](review-file:e2e/tests/datachannel/earlyMessage.test.ts) と [e2e/server/handler/datachannel/datachannel.ts](review-file:e2e/server/handler/datachannel/datachannel.ts) で追加しています。

## 3. 判断理由

| 論点 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 未知 stream のデータ | 破棄してログのみ | stream reset。RFC 8831 / 8832 は要求せず、libwebrtc も破棄します |
| OPEN を送っていない `connecting` へのデータ | 破棄 | 従来どおり配送。W3C §6.2.8 に反します |
| open の listener 内の記述操作（rollback など） | 操作が settle するまで message を保留し、実際の結果（association と channel の存続）で配送を決める | (1) `readyState` の再確認だけ: rollback が非同期なので漏れます。(2) PC 全体の rollback カウンタ: 無関係な rollback でも破棄してデータを失います。(3) 呼び出し時点で破棄を予測するカウンタ: 先行操作で状況が変わると予測が外れ、reject された rollback でもデータを失います |
| 状態の置き場所 | transport のフィールド | module scope の `Set`。AGENTS.md が禁止しています |

## 4. レビュアーが確認すべき点・リスク

- **挙動変更**: OPEN を送っていない `connecting` channel 宛てのデータが、配送から破棄に変わります。正しいピアからは来ませんが、互換性を気にする場合はここを見てください。
- **negotiated channel**: COOKIE-ECHO に同梱されたデータが `connected` 通知より先に届くと、`connecting` で破棄されます。チケットは確認を求めていました。これを検証するテストは [earlyMessage.test.ts:805](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:805) の describe です。
- **公開 API**: 追加は `private` のフィールドと `@internal` のメソッド（`RTCSctpTransport.trackDescriptionOperation`）だけです。`doc:check` と `test:types --workspace import-test` は通過しています（5 章）。
- **保留による遅延**: open の listener が記述操作を呼んだ channel だけ、その操作が settle するまで message が遅れます。ほかの channel と、listener の外で呼ばれた操作（進行中の rollback など）は遅れません。
- **ordered 化の影響**: ACK 前の unordered channel は head-of-line blocking を受けますが、RFC が要求する挙動です。
- 差分には `docs/` 配下のレビュー記録（JSON）が含まれますが、実装には関係しません。

## 5. 検証結果

最終の作業ツリー（HEAD `d80099282` + 未コミット差分）で、共有キューから 1 コマンドずつ実行しました。すべて終了コード 0 です。

- `npm run type`（packages/webrtc）: 通過。
- `npm test`（packages/webrtc）: 192 files / 5958 tests passed（218 skipped）。
- `WERIFT_LEGACY_RELEASE_AUTO_INSTALL=1 npm run test:legacy-werift`: 22 passed。`npm run test:interop-develop`: 161 passed。
- `npm run e2e`: Chrome 31 files / 88 tests、DTLS 4 files / 43 tests passed。
- `cd e2e && npm run firefox:record`: 79 passed / 0 failed / 9 skipped（記録 `e2e/firefox-runs/20261213T055835Z-d80099282-dirty.json`。dirty は未コミット差分のため）。
- `npm run doc:check`: エラー 0。`npm run build` 後の `npm run test:types --workspace import-test`: 全構成エラー 0。
- 記述操作の保留を確かめる追加テスト 3 件（listener 内の local / remote rollback が association を保つ場合、先行する final answer のため rollback が reject される場合）は、予測カウンタ方式の旧コードでは失敗し、現行コードで通過することを確認しました。
