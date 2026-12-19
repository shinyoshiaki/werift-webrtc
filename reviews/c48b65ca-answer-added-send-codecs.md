---
ide:
  viewer: review-document
  version: 1
  title: "answer が足した送信可能な codec を送り、受信は offer の範囲に留める"
  dock: right
  baseCommit: "69e545be531c486ee1cef0b44380af51a2072c29"
---
# answer が足した送信可能な codec を送り、受信は offer の範囲に留める

元の issue: [#948 [WebRTC] SDP Answer に追加された送信可能コーデックを正しく交渉する](https://github.com/shinyoshiaki/werift-webrtc/issues/948)

werift が offerer のとき、相手の answer が「offer には載っていないが、こちらも扱える codec」を先頭に追加したら、その codec で送信するようになりました。受信する codec は従来どおり offer で宣言した範囲を超えません。

たとえば、こちらの設定に H264 があり、offer には VP8 だけを載せた状況で、相手が `H264, VP8` の順で answer を返したとします。以前は H264 を候補から落として VP8 で送っていましたが、いまは H264 で送信し、受信は VP8 だけになります。既定構成のように設定が VP8 だけなら、この answer でも H264 は選ばれず VP8 のままです（[codec.ts:98](review-file:packages/webrtc/src/media/codec.ts:98)）。

## 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[acceptance.test.ts](review-file:packages/webrtc/tests/media/answerCodecs/acceptance.test.ts) が、実 werift PeerConnection 2 つ（loopback の ICE / DTLS / SRTP）と、WPT と同じ SDP 書き換えだけで、チケットの利用者から見える目的を確認します。テストは 4 件（モード展開で 8 実行）です。

| テスト | 確認すること |
| --- | --- |
| 3.1・3.4・7章: answer が先頭に追加した H264 で送信し、受信は offer の VP8 に留める | `getParameters().codecs[0]`・実 RTP の PT・`outbound-rtp` が H264、受信は VP8 と RTX だけ |
| 3.2・7章: offer と共通 codec がない H264 だけの answer を受け入れて送信し、受信経路は登録しない | H264 で送信し、受信集合・受信 table・track 配送が空 |
| ($mode) 3.1・7章: 送信できない追加 H264 は採用せず、共通の VP8 で送信する | `未構成` / `H264 profile 非互換` / `track source が VP8 固定` の 3 モードで送受信とも VP8 |
| ($mode) 3.2・7章: 受け入れられない answer は $error で拒否し、状態を変えずに正しい answer で続行できる | `MIME が一致しない` / `H264 format が非互換だけ` / `source 制約で送れない` の 3 モードでエラー種別・状態不変・正しい answer での続行 |

- 実行: `cd packages/webrtc && npx vitest run tests/media/answerCodecs/acceptance.test.ts`（約 4.3 秒、10 回連続実行して全て成功）
- 壊して確かめた箇所:
  - 送信候補を offer 済み codec だけに戻す（旧挙動）→ H264 送信と common codec なしの 2 件が失敗
  - 受信の format 互換チェックを外す → `H264 format が非互換だけ` の拒否が失敗
  - source 制約の `NotSupportedError` 判定を外す → `source 制約で送れない` の拒否が失敗
  - 受信集合を answer 全体にする → 6 件が失敗
  - `setCodecPreferences()` の W3C 辞書変換を壊す → 7 件が失敗
  - `getParameters().codecs` を常に空にする → 7 件が失敗
  - すべて一時的な書き換え後に元へ戻し、`src` に差分が残っていないことを確認
- 修正前の develop `5b5a3a8f9` に同じ受け入れテストを当てると 8/8 が失敗することも確認
- モードごとの違い: 送信できない H264 の拒否理由（未構成 / 非互換 format / source）と、answer 拒否のエラー（`InvalidAccessError` / `NotSupportedError`）を分けています。

## 1. 決め方は 2 つのルールだけ

| 対象 | 選び方 |
| --- | --- |
| **送信 codec** | answer の並び順で、この端点が送れる codec を探し、最初に見つかったものを使う。offer に載せていたかどうかは問わない。 |
| **受信 codec** | offer で宣言した codec と answer の共通部分だけを使う。answer が追加した codec や、offer にない形式は受信に登録しない。 |

送信候補に入る条件は、次のすべてを満たすことです。

- `PeerConfig.codecs`（または `RTCPeerConnection` の `codecs` 設定）に構成されている
- codec の `direction` が送信を含む（`recvonly` / `inactive` は送らない）
- track source が固定されている場合は、その source と互換
- answer の format と互換（`isCodecCompatible`。同じ MIME でも H264 の profile / packetization-mode や VP9 / AV1 の profile が違えば不可）
- `setCodecPreferences()` は送信候補を絞らない（offer と受信の優先順を決めるもの）

選んだ primary codec に、設定側の RTX と RED が対応していれば一緒に送ります。FEC は primary codec として扱いません。

## 2. 具体例: 設定 `[VP8, H264]`、offer `[VP8]`、answer `[H264, VP8]`

同じ入力で、修正前と修正後を比べます。

<div style="display:flex;gap:16px;flex-wrap:wrap;font-family:var(--review-font);font-size:13px;line-height:1.5;color:var(--review-fg)">
<div style="flex:1;min-width:300px;border:1px solid var(--review-danger);border-radius:10px;padding:12px;background:var(--review-surface)">
<div style="font-weight:700;color:var(--review-danger);margin-bottom:8px">修正前: H264 を捨てて VP8 で送る</div>
<div style="border:1px solid var(--review-border);border-radius:6px;padding:8px;margin-bottom:8px">
<div style="color:var(--review-muted);margin-bottom:4px">1. answer を受ける前</div>
<code>pendingLocalOfferCodecs = [VP8]</code><br>
offer に載せた codec だけを記憶している
</div>
<div style="text-align:center;color:var(--review-muted);margin:2px 0">↓</div>
<div style="border:1px solid var(--review-danger);border-radius:6px;padding:8px;margin-bottom:8px">
<div style="color:var(--review-muted);margin-bottom:4px">2. codec の照合</div>
answer の codec を offer の codec とだけ照合する<br>
<code>H264</code> は候補にないので<span style="color:var(--review-danger);font-weight:700">落ちる</span>
</div>
<div style="text-align:center;color:var(--review-muted);margin:2px 0">↓</div>
<div style="border:1px solid var(--review-danger);border-radius:6px;padding:8px">
<div style="color:var(--review-muted);margin-bottom:4px">3. 結果</div>
<code>transceiver.codecs = [VP8]</code> を送受信で共用<br>
<span style="color:var(--review-danger);font-weight:700">送信は VP8、受信も VP8</span>
</div>
</div>
<div style="flex:1;min-width:300px;border:1px solid var(--review-success);border-radius:10px;padding:12px;background:var(--review-surface)">
<div style="font-weight:700;color:var(--review-success);margin-bottom:8px">修正後: H264 で送り、受信は VP8 に保つ</div>
<div style="border:1px solid var(--review-border);border-radius:6px;padding:8px;margin-bottom:8px">
<div style="color:var(--review-muted);margin-bottom:4px">1. answer の検証と計画</div>
<code>validateRemote</code> → <code>planRemoteRtpCodecs</code> →<br>
<code>resolveAnswerCodecs()</code> が副作用なしで判定する
</div>
<div style="text-align:center;color:var(--review-muted);margin:2px 0">↓</div>
<div style="border:1px solid var(--review-success);border-radius:6px;padding:8px;margin-bottom:8px">
<div style="color:var(--review-muted);margin-bottom:4px">2. 送信と受信に分けて解決</div>
受信 = <code>pairCodecs(offer [VP8], answer)</code> → <code>[VP8]</code><br>
送信 = answer 順に「設定 <code>[VP8, H264]</code> から送れるもの」 → <span style="color:var(--review-success);font-weight:700"><code>[H264, VP8]</code></span>
</div>
<div style="text-align:center;color:var(--review-muted);margin:2px 0">↓</div>
<div style="border:1px solid var(--review-success);border-radius:6px;padding:8px">
<div style="color:var(--review-muted);margin-bottom:4px">3. 結果</div>
<code>sender.sendCodecs = [H264, VP8]</code> → <span style="color:var(--review-success);font-weight:700">H264 で送信</span><br>
<code>transceiver.codecs = [VP8]</code> → receiver / router は VP8 だけを受信
</div>
</div>
</div>

図の分かれ目は 2 の codec 解決です。修正前は offer の codec だけを候補にしていたため H264 が消えていました。修正後は送信用の候補を設定側から作り、answer の順に照合します。受信側は offer と answer の共通部分だけを残すので、H264 の payload type が receiver や router に登録されることはありません。

中心の実装は [answerCodecs.ts:351](review-file:packages/webrtc/src/negotiation/answerCodecs.ts:351) の `resolveAnswerCodecs()`、送信候補の選択は [answerCodecs.ts:222](review-file:packages/webrtc/src/negotiation/answerCodecs.ts:222) の `negotiateSendCodecSet()` です。

## 3. answer を受け取ってから送信に使うまで

1. **検証と適用で同じ計画を使う**: answer / pranswer が届くと、[descriptionValidation.ts:175](review-file:packages/webrtc/src/negotiation/descriptionValidation.ts:175) の `validateRemote` が [transceiverManager.ts:1152](review-file:packages/webrtc/src/transceiverManager.ts:1152) の `planRemoteRtpCodecs` を呼び、m-line ごとに `resolveAnswerCodecs()` の結果を得ます。検証は状態を変える前に行うので、拒否された answer は signaling state・sender・receiver・router を変えません。以前 `SDPManager` にあった answer codec の MIME 判定は削除し、判定をこの 1 箇所に集約しました（[sdpManager.ts](review-file:packages/webrtc/src/sdpManager.ts)）。
2. **送信と受信を別の配列で持つ**: [rtpTransceiver.ts:93](review-file:packages/webrtc/src/media/rtpTransceiver.ts:93) に送信用の `sendCodecs` を追加し、`setNegotiatedCodecs()`（[rtpTransceiver.ts:101](review-file:packages/webrtc/src/media/rtpTransceiver.ts:101)）で `codecs`（受信）と分けて保持します。`getLocalRtpParams()`（[transceiverManager.ts:993](review-file:packages/webrtc/src/transceiverManager.ts:993)）は `sendCodecs`、`getRemoteRtpParams()`（[transceiverManager.ts:1005](review-file:packages/webrtc/src/transceiverManager.ts:1005)）は `codecs` を使います。
3. **受信集合が空のときの後始末**: answer と offer に共通の受信 codec がなくなった m-line は、receiver の decode table を空にし、[transceiverManager.ts:1324](review-file:packages/webrtc/src/transceiverManager.ts:1324) で router の旧経路も消します。古い PT のパケットが残った経路へ流れ続けるのを防ぐためです。
4. **pranswer と rollback**: 最終 answer で送信形式が確定したセッションでは、pranswer は送信 codec をすぐには切り替えず、新しい codec を提案だけして最終 answer で確定します（[transceiverManager.ts:1298](review-file:packages/webrtc/src/transceiverManager.ts:1298)、[rtpSender.ts:607](review-file:packages/webrtc/src/media/rtpSender.ts:607)）。rollback では送信 codec・`getParameters().codecs`・送信形式の版と再送履歴を交渉前に戻します（[rtpSender.ts:527](review-file:packages/webrtc/src/media/rtpSender.ts:527)）。初回交渉の pranswer は従来どおり暫定的にその codec で送ります。

## 4. 受け入れ判定と挙動が変わる境界

answer の受け入れは、[answerCodecs.ts:330](review-file:packages/webrtc/src/negotiation/answerCodecs.ts:330) に書いた順で判定します。

1. answer の primary codec が、構成済みまたは offer 済み codec と MIME 単位で 1 つも合わない → `InvalidAccessError`（#705）
2. 送信できる codec がなく、交渉後の方向が送信を含み、固定の track source がある → `NotSupportedError`
3. 送信も受信もできる codec が残らない → `InvalidAccessError`
4. それ以外は受け入れる。送信だけ・受信だけの m-line も許す

知っておくと分かりやすい境界です。

- **既定構成は VP8 だけ**: 既定の video codec は `[useVP8()]` です（[codec.ts:98](review-file:packages/webrtc/src/media/codec.ts:98)）。そのため `H264, VP8` の answer が来ても H264 は送信に使われず VP8 のままです。H264 を送るには設定に H264 を足します。WPT runner は H264 を足しているので WPT では H264 が使われます（[browserConfig.ts:35](review-file:packages/webrtc/tools/wpt-runner/browserConfig.ts:35)）。
- **offer と共通 codec がない answer**: 送信できる codec があれば受け入れて、その codec で送ります（WPT `additional-codecs.html`）。送信も受信もできない answer は拒否します。
- **同じ MIME でも非互換な format**: H264 の profile / packetization-mode が違うだけの answer は、その format を送受信に使いません。その codec しかない answer は `InvalidAccessError` で拒否します。
- **answerer 側**: この変更は offerer が answer を適用する経路のことです。answerer が作る answer の codec の順番や、track source と `codecPreferences` の組み合わせで offer 生成が `NotSupportedError` になる既存挙動は変えていません。
- **受信専用 codec**: `direction: "recvonly"` の codec は answer の先頭にあっても送信しません。送信できる別の codec があればそれで送ります。

### Chrome ではこの状況は起きるか（SDP munging なし）

「offer には載っていないが、こちらも扱える codec が answer に追加される」状況は、Chrome ではどちらの役割かで答えが変わります。

| 役割 | SDP munging なしの通常交渉で起きるか | 理由 |
| --- | --- | --- |
| **Chrome が answerer**（Chrome が answer を作る） | 起きない | `createAnswer()` は remote offer に載っている codec とローカルの対応 codec を突き合わせ、共通するものだけを answer に載せる。`setCodecPreferences()` も codec を絞る・並べ替えるだけで、offer にない codec を追加しない。 |
| **Chrome が offerer**（Chrome が answer を受け取る） | 相手の実装次第で起きる | RFC 9429 / RFC 8829 は answer に「ローカルでサポートしているが offer にない format」を含めることを許しており（MAY）、Chrome はその answer の優先順に従って送信 codec を選べる。 |

- **Chrome 同士の通常交渉**: 両方が Chrome なら、answerer が offer にない codec を追加しないため起きません。
- **WPT `additional-codecs.html` の確認対象**: このテストは SDP munging で offer と実際に相手へ渡す offer をずらし、Chrome の **offerer 側**が answer の追加 codec を受け入れて送信 codec に使うことを確認しています。Chrome の answerer が通常交渉で追加 codec を生成する確認ではありません。
- **munging なしで起きる場合**: ゲートウェイや RFC の MAY に従ってローカル対応 codec を answer に追加する実装など、相手側が追加する場合です。
- **werift の既定構成**: 既定の video codec は VP8 だけなので、この状況でも H264 は使われず VP8 のままです。H264 を設定していて offer に載せていない場合に限り、answer の先頭の H264 が送信に使われます。

## 5. 公開 API と WPT 周辺の変更

- **`RTCRtpSender.getParameters().codecs`**: 適用した answer / pranswer が送信用に交渉した codec を W3C の辞書（`payloadType` / `mimeType` / `clockRate` / `channels?` / `sdpFmtpLine?`。`rtcpFeedback` は返さない）で返します（[rtpSender.ts:1640](review-file:packages/webrtc/src/media/rtpSender.ts:1640)）。適用前は `[]`、rollback で元に戻ります。offerer では remote answer の順、answerer では local answer の順です。
- **`setCodecPreferences()` の辞書入力**: `rtcpFeedback` を持たない `{ mimeType, clockRate, channels?, sdpFmtpLine? }` を受け付けるようにしました（[codec.ts:113](review-file:packages/webrtc/src/media/codec.ts:113)）。以前は `rtcpFeedback.map` で `TypeError` になっていました。
- **WPT runner**: browser config の video codec を VP8 → H264 の構成にし（[browserConfig.ts:35](review-file:packages/webrtc/tools/wpt-runner/browserConfig.ts:35)）、WPT 専用のダミー動画トラックが交渉で選ばれた codec の payload を送ります（[dummyMedia.ts:55](review-file:packages/webrtc/tools/wpt-runner/dummyMedia.ts:55)）。`additional-codecs.html` と `RTCRtpParameters-codecs.html` の対象サブテストを [baseline.json:53](review-file:packages/webrtc/wpt/baseline.json:53) に追加しました。
- **内部 API の整理**: `SDPManager.validateRemoteDescription()`、`RTCRtpSender.snapshotSendParams()` / `restoreSendParams()` は `@internal` になり、公開宣言とドキュメントから外れました。`TransceiverManager.planRemoteRtpCodecs()` / `setRemoteRTP()` は送受信の組 `NegotiatedCodecs` をやり取りします。

## 6. テストと検証

- 個別テスト: [answerCodecs.test.ts](review-file:packages/webrtc/tests/media/answerCodecs/answerCodecs.test.ts)（PeerConnection レベルの munging・BUNDLE・getParameters・dictionary・再 offer など）、[acceptance.test.ts](review-file:packages/webrtc/tests/media/answerCodecs/acceptance.test.ts)
- property: [answerCodecsProperty.test.ts](review-file:packages/webrtc/tests/pbt/answerCodecs/answerCodecsProperty.test.ts)（`resolveAnswerCodecs()` の送受信集合・受け入れ規則と固定行。旧 `answerCodecsSendOrder.test.ts` の固定例もここへ移動）、[codecHelpersProperty.test.ts](review-file:packages/webrtc/tests/pbt/codecHelpers/codecHelpersProperty.test.ts)、[wptDummyMediaProperty.test.ts](review-file:packages/webrtc/tests/pbt/wptDummyMedia/wptDummyMediaProperty.test.ts)、[wptBrowserConfigProperty.test.ts](review-file:packages/webrtc/tests/pbt/wptBrowserConfig/wptBrowserConfigProperty.test.ts)、model PBT の wire mutation は [wireMutations.ts](review-file:packages/webrtc/tests/pbt/model/wireMutations.ts)
- 実装コミット `4fcbe63d2` に対して実行済み: `npm run type`、`npm test --workspace packages/webrtc`（6119 passed / 218 skipped）、`npm run pbt:deep --workspace packages/webrtc -- --baseline <develop>`（`0 confirmed`）、`retransmissionHistory` の deep suite（`0 confirmed`）、`npm run wpt --workspace packages/webrtc`（退行 0）、`npm run build --workspace packages/webrtc && npm run test:types --workspace import-test`（0 errors）、`npm run doc:check`
- この文書の更新ではコードを変更していないため、テストは再実行していません。
