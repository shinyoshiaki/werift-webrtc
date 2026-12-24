GitHub Issue: https://github.com/shinyoshiaki/werift-webrtc/issues/985

## 背景
下流 [react-x11-components #3821](https://github.com/sidorares/react-x11-components/pull/3821) は、未知のmedia kindをweriftに渡すため、仮の audio m-section に置換し、answerで元に戻す処理を持つ。0.29.4で追加されたrtcp-fb検証に対して、置換後のm-lineと不整合なcodec属性を除去している。この属性不整合自体は下流側の問題であり、本IssueではSDP検証の緩和を求めない。

## 現行developで再現
[09e274a6](https://github.com/shinyoshiaki/werift-webrtc/commit/09e274a6dbc65b53cf7ca1e3894723f21c9428f0) / Node 24.24.0 / Vitestで次を確認。
```ts
const a = new RTCPeerConnection({ iceServers: [] });
const b = new RTCPeerConnection({ iceServers: [] });
a.addTransceiver("audio");
a.addTransceiver("video");
const offer = await a.createOffer();
await b.setRemoteDescription({
  type: "offer",
  sdp: offer.sdp.replace(/^m=video /m, "m=unicorns "),
});
const answer = await b.createAnswer();
```
現在はsetRemoteDescriptionで `OperationError: Unsupported media kind` となり、answer生成に進めない。実測1/1再現。正常な音声m-lineも一緒に拒否される。
- [descriptionValidation.ts L267–273](https://github.com/shinyoshiaki/werift-webrtc/blob/09e274a6dbc65b53cf7ca1e3894723f21c9428f0/packages/webrtc/src/negotiation/descriptionValidation.ts#L267-L273) は未知kindを明示的にthrow。
- [sdpManager.ts L1187–1188](https://github.com/shinyoshiaki/werift-webrtc/blob/09e274a6dbc65b53cf7ca1e3894723f21c9428f0/packages/webrtc/src/sdpManager.ts#L1187-L1188) もanswer生成時にthrow。

## 修正方針
[RFC 3264 §6](https://www.rfc-editor.org/rfc/rfc3264.html#section-6) のoffer/answer拒否規則、および [WPT unknown-media-types-negotiation.html](https://github.com/web-platform-tests/wpt/blob/38815ba225aac5315b7a87d3f9e300f48053e2e7/webrtc/protocol/unknown-media-types-negotiation.html) に沿い、対応していないmedia typeを含む有効なofferでは、そのm-sectionだけをport 0で拒否できるようにする。
- 元のmedia kind、proto、m-lineの順序とMIDを維持する。BUNDLEは既存の拒否規則に従う。
- 未知kindにはRTP transceiverやSCTP transportを作成しない。対応済みmedia/datachannelの交渉を継続する。
- 拒否後の再交渉・m-line再利用・rollback・BUNDLE状態の整合性を検証する。不正SDPやanswerのmedia type不一致は従来どおり拒否し、rtcp-fb等の検証は維持する。

## 受け入れ条件
- 上記の音声+未知kind offerでsetRemoteDescription/createAnswerが成功し、未知kindは同一MID・種類・位置でport 0、音声は接続可能。
- port 0で提示された未知kind、再交渉時の拒否維持、BUNDLEの妥当性およびWPTを確認。
- 既存の非対応codec処理（#705/#721）とは区別する。