## 背景・妥当性
元報告: #927。別ピアへの引き継ぎで新しい証明書の fingerprint が含まれる answer を受けた際、ICE が成立しても新しい DTLS/SCTP が確立しないとの報告。[RFC 8842 §3.1、§5.4](https://www.rfc-editor.org/rfc/rfc8842.html#section-3.1) では fingerprint の変更・追加・削除を伴う offer/answer 交換では新しい DTLS association が必要。

最新 `develop` では [`start()`](https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/webrtc/src/transport/dtls.ts#L480-L496) が接続済みなら何もせず、[`setRemoteParams()`](https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/webrtc/src/transport/dtls.ts#L440-L458) は既存 association の証明書を再検証する。[SDP 検証](https://github.com/shinyoshiaki/werift-webrtc/blob/develop/packages/webrtc/src/negotiation/descriptionValidation.ts#L210-L233) にも条件付きの拒否がある。これらは新 association を作る処理ではない。報告と同じ状態遷移になるかは動的に未確認。

## 修正方針
- offer/answer の DTLS 継続・再確立の判断を BUNDLE の共有 transport 単位で行う。fingerprint 集合の実質的な差分と役割を交渉処理で判定し、通常の同一ピア・同一 fingerprint の ICE restart は別に扱う。RFC 8842 の `tls-id` とトランスポート再利用条件も合わせて確認し、新設を判別できない場合は旧 association に新しい認証情報を当てはめない。
- 新 association では新しい SDP に対する証明書検証と認証を維持したまま、DTLS/SRTP を新状態へ切り替える。SCTP は新しい DTLS 上で再確立し、旧ピアのチャネルやデータを持ち越さない。offer/answer の失敗・rollback で未確定の変更が現在の接続を壊さないようにする。
- 既存の fingerprint 不一致拒否を一律に解除しない。正しく交渉された新 association の作成と、証明書検証の失敗を区別する。

## 完了条件
別ピアへの切替後、新ピアの DataChannel が開きデータが往復する。同一 fingerprint の ICE restart、BUNDLE、rollback、切替先の認証失敗でも意図した挙動を保つ。報告の WPT `webrtc/protocol/handover-datachannel.html` を確認する。

現時点では develop の静的確認。元報告と同じ手順の実行・WPT は未実行。