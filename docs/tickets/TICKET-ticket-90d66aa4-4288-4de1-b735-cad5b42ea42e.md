## 背景・下流での実例
[Rein #579](https://github.com/AOSSIE-Org/Rein/issues/579) では相手が SDP answer を返さないセッションでも ICE が completed となり、30 秒の handshake watchdog が解除されてセッションが残留する。下流の依存は werift ^0.25.0。下流側で connectionState を監視する回避策も提案されているが、ICE の状態自体にも問題がある。

## 最新 develop での妥当性
確認日: 2026-12-11 JST、commit ddbf9abfbac19a918e8f4545ec76bf2981edbfd1。
- [Connection.gatherCandidates()](https://github.com/shinyoshiaki/werift-webrtc/blob/ddbf9abfbac19a918e8f4545ec76bf2981edbfd1/packages/ice/src/ice.ts#L1098-L1129) は、ローカル候補収集後に state が new かつ checksBegun が false であれば completed を設定する。
- [RTCIceTransport](https://github.com/shinyoshiaki/werift-webrtc/blob/ddbf9abfbac19a918e8f4545ec76bf2981edbfd1/packages/webrtc/src/transport/ice.ts#L248-L253) は Connection の stateChanged を自身の状態に反映する。
- [SecureTransportManager.updateIceConnectionState()](https://github.com/shinyoshiaki/werift-webrtc/blob/ddbf9abfbac19a918e8f4545ec76bf2981edbfd1/packages/webrtc/src/secureTransportManager.ts#L766-L806) は全 ICE transport が completed/closed のとき PeerConnection の iceConnectionState を completed にして通知する。

W3C の completed は接続可能な候補ペアが見つかりチェック等が完了した状態であり、ローカル候補収集のみの完了は iceGatheringState の complete に相当する。相手の answer がない段階の completed は仕様に適合しない。
仕様: https://www.w3.org/TR/webrtc/#dom-rtcicetransportstate-completed

## 再現手順（最新 develop での実行は未実施）
RTCPeerConnection を1つ作り DataChannel を追加、createOffer と setLocalDescription を実行する。remote description/candidate は一切与えない。候補収集が complete になったとき iceConnectionState と iceConnectionStateChange を確認する。現コードから completed の通知が発生する経路が確認できる。

## 対応方針
- ローカル候補収集と connectivity check の状態を分離し、接続可能なペアがないまま connected/completed を公開しない。
- gathering 完了通知、SDP の候補出力、Trickle ICE、ICE restart、early check、BUNDLE の状態集約を維持する。
- checksStarted/checksBegun を参照している既存内部ロジックおよびテストを棚卸しし、従来の completed 前提を修正する。
- 未応答 offer、正常な answer/接続、restart、close、複数 transport で回帰テストを追加する。

既存 Issue/PR を ICE completed、gathering、state、offer 等で検索したが同一問題の起票は見つからなかった。#878 は非同期 gathering の提案であり別件。静的解析による判定で、最新 develop の動作試験は未実施。