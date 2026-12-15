---
ide:
  viewer: review-document
  version: 1
  title: "fingerprint と ICE 資格情報が同時に変わったら新しい DTLS association を張る（#927）"
  dock: right
  baseCommit: "119a21ce9c982f8ea95a1af127eac844e04bfc34"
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

[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53) が新規のヘルパです（[差分](review-diff:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts)）。

| fingerprint 集合 | remote ICE 資格情報 | 判定 |
| --- | --- | --- |
| 同じ | 同じ／変更 | `reuse`（従来の ICE restart。association を保つ） |
| 変更 | 変更（offer / answer） | `newAssociation` |
| 変更 | 同じ | `reject`（改ざんと区別できず、5-tuple も分けられない） |
| 変更 | どちらでも（pranswer） | `reject`（provisional association は置き換えない） |
| 同じ | 変更 かつ DTLS role も変更（offer / answer） | `newAssociation`（反復 2 以降。後述） |
| 変更（対応する fingerprint が 1 つもない） | どちらでも | `reject`（反復 2 以降） |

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

### 再レビューで追加した堅牢化（反復 2〜4）

初版の後、レビュー指摘に応じて次を足しました。判定の核（上の表）は変わらず、「判定を誤る入力」と「切り替えの途中で失敗した場合」を塞ぐ変更です。

- **BUNDLE member の fingerprint 不一致を拒否する。** tag でない member が tag と違う fingerprint を持つと、旧実装は判定対象外で素通りしました。[packages/webrtc/src/negotiation/descriptionValidation.ts:231](review-file:packages/webrtc/src/negotiation/descriptionValidation.ts:231) の `assertMemberFingerprintsOfTag` が、`connecting` / `connected` の association で不一致なら `InvalidModificationError` にします（[差分](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:231)）。
- **description が live transport を指しているときだけ判定する。** BUNDLE split などで、m-line が live ではなく準備済みの transport に対応する場合は `reuse` とします（`describesTransport`）。[packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53)。
- **対応する fingerprint がない description は拒否する。** [packages/webrtc/src/transport/dtls-fingerprint.ts](review-diff:packages/webrtc/src/transport/dtls-fingerprint.ts) の `hasSupportedFingerprint` で、未対応 algorithm や空値だけの集合を `reject` にします。
- **fingerprint が同じでも、ICE と DTLS role がともに変われば新 association。** [packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:133](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:133) の `changesSetupRole` が根拠です。同じ証明書の別ピアが role を変えて現れる場合に対応します。role も変わらない同一 fingerprint の別ピアは、従来どおり区別できません。
- **validate と stage の判定を一本化する。** `validateRemote` が返す `newAssociations` をそのまま stage します（[packages/webrtc/src/peerConnection.ts:2345](review-file:packages/webrtc/src/peerConnection.ts:2345)、[差分](review-diff:packages/webrtc/src/peerConnection.ts:2345)）。二重に判定して結果がずれる余地をなくしました。
- **切り替えの途中で SCTP の停止が失敗しても DTLS は新 association へ進む。** `resetForNewDtlsAssociation()` を `try/finally` で囲み、失敗時も `beginNewAssociation()` を呼びます（[packages/webrtc/src/negotiation/remoteMediaApplication.ts:559](review-file:packages/webrtc/src/negotiation/remoteMediaApplication.ts:559)、[packages/webrtc/src/negotiation/transportActivation.ts:162](review-file:packages/webrtc/src/negotiation/transportActivation.ts:162)）。[packages/webrtc/src/transport/sctp.ts:289](review-file:packages/webrtc/src/transport/sctp.ts:289) は停止の例外をログに残し、channel を閉じて新しい未開始の association を bind します。
- **旧 SCTP が新 DTLS に送らない。** `BridgeDtls.detach()` で旧 association の送信を無効化します（[packages/webrtc/src/transport/sctp.ts:367](review-file:packages/webrtc/src/transport/sctp.ts:367)、[差分](review-diff:packages/webrtc/src/transport/sctp.ts:367)）。handover 後の DTLS は別ピアの association なので、停止に失敗した旧 SCTP のパケットが新ピアへ漏れるのを防ぎます。
- **保留した remote SCTP 情報の後始末。** 失敗、rollback、置き換えで `deferredRemoteSctp` を捨てます（[packages/webrtc/src/sctpManager.ts:477](review-file:packages/webrtc/src/sctpManager.ts:477)）。
- **SPED の新 association。** 置き換えられた association の SPED connect の失敗では `failStart` を呼ばず、置き換え後の状態を壊しません（[packages/webrtc/src/transport/dtls.ts:1117](review-file:packages/webrtc/src/transport/dtls.ts:1117)）。`failed` / `closed` で `newAssociationAwaitingStart` を戻します。

