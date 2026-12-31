## 背景・妥当性

下流 [Pocketwright fffcc885](https://github.com/jeremychan/pocketwright/commit/fffcc8850cee02181ac932fb131f74c82accae09)（werift 0.29.4）では、DataChannelのopen通知待ちで画面が黒くなる事象に対して、peerを即時登録し、readyStateで送信をガードする回避策が追加された。

その事象そのものは下流と同じブラウザ構成での再現には至っていない。関連する **datachannel通知をawaitした後のopenイベント取りこぼし** は #975 で修正され、v0.29.5および最新developで解消を確認した。一方、実通信で別のWebRTC API互換性差分が残っている。

## 仕様と現状

[WebRTC-PC §6.2.3 Announcing a data channel instance](https://w3c.github.io/webrtc-pc/#announcing-a-data-channel-instance) では、リモート起点チャネルのreadyStateをopenにしてからdatachannelイベントを発火し、その後にopenイベントを通知する。これによりイベントハンドラー内から即座に送信できる。

develop [a0573c73](https://github.com/shinyoshiaki/werift-webrtc/commit/a0573c73377dcabb0a7392d1dbf4929941946a03) では [sctp.ts L817–836](https://github.com/shinyoshiaki/werift-webrtc/blob/a0573c73377dcabb0a7392d1dbf4929941946a03/packages/webrtc/src/transport/sctp.ts#L817-L836) の順序が逆で、初期状態connectingのchannelを通知した後にsetReadyStateFromRemote()を呼ぶ。[dataChannel.ts L294–323](https://github.com/shinyoshiaki/werift-webrtc/blob/a0573c73377dcabb0a7392d1dbf4929941946a03/packages/webrtc/src/dataChannel.ts#L294-L323) は状態変更とopen通知の遅延を一体で行う。

### 実測（Node.js 24.24、ローカルUDP、両端werift）

接続前に作成するin-bandチャネルと、SCTP確立後に追加するin-bandチャネルの2条件。各バージョン・条件で実際に両PCがconnected、チャネルがopenとなった。

| バージョン | datachannelハンドラー内の状態 | ハンドラー内でreadyState === "open"を条件に送信 | ハンドラー内で同期的にonopen登録 | microtaskでonopen登録 |
|--|--|--|--|--|
| 0.29.4 | connecting（2/2） | 送信されない（2/2） | 通知あり（2/2） | 通知なし（2/2） |
| 0.29.5 | connecting（2/2） | 送信されない（2/2） | 通知あり（2/2） | 通知あり（2/2） |
| develop a0573c73 | connecting（2/2） | 送信されない（2/2） | 通知あり（2/2） | 通知あり（2/2） |

developにおける観測イベント列: `datachannel:connecting → microtask:open → open:open → message:first`。
同期登録したonopenで送信したackは到着した。仕様準拠のreadyStateガードをするアプリはdatachannelハンドラーで送信をスキップする。

最小再現の核心:
```ts
const config = {
  iceServers: [],
  iceInterfaceAddresses: { udp4: "127.0.0.1" },
  iceAdditionalHostAddresses: ["127.0.0.1"],
  iceUseIpv6: false,
};
const a = new RTCPeerConnection(config);
const b = new RTCPeerConnection(config);
b.ondatachannel = ({ channel }) => {
  console.log(channel.readyState); // 実際: connecting、期待: open
  if (channel.readyState === "open") channel.send("sync");
  channel.onopen = () => channel.send("ack");
};
const ch = a.createDataChannel("probe");
ch.onmessage = (e) => console.log(String(e.data));
await a.setLocalDescription(await a.createOffer());
await b.setRemoteDescription(a.localDescription!);
await b.setLocalDescription(await b.createAnswer());
await a.setRemoteDescription(b.localDescription!);
// 実通信で ack のみ届く。期待は sync と ack。
```

## 対応案

- リモートDCEP OPEN処理で公開readyStateをopenにしてからdatachannel通知を行う。openイベント自体は別タスクで通知し、#975の修正を維持する。
- DCEP ACKを先行してキューに積む既存のclose順序・stream parity・リスナー例外隔離を保持する。stateChange/stateChangedの独自APIの発火順序や、datachannelハンドラーでcloseされた場合にopenイベントを発火させないことも確認する。
- 互換挙動を `compatibility: "standard"` を含め検証し、リモート起点とローカル起点の処理を混同しない。

## 回帰テスト

- リモート起点のdatachannelハンドラー内でreadyStateがopenかつopenイベントが未通知。
- 同期登録、microtask/await後登録、直ちに送信するケース、およびopen→message順序。
- datachannelハンドラー内でsend→close、closeのみ、PC close、リスナー例外。
- WPT [RTCPeerConnection-ondatachannel.html](https://github.com/web-platform-tests/wpt/blob/master/webrtc/RTCPeerConnection-ondatachannel.html) の「Data channel event should fire when new data channel is announced to the remote peer」を再確認。現行baselineにこのsubtestのPASSはない。今回WPTブラウザ実行は未実施。

## 重複確認

#495（close後の別チャネル開始・SCTP停止）、#815/#823（stream ID parity）、#919（ローカル起点でDCEP ACKより先着したデータ）、#829（binaryType等）、#927/#975（DTLS再確立・openイベントのタスク化）は別。今回の対象は **リモート起点のdatachannel通知時点のreadyState** に限定する。