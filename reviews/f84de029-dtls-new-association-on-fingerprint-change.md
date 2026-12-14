---
ide:
  viewer: review-document
  version: 1
  title: "fingerprint と ICE 資格情報が同時に変わったら新しい DTLS association を張る（#927）"
  dock: right
  baseCommit: "5a0e4225f579d6335fe18ae5742583455e1c02b0"
---
# fingerprint と ICE 資格情報が同時に変わったら、同じ RTCDtlsTransport で新しい DTLS association を張る

別ピアへ handover するとき、新ピアの answer（または offer）は証明書の fingerprint と ICE の ufrag/pwd の両方を変えて届きます。これまでの werift は ICE だけを新ピアに切り替え、`InvalidModificationError`（"Changing the fingerprint of a connected DTLS association is unsupported"）で DTLS と SCTP を切り替えられませんでした（#927）。

この変更では、BUNDLE の transport ごとに「association を保つ / 新しく張る / 拒否する」を判定します。fingerprint と remote ICE 資格情報がともに変わったときだけ、最終 answer の commit で同じ `RTCDtlsTransport` の中身を差し替えます。RFC 8842 §3.1 の「fingerprint が変われば新 association」に沿った動作です。WPT `handover-datachannel.html` の 1 subtest が PASS になり、baseline に追加されました。

## 修正前と修正後で、同じ handover がどう変わるか

同じ入力（接続済みの offerPc が、別の証明書と ufrag を持つ PC2 の answer を受ける）で追います。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">修正前</b>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.7">
<li>setRemoteDescription(answer2)</li>
<li>descriptionValidation: 接続済み transport で fingerprint 不一致を一律拒否</li>
<li style="color:#c0392b"><b>InvalidModificationError</b>（signalingState は have-local-offer のまま）</li>
<li style="color:#c0392b">PC2 の candidate は ufrag 不一致で拒否される</li>
<li style="color:#c0392b"><b>DataChannel は開かない</b></li>
</ol>
</div>
<div style="border:1px solid #1e8449;border-radius:8px;padding:10px">
<b style="color:#1e8449">修正後</b>
<ol style="margin:6px 0 0 18px;padding:0;line-height:1.7">
<li>setRemoteDescription(answer2)</li>
<li>planDtlsAssociation: fingerprint 変更 + ICE 資格情報変更 = <b style="color:#1e8449">newAssociation</b></li>
<li>commit: SCTP ABORT と close_notify を旧ピアへ → beginNewAssociation()</li>
<li>state は connecting → start() で新 handshake（新 fingerprint で検証）</li>
<li style="color:#1e8449"><b>connected → 新 SCTP → DataChannel が open</b></li>
</ol>
</div>
</div>

*図: どちらも「接続済みの PC に別ピアの answer が届く」ところから始まります。分岐点は 2 番目の手順の判定です。*

要点は次のとおりです。

- 判定は m-line ごとではなく、transport が今使っている remote DTLS パラメータとの比較です。fingerprint は algorithm を小文字、値を大文字に正規化した集合で比べます。
- 変更を適用するのは最終 answer の commit だけです。rollback や置き換え offer では何も変わりません。

## 主要変更

### 判定: `reuse` / `newAssociation` / `reject`

[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:48](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:48) が新規のヘルパです（[差分](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts)）。

| fingerprint 集合 | remote ICE 資格情報 | 判定 |
| --- | --- | --- |
| 同じ | 同じ／変更 | `reuse`（従来の ICE restart。association を保つ） |
| 変更 | 変更（offer / answer） | `newAssociation` |
| 変更 | 同じ | `reject`（改ざんと区別できず、5-tuple も分けられない） |
| 変更 | どちらでも（pranswer） | `reject`（provisional association は置き換えない） |

[packages/webrtc/src/negotiation/descriptionValidation.ts:183](review-file:packages/webrtc/src/negotiation/descriptionValidation.ts:183) の `planDtlsAssociations` が、従来の「接続済みなら fingerprint 変更は一律拒否」のチェックを置き換えました（[差分](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:183)）。`newAssociation` と判定した transport だけ、answer での DTLS role 変更と `sctp-port` 変更を許します。BUNDLE の tag でない m-line は判定しません。

### commit での切り替え

- 判定結果は `NegotiationTransaction` の resources（`newDtlsAssociations`）に保持されます（[packages/webrtc/src/negotiationTransaction.ts:648](review-file:packages/webrtc/src/negotiationTransaction.ts:648)、[差分](review-diff:packages/webrtc/src/negotiationTransaction.ts)）。rollback や置き換えで自動的に破棄されます。
- answer 側の適用は [packages/webrtc/src/negotiation/remoteMediaApplication.ts:552](review-file:packages/webrtc/src/negotiation/remoteMediaApplication.ts:552)、offer 側（callee 側から handover）は [packages/webrtc/src/negotiation/transportActivation.ts:162](review-file:packages/webrtc/src/negotiation/transportActivation.ts:162) です。どちらも同じ順序で呼びます。
  1. `retireAssociationPath()`: 旧 association の受信を止めます。
  2. `sctp.resetForNewDtlsAssociation()`: SCTP ABORT を旧ピアへ送ります。
  3. `beginNewAssociation()`: DTLS を差し替えます。
- ICE の remote 世代がリセットされると選択済みペアが消えます。そこで [packages/webrtc/src/peerConnection.ts:2231](review-file:packages/webrtc/src/peerConnection.ts:2231) の `pinReplacedAssociations()` が、先にペアを記憶します（[差分](review-diff:packages/webrtc/src/peerConnection.ts:2231)）。これにより旧 association の ABORT と close_notify が旧ピアに届き、新ピアには何も漏れません。

### DTLS の差し替え