`changelog.md` には「SCTP の停止エラーで discard が失敗しなくなった」項目が追加されています。

## 判断理由

- **transport を作り直さない。** `stop()` が ICE を巻き込むこと、新 ICE transport では送信済み offer の ufrag・candidate と合わないことが理由です。BUNDLE split 用の `transportByMid` による置き換えも使いません。
- **fingerprint だけが変わった場合は拒否を維持する。** RFC 8842 §5.1/§6 は、新旧 association のパケットを 5-tuple で区別できる ICE 変更を前提にしています。同じ ICE 資格情報で fingerprint だけ変わるのは改ざんと区別できません。既存の integrate テストと pbt `edit=fingerprint` もこの契約を固定しています。
- **pranswer では切り替えない。** チケットで範囲外とされ、provisional association を置き換える設計は入れていません。
- **`tls-id` は扱わない。** werift は `tls-id` を生成も解釈もしないため、判定材料は fingerprint、setup role、ICE 世代です。

## レビュアーが確認すべき点・リスク

1. **同一 fingerprint の別ピアは区別できません。** 既定の `certificateScope: "process"` では、同一プロセスの werift 同士は同じ証明書を持つので `reuse`（従来どおり旧 association 維持）になります。changelog に制約として記載済みです。テストは `compatibility: "standard"` で証明書を分けています。`tls-id` 対応は別チケットです。
2. **競合の扱い。** 切替中の ICE restart、`close()`、次の再交渉、旧 handshake の遅延完了、旧ピアからの遅延パケットが、新 association を `connected` に戻さないことを `beginNewAssociation()` の同期的な切り離しで担保しています。[packages/webrtc/tests/issue/927.test.ts](review-file:packages/webrtc/tests/issue/927.test.ts) の割り込み（restart / rollback / close）テストで確認する箇所です。
3. **`connect()` の変更。** [packages/webrtc/src/negotiation/transportActivation.ts:392](review-file:packages/webrtc/src/negotiation/transportActivation.ts:392) の `association !== association` 判定は、handshake 待ちの間に別の description が association を差し替えた場合に、古い start の結果を捨てます。
4. **挙動が変わる範囲。** 以前は `connecting` 中の fingerprint 変更が新しい fingerprint をそのまま取り込んでいました。今は ICE 資格情報が同じなら拒否します（[packages/webrtc/tests/issue/927.test.ts](review-file:packages/webrtc/tests/issue/927.test.ts)）。
5. **変更を入れていないもの。** 同一 fingerprint の ICE restart（`rebindConnectedAttempt()`）、live association での role 単独変更の拒否は変わりません。

## 検証結果

この解説ドキュメントの更新時には、テストやビルドを再実行していません。以下はコード・差分から確認した範囲です。

- 回帰テスト: [packages/webrtc/tests/issue/927.test.ts](review-file:packages/webrtc/tests/issue/927.test.ts)（1195 行）と共有 Arrange の [packages/webrtc/tests/issue/927.helpers.ts](review-file:packages/webrtc/tests/issue/927.helpers.ts)。方向（caller/callee）× DTLS role × bundlePolicy のマトリクス、SPED、別 `sctp-port`、同一ピアの ICE restart、rollback、認証失敗、pranswer 拒否、割り込み（restart/rollback/close）を含みます。
- 判定関数の property test: [packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts](review-file:packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts)（反復 2 以降に追加。`tests/pbt/suites.ts` に登録）。再交渉シナリオ側は [packages/webrtc/tests/pbt/scenario/scenarios.ts](review-diff:packages/webrtc/tests/pbt/scenario/scenarios.ts) を拡張しています。
- [packages/webrtc/wpt/baseline.json](review-diff:packages/webrtc/wpt/baseline.json) に `handover-datachannel.html` の PASS を追加済みです。
- 実行結果（`npm run test:small`、`pbt:deep`、`npm run wpt`、Chrome との E2E、`doc:check`）は、この作業では取得していません。CI とレビュー記録を参照してください。
