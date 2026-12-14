import { useH264 } from "../../../src";
import {
  installPolyfill,
  type PolyfillTarget,
  PolyfillTargets,
} from "../../../src/polyfill";

const uninstall = installPolyfill({
  mediaRegister: [],
  peerConnectionConfig: { codecs: { video: [useH264()] } },
});
const pc = new RTCPeerConnection();
const stream = new MediaStream();
void navigator.mediaDevices.getUserMedia;
void navigator.userAgent;
void MediaStreamTrack;
uninstall();
void pc;
void stream;

// RTCSessionDescription の辞書形式と binaryType (#375)
const description = new RTCSessionDescription({ type: "offer", sdp: "" });
const json: { type: string; sdp: string } = description.toJSON();
declare const channel: InstanceType<typeof RTCDataChannel>;
channel.binaryType = "arraybuffer";
void json;

// lib.dom がなくても MediaStreamTrack / MediaStream を型として使える。
declare function produce(options: {
  track?: MediaStreamTrack;
}): Promise<{ track: MediaStreamTrack | null }>;
const track: MediaStreamTrack = new MediaStreamTrack({ kind: "audio" });
const typedStream: MediaStream = new MediaStream([track]);
void produce({ track });
void typedStream.getAudioTracks()[0]?.writeRtp;
void produce({ track }).then((producer) => {
  // @ts-expect-error 型情報が残っているので存在しないメンバーはエラーになる。
  void producer.track?.nonexistent;
});

// window のイベント (beforeunload) と対象ごとのオプトアウト。
window.addEventListener("beforeunload", () => {});
const notCanceled: boolean = window.dispatchEvent(new Event("beforeunload"));
void notCanceled;
// globalThis の関数としても呼べる (window = globalThis)。
const onUnload = () => {};
addEventListener("beforeunload", onUnload);
removeEventListener("beforeunload", onUnload);
const dispatched: boolean = dispatchEvent(new Event("beforeunload"));
void dispatched;
const target: PolyfillTarget = PolyfillTargets.windowEvents;
installPolyfill({
  mediaRegister: [],
  polyfills: { [target]: false, RTCPeerConnection: true, userAgent: false },
})();
installPolyfill({
  mediaRegister: [],
  // @ts-expect-error 知らない対象は型エラーになる。
  polyfills: { document: false },
});