[packages/webrtc/src/transport/dtls.ts:588](review-file:packages/webrtc/src/transport/dtls.ts:588) の `beginNewAssociation()`（`@internal`）が本体です（[差分](review-diff:packages/webrtc/src/transport/dtls.ts:588)）。

- attempt を無効化し、旧 socket と carrier を同期的に切り離します。旧 handshake の遅延完了で `connected` に戻ることはありません。
- close_notify は旧ピアへ best-effort で送り、ICE は止めません。
- SRTP 鍵、peer 認証、認証前バッファを捨てます。新 fingerprint と role を設定して `connecting` にします。
- 新 handshake の証明書検証は従来と同じ経路です。失敗すると `failed`（`fingerprint-failure`）になり、旧 association へは戻りません。SPED は新しい SPED handshake を走らせます。
- `RTCDtlsTransport` と `RTCIceTransport` は作り直しません。`stop()` は ICE まで止め、新しい ICE transport では送信済み offer の ufrag と合わなくなるためです。

[packages/webrtc/src/negotiation/transportActivation.ts:352](review-file:packages/webrtc/src/negotiation/transportActivation.ts:352) では、`connecting` でも `awaitsAssociationStart` のときは新規 transport と同じく handshake を開始します（[差分](review-diff:packages/webrtc/src/negotiation/transportActivation.ts:352)）。

### SCTP

[packages/webrtc/src/sctpManager.ts:438](review-file:packages/webrtc/src/sctpManager.ts:438) の `resetForNewDtlsAssociation()` が、旧 association の ABORT と attached channel の close を行います（[差分](review-diff:packages/webrtc/src/sctpManager.ts:438)）。新しい `sctp-port` と `max-message-size` は `deferredRemoteSctp` に保留し、旧 association が旧ポートで終わった後に `applyDeferredRemoteSctp()` で適用します。DCEP OPEN 未送信の channel は残り、新 role の stream ID を取り直します。

### 公開 API

[packages/webrtc/src/dataChannel.ts](review-diff:packages/webrtc/src/dataChannel.ts) など、追加は `@internal` のみです。生成ドキュメント（`doc/classes/RTCDtlsTransport.md` など）、`changelog.md`、`docs/browser-api-compatibility.md` は更新済みです。

## 判断理由

- **transport を作り直さない。** `stop()` が ICE を巻き込むこと、新 ICE transport では送信済み offer の ufrag・candidate と合わないことが理由です。BUNDLE split 用の `transportByMid` による置き換えも使いません。
- **fingerprint だけが変わった場合は拒否を維持する。** RFC 8842 §5.1/§6 は、新旧 association のパケットを 5-tuple で区別できる ICE 変更を前提にしています。同じ ICE 資格情報で fingerprint だけ変わるのは改ざんと区別できません。既存の integrate テストと pbt `edit=fingerprint` もこの契約を固定しています。
- **pranswer では切り替えない。** チケットで範囲外とされ、provisional association を置き換える設計は入れていません。
- **`tls-id` は扱わない。** werift は `tls-id` を生成も解釈もしないため、判定材料は fingerprint、setup role、ICE 世代です。

## レビュアーが確認すべき点・リスク

1. **同一 fingerprint の別ピアは区別できません。** 既定の `certificateScope: "process"` では、同一プロセスの werift 同士は同じ証明書を持つので `reuse`（従来どおり旧 association 維持）になります。changelog に制約として記載済みです。テストは `compatibility: "standard"` で証明書を分けています。`tls-id` 対応は別チケットです。
2. **競合の扱い。** 切替中の ICE restart、`close()`、次の再交渉、旧 handshake の遅延完了、旧ピアからの遅延パケットが、新 association を `connected` に戻さないことを `beginNewAssociation()` の同期的な切り離しで担保しています。[packages/webrtc/tests/issue/927.test.ts:682](review-file:packages/webrtc/tests/issue/927.test.ts:682) 付近にある割り込みテストで確認する箇所です。
3. **`connect()` の変更。** [packages/webrtc/src/negotiation/transportActivation.ts:392](review-file:packages/webrtc/src/negotiation/transportActivation.ts:392) の `association !== association` 判定は、handshake 待ちの間に別の description が association を差し替えた場合に、古い start の結果を捨てます。
4. **挙動が変わる範囲。** 以前は `connecting` 中の fingerprint 変更が新しい fingerprint をそのまま取り込んでいました。今は ICE 資格情報が同じなら拒否します（[packages/webrtc/tests/issue/927.test.ts:572](review-file:packages/webrtc/tests/issue/927.test.ts:572)）。
5. **変更を入れていないもの。** 同一 fingerprint の ICE restart（`rebindConnectedAttempt()`）、live association での role 単独変更の拒否は変わりません。

## 検証結果

この解説ドキュメントの作成時には、テストやビルドを再実行していません。以下はコード・差分から確認した範囲です。

- 回帰テストの追加を確認しました: [packages/webrtc/tests/issue/927.test.ts](review-file:packages/webrtc/tests/issue/927.test.ts)（786 行）と共有 Arrange の [packages/webrtc/tests/issue/927.helpers.ts](review-file:packages/webrtc/tests/issue/927.helpers.ts)。方向（caller/callee）× DTLS role × bundlePolicy のマトリクス、SPED、別 `sctp-port`、同一ピアの ICE restart、rollback、認証失敗、pranswer 拒否、割り込み（restart/rollback/close）を含みます。
- [packages/webrtc/wpt/baseline.json](review-diff:packages/webrtc/wpt/baseline.json) に `handover-datachannel.html` の PASS を追加済みです。
- チケットの完了条件のうち、`npm run pbt:deep -- --baseline`、`npm run wpt` の 10 回安定確認、Chrome との E2E は、この作業では実行していません。実行結果は CI とレビュー記録を参照してください。
