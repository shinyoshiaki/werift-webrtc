## 背景
下流の [react-x11-components #3745](https://github.com/sidorares/react-x11-components/pull/3745) は、ページのトラックIDからmedia-source統計を引けない問題を、realm内のIDマッピングで回避している。このマッピング自体は下流固有だが、werift本体にも独立したトラックの識別子・統計ライフサイクルの問題がある。

## 最新developでの確認
70f3031119556dca9ead2a62fb0ff4ab73f43543（Node.js 24、ローカルで外部通信なし）にて以下の操作で再現した。

```ts
const pc = new RTCPeerConnection({ iceServers: [] });
const a = new MediaStreamTrack({ kind: "audio", id: "original" });
const b = new MediaStreamTrack({ kind: "audio", id: "replacement" });
const sender = pc.addTrack(a);
const mediaSources = async () =>
  [...(await pc.getStats()).values()].filter(s => s.type === "media-source");
console.log(a.id, await mediaSources());
await sender.replaceTrack(b);
console.log(b.id, await mediaSources());
await sender.replaceTrack(null);
await sender.replaceTrack(b);
console.log(await mediaSources());
await pc.close();
```

実際の動作:
- addTrackで指定したa.idがsender.trackIdに書き換わる。
- replaceTrackで、別のb.idも同じsender.trackIdへ書き換わり、media-source統計のid/trackIdentifierが同じになる。
- replaceTrack(null)でmedia-source統計が消えた後、同じtrackをattachし直すと統計idが再利用される。
- bを別のPeerConnectionにもaddTrackするとb.idが再び書き換わり、最初のPeerConnectionのmedia-source.trackIdentifierまで変わる。

実装上、[registerTrack](https://github.com/shinyoshiaki/werift-webrtc/blob/70f3031119556dca9ead2a62fb0ff4ab73f43543/packages/webrtc/src/media/rtpSender.ts#L706-L729) はtrack.idを上書きし、[SenderStatistics.collect](https://github.com/shinyoshiaki/werift-webrtc/blob/70f3031119556dca9ead2a62fb0ff4ab73f43543/packages/webrtc/src/media/sender/senderStats.ts#L217-L253) は送信側のtrackIdからmedia-sourceのidを生成する。

## 期待動作・方針
[Media Capture and Streams](https://www.w3.org/TR/mediacapture-streams/#dom-mediastreamtrack-id) および [WebRTC Stats §8.11](https://www.w3.org/TR/webrtc-stats/#dom-rtcmediasourcestats) に合わせ、JS上のtrack.idと、SDP/MSIDやRTP送信ストリーム用の識別子を分離する。
- addTrack/replaceTrackはアプリに公開されたtrack.idを上書きしない。既存のSDPやRTP連続性との互換性を維持する。
- media-source.trackIdentifierを実際のtrack.idと一致させる。media-sourceのidはPeerConnection内でtrackのattach期間に対応し、同一trackが複数senderにattachされている間は共有する。全senderからdetachされてからreattachされた場合は新規の統計オブジェクトとする。
- outbound-rtpのmediaSourceIdが現在のsourceを参照し、送信側の既存RTP統計ID/カウンターは不必要に変更しない。
- 現行weriftのmedia-sourceは音声のエネルギー等をまだ報告しておらず、下流全WPTの成功を保証するものではない。カウンター実装を将来加える場合はこのsourceのライフサイクルに従う。

## テスト
明示ID保持、replaceTrack、detach→reattach、別PCへの同一trackの追加、同じPCでの同一trackを複数senderから参照可能な場合の統計共有を確認。既存のgetStats/ネゴシエーション/RTP連続性テストも維持する。