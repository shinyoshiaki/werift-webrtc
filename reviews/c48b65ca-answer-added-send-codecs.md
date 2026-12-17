---
ide:
  viewer: review-document
  version: 1
  title: "answer が先頭に足した送信可能な codec で送るようになった"
  dock: right
  baseCommit: "4fcbe63d2cefb53b436190ae24e3db906226dbfa"
---
# answer が先頭に足した送信可能な codec で送るようになった

元の issue: [#948 [WebRTC] SDP Answer に追加された送信可能コーデックを正しく交渉する](https://github.com/shinyoshiaki/werift-webrtc/issues/948)

offerer としての werift は、自分の offer に載せた codec だけを交渉候補にしていたため、answer が先頭に足した codec (例: VP8 の前に H264) を捨てて VP8 で送り続けていました。今回の変更で、**送信**は「answer の優先順 × ローカルで送れる codec」から選び、**受信**は従来どおり offer の範囲に留めます。あわせて、offer と共通の codec が 1 つもない answer も、送れる codec があれば受け入れ、`RTCRtpSender.getParameters().codecs` で交渉結果を確認できます。

## 1. 同じ answer で、修正前と修正後に何が起きるか

入力は「offer = `[VP8]`、answer = `[H264(追加), VP8(共通)]`」です。

<div style="display:flex;gap:16px;flex-wrap:wrap;font-size:13px">
<div style="flex:1;min-width:300px;border:1px solid #c0392b;border-radius:8px;padding:10px">
<b style="color:#c0392b">修正前</b>
<ol style="margin:6px 0 0 16px">
<li><code>assertRemoteAnswerCodecs</code>: offer と MIME 一致 → 通過</li>
<li><code>planRemoteRtpCodecs</code>: local = <code>pendingLocalOfferCodecs</code> = [VP8]</li>
<li><code>transceiver.codecs</code> = [VP8] (送受信で 1 集合)</li>
<li style="color:#c0392b"><b>H264 は破棄され、VP8 で送信</b></li>
</ol>
</div>
<div style="flex:1;min-width:300px;border:1px solid #27ae60;border-radius:8px;padding:10px">
<b style="color:#27ae60">修正後</b>
<ol style="margin:6px 0 0 16px">
<li><code>resolveAnswerCodecs</code> が検証と適用の両方で呼ばれる</li>
<li>受信集合 = <code>pairCodecs(offer, answer)</code> = [VP8]</li>
<li>送信集合 = <code>pairCodecs(config ∩ source, answer)</code> = [H264, VP8]</li>
<li style="color:#27ae60"><b>H264 で送信。受信 PT は VP8 のまま</b></li>
</ol>
</div>
</div>

図の要点: 分岐点は 2 と 3 です。1 つだった `transceiver.codecs` を、送信用 (`sendCodecs`) と受信用 (`codecs`) に分けました。受信側に H264 の PT が登録されないので、受信設定が誤って広がることはありません。

## 2. 主要変更

- **判定の一本化**: [packages/webrtc/src/negotiation/answerCodecs.ts:351](review-file:packages/webrtc/src/negotiation/answerCodecs.ts:351) の `resolveAnswerCodecs()` が、answer / pranswer の m-line ごとに `{ send, receive }` を返すか、`InvalidAccessError` / `NotSupportedError` を投げます。差分は [answerCodecs.ts](review-diff:packages/webrtc/src/negotiation/answerCodecs.ts) です。
- **検証と適用が同じ計画を使う**: [descriptionValidation.ts:170](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:170) の `validateRemote` が `planRemoteRtpCodecs` の結果を返し、呼び出し側がそのまま適用します。`SDPManager.assertRemoteAnswerCodecs` の MIME 判定は [sdpManager.ts](review-diff:packages/webrtc/src/sdpManager.ts) から削除しました。検証は通るのに適用で落ちる、という食い違いが起きません。
- **送信・受信集合の分離**: [rtpTransceiver.ts:93](review-file:packages/webrtc/src/media/rtpTransceiver.ts:93) の `sendCodecs` (`@internal`) を追加しました。snapshot / rollback にも含めています ([差分](review-diff:packages/webrtc/src/media/rtpTransceiver.ts))。送信側は [transceiverManager.ts:997](review-file:packages/webrtc/src/transceiverManager.ts:997) で `sendCodecs` を使います。
- **`getParameters().codecs`**: [rtpSender.ts:1640](review-file:packages/webrtc/src/media/rtpSender.ts:1640) が、交渉済みの送信集合を W3C の辞書 (`sdpFmtpLine` あり、`rtcpFeedback` なし) で返します。交渉前は `[]`、rollback で元に戻ります ([差分](review-diff:packages/webrtc/src/media/rtpSender.ts))。
- **`setCodecPreferences` の辞書変換**: [codec.ts](review-diff:packages/webrtc/src/media/codec.ts) の `cloneCodecParameters` が `rtcpFeedback` のない辞書を受け付けます。以前は `undefined.map` で `TypeError` でした。
- **WPT 周辺**: [browserConfig.ts](review-diff:packages/webrtc/tools/wpt-runner/browserConfig.ts) に H264 を追加し、[dummyMedia.ts](review-diff:packages/webrtc/tools/wpt-runner/dummyMedia.ts) に H264 を送る WPT 専用ダミーソースを置きました。`src` のダミー (VP8 固定) は変えていません。[baseline.json](review-diff:packages/webrtc/wpt/baseline.json) に `additional-codecs.html` と `RTCRtpParameters-codecs.html` の 4 サブテストを追加しました。

## 3. 判断理由

| 論点 | 採用 | 採らなかった案 |
| --- | --- | --- |
| 共通 codec がない answer | 送信可能なら受け入れる (Chrome / Firefox / Safari と同じ。RFC 9429 §5.3.1 の MUST は answer を生成する側の制約) | 厳格に拒否し続ける、方向を見る厳格ルール |
| 挙動の切り替え | `src` の既定挙動として常に有効 (compatibility オプションなし)。AGENTS の Do 5 が求めるのは WPT 専用の「より厳格な」挙動で、今回は逆 | オプションで分ける |
| 内部表現 | `codecs` は受信集合の意味のまま、`sendCodecs` を追加 | 全 53 箇所の `codecs` 参照を書き換える |
| `codecPreferences` | 送信候補を絞らない (受信と offer の優先順位であり、送信可否は capability と source で決まる) | 送信にも適用する |
| 受信専用 codec | 送信集合から除く (`canSendCodec`) | answer の先頭にあれば送る |

## 4. レビュアーが確認すべき点

- **挙動変更**: これまで `InvalidAccessError` だった answer が受け入れられます。changelog に記載済みです ([changelog.md](review-diff:changelog.md))。拒否条件は「構成済み codec と MIME が 1 つも一致しない」(#705) と「送受信とも空」に残ります。
- **拒否時の状態不変**: 検証が状態を変える前に走ること (`validateRemote`) を確認してください。
- **対象外のままの挙動**: answerer 側の送信 codec の順序、track source が H264 で preferences が VP8 のときの offer 生成エラーは変えていません (別チケット)。
- **公開 API**: `getParameters()` の返り値に `codecs` が増えました ([doc/classes/RTCRtpSender.md](review-diff:doc/classes/RTCRtpSender.md))。`setParameters` の codecs 検証、`headerExtensions` などは未実装です。
- **WPT 構成の影響**: 全 WPT の SDP に H264 が加わるため、baseline の退行確認が必要です。
- **テスト**: 個別テストは [answerCodecs.test.ts](review-file:packages/webrtc/tests/media/answerCodecs/answerCodecs.test.ts) と [answerCodecsSendOrder.test.ts](review-file:packages/webrtc/tests/media/answerCodecs/answerCodecsSendOrder.test.ts)、property は [answerCodecsProperty.test.ts](review-file:packages/webrtc/tests/pbt/answerCodecs/answerCodecsProperty.test.ts) にあります。wire mutation は [wireMutations.ts](review-diff:packages/webrtc/tests/pbt/model/wireMutations.ts) です。

## 5. 検証結果

この解説文書の作成作業では、テストやビルドを実行していません。HEAD (`4fcbe63d2`) の実行結果は、このセッションでは確認していません。チケットの完了条件に挙がっている次のコマンドの結果は、CI またはレビュー履歴で確認してください。

- `npm run type`、`packages/webrtc` の `npm test`
- `npm run pbt:deep -- --baseline <develop>` (`0 confirmed` が条件)
- `npm run wpt` (フル実行 10 回の安定確認を含む)
- `tools/negotiation-diff --check`、`npm run test:interop-develop`
- `npm run test:types --workspace import-test`、`npm run doc:check`
