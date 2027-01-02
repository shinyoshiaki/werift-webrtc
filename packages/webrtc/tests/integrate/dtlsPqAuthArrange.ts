import { expect, vi } from "vitest";
import { RtpHeader, RtpPacket } from "../../../rtp/src";
import {
  type DtlsPeerAuthentication,
  DtlsVersion,
  MediaStreamTrack,
  RTCDtlsTransport,
  type RTCIceCandidate,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import type { SdpHpkeKeys } from "../../src/transport/sdp-hpke";
import { waitForConnectionState, waitUntil } from "../utils";
import { transportStatsOf } from "./warpArrange";

/**
 * Shared Arrange of the experimental `dtls.experimentalPeerAuthentication` tests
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
      ...(peerAuthentication ? { experimentalPeerAuthentication: peerAuthentication } : {}),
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
 * the description with its m-line and ICE generation, also for those a later
 * offer adds; the candidates of a rolled back ICE restart never arrive.
 */
export function trickleAfterDescription(
  from: RTCPeerConnection,
  to: RTCPeerConnection,
) {
  let queued: RTCIceCandidate[] = [];
  const flush = () => {
    const sdp = to.remoteDescription?.sdp ?? "";
    const ready = queued.filter(
      ({ sdpMid, usernameFragment }) =>
        sdp.includes(`a=mid:${sdpMid}\r\n`) &&
        (!usernameFragment ||
          sdp.includes(`a=ice-ufrag:${usernameFragment}\r\n`)),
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

/**
 * Append an m-line of a media type werift does not support, with the ICE
 * parameters of the first one; port 0 marks it `a=bundle-only`.
 */
export function addUnsupportedMedia(
  sdp: string,
  { port, inGroup }: { port: number; inGroup: boolean },
) {
  const lines = [
    `m=unicorns ${port} UDP/TLS/RTP/SAVPF 96`,
    "c=IN IP4 0.0.0.0",
    ...sdp.match(/^a=ice-(ufrag|pwd):.*$/gm)!.slice(0, 2),
    "a=setup:actpass",
    "a=mid:unicorns",
    ...(port === 0 ? ["a=bundle-only"] : []),
    "",
  ];
  const added = sdp + lines.join("\r\n");
  return inGroup
    ? added.replace(/^(a=group:BUNDLE .*)$/m, "$1 unicorns")
    : added;
}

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

/** `pc`'s DTLS transport does not start before `release()`. */
export function holdDtlsStart(pc: RTCPeerConnection) {
  const [transport] = pc.dtlsTransports;
  const start = transport.start.bind(transport);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const delayed = vi
    .spyOn(transport, "start")
    .mockImplementation(() => released.then(start));
  return {
    transport,
    release,
    /** ICE connected, so the connection asked for the start. */
    requested: () => delayed.mock.calls.length > 0,
  };
}

/**
 * Video sent and received by `pc` over several exchanges: `send` numbers its
 * packets, because SRTP drops a repeated sequence number as a replay.
 */
export function addNumberedVideo(pc: RTCPeerConnection) {
  const { track, transceiver } = addVideo(pc);
  const received: string[] = [];
  transceiver.onTrack.subscribe((remote) => {
    remote.onReceiveRtp.subscribe((rtp) =>
      received.push(rtp.payload.toString()),
    );
  });
  let sequenceNumber = 0;
  const send = (payload: string) =>
    track.writeRtp(
      new RtpPacket(
        new RtpHeader({ sequenceNumber: sequenceNumber++ }),
        Buffer.from(payload),
      ).serialize(),
    );
  return { send, received };
}

type NumberedVideo = ReturnType<typeof addNumberedVideo>;

/** Send `payload` both ways every 20 ms until both sides got it. */
export async function exchangeMedia(
  a: NumberedVideo,
  b: NumberedVideo,
  payload: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  const missing = () =>
    [a, b].filter(({ received }) => !received.includes(payload)).length;
  while (missing() > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `media "${payload}" did not arrive in ${missing()} direction(s)`,
      );
    }
    a.send(payload);
    b.send(payload);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Hand `bytes` to `transport` as received on a path ICE authenticated. */
export function injectDatagram(transport: RTCDtlsTransport, bytes: Buffer) {
  const remoteAddr = ["127.0.0.1", 9] as const;
  (
    transport as unknown as { onIceDatagram(context: object): void }
  ).onIceDatagram({
    bytes,
    source: remoteAddr,
    protocol: undefined,
    pair: { protocol: undefined, remoteAddr },
    generation: transport.iceTransport.connection.generation,
    authenticated: true,
  });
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
  const { transport, release, requested } = holdDtlsStart(receiver);
  await negotiateRewriting(sender, receiver);
  await waitUntil(
    () => requested() && sender.dtlsTransports[0].state === "connecting",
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

/**
 * Assert: the side that detects the mismatch fails. The other one may still be
 * retransmitting (DTLS ignores unauthenticated plaintext alerts), but neither
 * connects nor reports an authenticated peer.
 */
export async function expectNeverConnected(...pcs: RTCPeerConnection[]) {
  await Promise.any(
    pcs.map((pc) => waitForConnectionState(pc, "failed", 15_000)),
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const pc of pcs) {
    expect(["failed", "connecting"]).toContain(pc.connectionState);
    expect(["failed", "connecting"]).toContain(pc.dtlsTransports[0].state);
    expect((await transportStatsOf(pc)).warpPeerAuthentication).toBeUndefined();
  }
}

/** Rewrite that adds a valid fingerprint line of an unrelated certificate. */
export async function fingerprintAdder() {
  const certificate = await RTCDtlsTransport.generateCertificate();
  const [{ algorithm, value }] = certificate.getFingerprints();
  return (sdp: string) =>
    sdp.replace(
      /^a=setup:/m,
      `a=fingerprint:${algorithm} ${value}\r\na=setup:`,
    );
}

/** The key bytes of an SDP HPKE exchange (not copies). */
export const keyBytesOf = ({ psk, srtp }: Required<SdpHpkeKeys>) => [
  psk.key,
  srtp.localKey,
  srtp.localSalt,
  srtp.remoteKey,
  srtp.remoteSalt,
];

export const isErased = (key: Buffer) => key.every((byte) => byte === 0);
