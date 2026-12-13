---
ide:
  viewer: review-document
  version: 1
  title: "DCEP ACK より先に届いたデータで DataChannel を open にする"
  dock: right
  baseCommit: "a6261df4bbf28495c643ef06feab4ae22b974761"
---
# DCEP ACK より先に届いたデータで DataChannel を open にし、初期送信を ordered にする

自分から作った in-band の DataChannel（`createDataChannel`）で、相手のユーザーデータが `DATA_CHANNEL_ACK` を追い越して届いても、チャンネルが `open` になってから message が通知されるようになりました。これまでは `connecting` のまま `onmessage` が呼ばれ、`onopen` は ACK が届くまで遅れていました。あわせて、ACK かユーザーデータを受け取るまでは unordered チャンネルのメッセージも ordered で送ります（RFC 8832 §6）。open 前の message は破棄する（W3C webrtc-pc §6.2.8）ので、`open` イベントの中で `close()` や rollback をされた場合も、message を配送しません。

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

- 追加: `dataChannelFlush` で OPEN を渡すとき（[sctp.ts:1012](review-diff:packages/webrtc/src/transport/sctp.ts:1012)）。
- 削除: ACK 受信（[sctp.ts:783](review-file:packages/webrtc/src/transport/sctp.ts:783)）、データ受信（[sctp.ts:834](review-file:packages/webrtc/src/transport/sctp.ts:834)）、peer reset で closing になる時点（[sctp.ts:472](review-file:packages/webrtc/src/transport/sctp.ts:472)）、closed、association の作り直し（[sctp.ts:300](review-file:packages/webrtc/src/transport/sctp.ts:300)）、`stop`、`rejectOpenOnStreamInUse` など。
- 状態は transport のインスタンスフィールドに置いており、AGENTS.md の module state 禁止に沿っています。

### 2.2 受信側：データを ACK と同等に扱う

[packages/webrtc/src/transport/sctp.ts:834](review-diff:packages/webrtc/src/transport/sctp.ts:834) 付近で、未知 stream、未知 PPID、`closing` / `closed` を先に弾きます。残った `connecting` の channel は、`awaitingDcepAck` に入っていれば open にします。入っていなければ破棄してログを出します。

open の listener は同期的に `close()` や `pc.close()` を呼べます。そのため、[sctp.ts:843-858](review-file:packages/webrtc/src/transport/sctp.ts:843) で次を再確認してから配送します。

- `this.stopped` が false。
- 受信時に捕捉した association と現行の `this.sctp` が同じ。
- `this.dataChannels[streamId] === channel`。
- `channel.readyState === "open"`。
- listener 内の rollback が、この association を破棄する予定でない。

### 2.3 rollback の予告 `announceAssociationDiscard`

rollback は description キューで非同期に適用されます。そのため、open listener 内で `setLocalDescription({type:"rollback"})` を呼んでも、状態はすぐには変わりません。状態の再確認だけでは検出できません。

- [peerConnection.ts:1643](review-file:packages/webrtc/src/peerConnection.ts:1643) の `announceRollbackDiscards` が、呼び出しの時点で「この rollback が破棄する association」を予測して予告します。明示的な rollback のほか、`have-remote-pranswer` 中の新しい offer や、`have-local-offer` 中のリモート offer による暗黙の rollback も対象です。
- 予測には [sctpManager.ts:265](review-file:packages/webrtc/src/sctpManager.ts:265) の `associationsDiscardedByRestore` を使います。`restoreNegotiationState` と判定が食い違わないよう、共通の `planRestore` に切り出しました（[差分](review-diff:packages/webrtc/src/sctpManager.ts:232)）。
- association を保つ rollback や、すでに進行中の rollback ではカウンタが増えず、message は配送されます。

### 2.4 送信側：ACK かデータを受け取るまで ordered

[packages/webrtc/src/transport/sctp.ts:1036](review-diff:packages/webrtc/src/transport/sctp.ts:1036) で `ordered: channel.ordered || this.awaitingDcepAck.has(channel)` にしました。判定は SCTP に渡す時点で行うので、OPEN と同じ flush で渡すメッセージも ordered になります。`maxRetransmits` と `expiry` は変えません。negotiated とリモート起点の channel は従来どおり設定どおりに送ります。

### 2.5 ドキュメントとテスト

- 変更履歴は [changelog.md](review-diff:changelog.md) の Unreleased に追記しました。
- 単体テストは [packages/webrtc/tests/datachannel/earlyMessage.test.ts](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts) で、共通の Arrange は [dataChannelFlowUtils.ts](review-file:packages/webrtc/tests/datachannel/dataChannelFlowUtils.ts) にまとめています。
- E2E は [e2e/tests/datachannel/earlyMessage.test.ts](review-file:e2e/tests/datachannel/earlyMessage.test.ts) と [e2e/server/handler/datachannel/datachannel.ts](review-file:e2e/server/handler/datachannel/datachannel.ts) で追加しています。

## 3. 判断理由

| 論点 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 未知 stream のデータ | 破棄してログのみ | stream reset。RFC 8831 / 8832 は要求せず、libwebrtc も破棄します |
| OPEN を送っていない `connecting` へのデータ | 破棄 | 従来どおり配送。W3C §6.2.8 に反します |
| open の listener 内 rollback の検出 | 呼び出し時点で予告するカウンタ | `readyState` の再確認だけ。rollback が非同期なので漏れます |
| 状態の置き場所 | transport のフィールド | module scope の `Set`。AGENTS.md が禁止しています |

## 4. レビュアーが確認すべき点・リスク

- **挙動変更**: OPEN を送っていない `connecting` channel 宛てのデータが、配送から破棄に変わります。正しいピアからは来ませんが、互換性を気にする場合はここを見てください。
- **negotiated channel**: COOKIE-ECHO に同梱されたデータが `connected` 通知より先に届くと、`connecting` で破棄されます。チケットは確認を求めていました。これを検証するテストは [earlyMessage.test.ts:737](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts:737) の describe です。
- **公開 API**: 追加は `private` のフィールドと `@internal` のメソッドだけの想定です。`@internal` は `stripInternal` の影響を受けます。`doc:check` と `test:types --workspace import-test` の結果は、後述のとおり未確認です。
- **ordered 化の影響**: ACK 前の unordered channel は head-of-line blocking を受けますが、RFC が要求する挙動です。
- 差分には `docs/` 配下のレビュー記録（JSON）が含まれますが、実装には関係しません。

## 5. 検証結果

このドキュメント作成の作業では、テスト、ビルド、型チェックは実行していません。差分とテストの構成を読んで書いています。

- コードから読み取った内容: 上記の状態遷移、再検証の条件、`ordered` の判定。
- テストの有無: 単体テストは [earlyMessage.test.ts](review-file:packages/webrtc/tests/datachannel/earlyMessage.test.ts) に、先着データでの open、ordered 送信、unknown stream / PPID、再入、rollback、association の世代、negotiated を含めて追加されています。これらの実行結果は、このドキュメントの作成時には確認していません。
- 最終承認までの CI やレビューの結果は、チケット側の記録を参照してください。
