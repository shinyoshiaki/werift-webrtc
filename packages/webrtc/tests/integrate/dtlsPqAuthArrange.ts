import { vi } from "vitest";
import { RtpHeader, RtpPacket } from "../../../rtp/src";
import {
  type DtlsPeerAuthentication,
  DtlsVersion,
  MediaStreamTrack,
  type RTCIceCandidate,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import { waitUntil } from "../utils";

/**
 * Shared Arrange of the experimental `dtls.peerAuthentication` tests
 * (ML-DSA-44 certificates, SDP HPKE).
 */

/** Local-only config of a mode with the hybrid key exchange. */
export function peerAuthenticationConfig(
  peerAuthentication: DtlsPeerAuthentication | undefined,
  extra: RTCPeerConnectionConfig = {},
): RTCPeerConnectionConfig {
  return {
    iceServers: [],
    iceUseDefaultStunServer: false,
    bundlePolicy: "max-bundle",
    ...extra,
    dtls: {
      protocolVersions: [DtlsVersion.V1_3],
      keyExchange: "hybrid-preferred",
      ...(peerAuthentication ? { peerAuthentication } : {}),
      ...extra.dtls,
    },
  };
}

export function createPeerAuthenticationPeers(
  a: DtlsPeerAuthentication | undefined,
  b: DtlsPeerAuthentication | undefined,
  extra: RTCPeerConnectionConfig = {},
) {
  const pc1 = new RTCPeerConnection(peerAuthenticationConfig(a, extra));
  const pc2 = new RTCPeerConnection(peerAuthenticationConfig(b, extra));
  return {
    pc1,
    pc2,
    close: () => Promise.allSettled([pc1.close(), pc2.close()]),
  };
}

type RewriteSdp = (sdp: string) => string;

/**
 * Trickle `from`'s candidates like ordered signaling: `to` gets one only after
 * the description with its m-line, also for an m-line a later offer adds.
 */
export function trickleAfterDescription(
  from: RTCPeerConnection,
  to: RTCPeerConnection,
) {
  let queued: RTCIceCandidate[] = [];
  const flush = () => {
    const sdp = to.remoteDescription?.sdp ?? "";
    const ready = queued.filter(({ sdpMid }) =>
      sdp.includes(`a=mid:${sdpMid}\r\n`),
    );
    queued = queued.filter((candidate) => !ready.includes(candidate));
    for (const candidate of ready) {
      to.addIceCandidate(candidate).catch((error) => {
        // Only a test that closed the connection meanwhile may lose one
        if (to.signalingState !== "closed") throw error;
      });
    }
  };
  from.onIceCandidate.subscribe((candidate) => {
    if (!candidate) return;
    queued.push(candidate);
    flush();
  });
  to.signalingStateChange.subscribe(flush);
}

/**
 * Offer / answer with trickled candidates; `rewrite` changes a description
 * between the peers (a signaling intermediary).
 */
export async function negotiateRewriting(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
  rewrite: { offer?: RewriteSdp; answer?: RewriteSdp } = {},
) {
  trickleAfterDescription(pc1, pc2);
  trickleAfterDescription(pc2, pc1);
  await pc1.setLocalDescription(await pc1.createOffer());
  const offer = (rewrite.offer ?? String)(pc1.localDescription!.sdp);
  await pc2.setRemoteDescription({ type: "offer", sdp: offer });
  await pc2.setLocalDescription(await pc2.createAnswer());
  const answer = (rewrite.answer ?? String)(pc2.localDescription!.sdp);
  await pc1.setRemoteDescription({ type: "answer", sdp: answer });
  return { offer, answer };
}

/** `a=hpke:<form>` values of an SDP, without the key material. */
export const hpkeFormsOf = (sdp: string) =>
  [...sdp.matchAll(/^a=hpke:(\S+)/gm)].map(([, form]) => form);

export const hasFingerprint = (sdp: string) => /^a=fingerprint:/m.test(sdp);

/** Change one character of the base64 key material of the `a=hpke:<form>` line. */
export const corruptHpkeKey = (form: "pk" | "enc") => (sdp: string) =>
  sdp.replace(
    new RegExp(`^(a=hpke:${form} .* .{40})(.)`, "m"),
    (_line, head: string, char: string) => head + (char === "A" ? "B" : "A"),
  );

export const removeLines = (pattern: RegExp) => (sdp: string) =>
  sdp
    .split("\r\n")
    .filter((line) => !pattern.test(line))
    .join("\r\n");

/** Video sent by `pc`; `received` resolves with the first RTP payload `pc` gets. */
export function addVideo(pc: RTCPeerConnection) {
  const track = new MediaStreamTrack({ kind: "video" });
  const transceiver = pc.addTransceiver(track);
  const received = new Promise<Buffer>((resolve) => {
    transceiver.onTrack.subscribe((remote) => {
      remote.onReceiveRtp.subscribe((rtp) => resolve(rtp.payload));
    });
  });
  return { track, transceiver, received };
}

/**
 * Drop every DTLS datagram (first byte 20..63, RFC 7983) `pc` sends until
 * `release()`; SRTP and STUN pass. DTLS retransmission recovers afterwards.
 */
export function blockDtls(pc: RTCPeerConnection) {
  const { connection } = pc.dtlsTransports[0].iceTransport;
  const original = connection.send;
  let blocked = 0;
  const spy = vi
    .spyOn(connection, "send")
    .mockImplementation(async (data: Buffer) => {
      if (data[0] >= 20 && data[0] <= 63) {
        blocked++;
        return;
      }
      return original.call(connection, data);
    });
  return { release: () => spy.mockRestore(), blocked: () => blocked };
}

/**
 * Connect ICE with video in both directions while `receiver`'s DTLS transport
 * does not start until `release()`. `sendEarly` sends RTP from `sender` and
 * resolves once `receiver` got all of it; `onRtp` sees what is delivered.
 */
export async function delayDtlsStart(
  sender: RTCPeerConnection,
  receiver: RTCPeerConnection,
  onRtp: (rtp: RtpPacket) => void,
) {
  const { track } = addVideo(sender);
  addVideo(receiver).transceiver.onTrack.subscribe((remote) => {
    remote.onReceiveRtp.subscribe((rtp) => onRtp(rtp));
  });
  const [transport] = receiver.dtlsTransports;
  const start = transport.start.bind(transport);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delayed = vi
    .spyOn(transport, "start")
    .mockImplementation(() => released.then(start));
  await negotiateRewriting(sender, receiver);
  await waitUntil(
    () =>
      delayed.mock.calls.length > 0 &&
      sender.dtlsTransports[0].state === "connecting",
    "ICE did not connect",
  );
  const sendEarly = async (payloads: readonly string[]) => {
    const before = transport.packetsReceived;
    payloads.forEach((payload, i) =>
      track.writeRtp(
        new RtpPacket(
          new RtpHeader({ sequenceNumber: i }),
          Buffer.from(payload),
        ).serialize(),
      ),
    );
    await waitUntil(
      () => transport.packetsReceived - before >= payloads.length,
      "the early SRTP did not arrive",
    );
  };
  return { transport, release, sendEarly };
}
