import type {
  RTCDataChannel as WeriftRTCDataChannel,
  RTCErrorEvent as WeriftRTCErrorEvent,
} from "../dataChannel";
import type {
  MediaStream as WeriftMediaStream,
  MediaStreamTrack as WeriftMediaStreamTrack,
  RTCRtpReceiver as WeriftRTCRtpReceiver,
  RTCRtpSender as WeriftRTCRtpSender,
  RTCRtpTransceiver as WeriftRTCRtpTransceiver,
} from "../media";
import type { OverconstrainedError as WeriftOverconstrainedError } from "../overconstrainedError";
import type {
  RTCDataChannelEvent as WeriftRTCDataChannelEvent,
  RTCPeerConnection as WeriftRTCPeerConnection,
  RTCPeerConnectionIceErrorEvent as WeriftRTCPeerConnectionIceErrorEvent,
  RTCTrackEvent as WeriftRTCTrackEvent,
} from "../peerConnection";
import type { RTCSessionDescription as WeriftRTCSessionDescription } from "../sdp";
import type {
  RTCDtlsTransport as WeriftRTCDtlsTransport,
  RTCError as WeriftRTCError,
} from "../transport/dtls";
import type {
  RTCIceCandidate as WeriftRTCIceCandidate,
  RTCIceTransport as WeriftRTCIceTransport,
} from "../transport/ice";
import type { MediaDevices } from "./mediaDevices";

declare global {
  var RTCPeerConnection: typeof WeriftRTCPeerConnection;
  var RTCSessionDescription: typeof WeriftRTCSessionDescription;
  var RTCIceCandidate: typeof WeriftRTCIceCandidate;
  var RTCDataChannel: typeof WeriftRTCDataChannel;
  var MediaStream: typeof WeriftMediaStream;
  var MediaStreamTrack: typeof WeriftMediaStreamTrack;
  var RTCRtpSender: typeof WeriftRTCRtpSender;
  var RTCRtpReceiver: typeof WeriftRTCRtpReceiver;
  var RTCRtpTransceiver: typeof WeriftRTCRtpTransceiver;
  var RTCIceTransport: typeof WeriftRTCIceTransport;
  var RTCDtlsTransport: typeof WeriftRTCDtlsTransport;
  var RTCTrackEvent: typeof WeriftRTCTrackEvent;
  var RTCDataChannelEvent: typeof WeriftRTCDataChannelEvent;
  var RTCPeerConnectionIceErrorEvent: typeof WeriftRTCPeerConnectionIceErrorEvent;
  var OverconstrainedError: typeof WeriftOverconstrainedError;
  var RTCError: typeof WeriftRTCError;
  var RTCErrorEvent: typeof WeriftRTCErrorEvent;

  // Without lib.dom there is no global `MediaStreamTrack` / `MediaStream`
  // type; merging werift's classes keeps the type of a library's `.d.ts`
  // (for example `mediasoup-client`'s `track?: MediaStreamTrack`) and of the
  // application's own annotations.
  interface MediaStreamTrack extends WeriftMediaStreamTrack {}
  interface MediaStream extends WeriftMediaStream {}

  interface Navigator {
    mediaDevices: MediaDevices;
    userAgent: string;
  }

  var navigator: Navigator;

  // `window` and its event methods (`polyfills.window` / `windowEvents`):
  // browser code registers `beforeunload` there, and the application
  // dispatches it (`window.dispatchEvent(new Event("beforeunload"))`).
  // Declared as lib.dom does (`Window & typeof globalThis`, methods and
  // functions), so these declarations merge with lib.dom's instead of
  // conflicting with them.
  interface Window {
    addEventListener(
      ...args: Parameters<EventTarget["addEventListener"]>
    ): void;
    removeEventListener(
      ...args: Parameters<EventTarget["removeEventListener"]>
    ): void;
    dispatchEvent(event: Event): boolean;
  }
  var window: Window & typeof globalThis;
  function addEventListener(
    ...args: Parameters<EventTarget["addEventListener"]>
  ): void;
  function removeEventListener(
    ...args: Parameters<EventTarget["removeEventListener"]>
  ): void;
  function dispatchEvent(event: Event): boolean;
}
