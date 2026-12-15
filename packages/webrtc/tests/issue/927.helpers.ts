/**
 * Issue #927 (SDP 再交渉で fingerprint が変わったら新しい DTLS association を
 * 確立する、RFC 8842 section 3.1) のテストで共有する Arrange / Act の部品。
 *
 * 3 つの werift PeerConnection を使う:
 * - `a`: handover する側。`old` と接続済みで、`b` へ切り替える。
 * - `old`: 最初の相手 (切替前の association の peer)。
 * - `b`: 新しい相手。PeerConnection ごとに別の証明書を持つ
 *   (`certificateScope: "standard"`)。
 *
 * description と candidate はすべて werift 自身が生成したもの。`a=setup` と
 * `a=fingerprint` の書き換えは、DTLS role の行と認証失敗の行を作るためだけに
 * 使う。
 */
import { createHash } from "node:crypto";

import { expect } from "vitest";

import {
  DtlsVersion,
  MediaStreamTrack,
  type RTCDataChannel,
  type RTCDtlsTransport,
  RTCPeerConnection,
  type RTCRtpTransceiver,
} from "../../src";
import { getSdpFingerprints } from "../fixture";
import type { NegotiationCase } from "../negotiation/harness/negotiationCase";
import {
  exemptFromContinuation,
  sdpCandidates,
  waitForChannelState,
  waitUntil,
  withoutCandidates,
} from "../negotiation/harness/negotiationTransactionUtils";

/** Which side starts the handover (RFC 8842 section 5.4). */
export type HandoverDirection = "caller" | "callee";

/** The DTLS role `a` takes in the new association. */
export type HandoverRole = "client" | "server";

type Config = NonNullable<ConstructorParameters<typeof RTCPeerConnection>[0]>;

export type HandoverBundlePolicy = "max-bundle" | "balanced" | "disable";

export type HandoverRow = {
  direction: HandoverDirection;
  role: HandoverRole;
  bundlePolicy: HandoverBundlePolicy;
};

/** direction × role × bundlePolicy (the transport matrix of #927). */
export const HANDOVER_MATRIX: HandoverRow[] = (
  ["caller", "callee"] as const
).flatMap((direction) =>
  (["server", "client"] as const).flatMap((role) =>
    (["max-bundle", "balanced", "disable"] as const).map((bundlePolicy) => ({
      direction,
      role,
      bundlePolicy,
    })),
  ),
);

export const handoverConfig = (config: Config = {}): Config => ({
  iceServers: [],
  iceUseDefaultStunServer: false,
  // PeerConnection ごとに別の証明書 (同じ証明書の別 peer は ICE restart と
  // 区別できない: tls-id を扱わないため)。
  certificateScope: "standard",
  ...config,
});

/** Every `a=setup` of `sdp` rewritten to `setup`. */
export const withSetup = (
  sdp: string,
  setup: "actpass" | "active" | "passive",
) => sdp.replace(/a=setup:\w+/g, `a=setup:${setup}`);

/** Every `a=fingerprint` of `sdp` replaced by those of `source`. */
export const withFingerprintsOf = (sdp: string, source: string) => {
  const [fingerprint] = getSdpFingerprints(source);
  return sdp.replace(/^a=fingerprint:.*$/gm, `a=fingerprint:${fingerprint}`);
};

/** The fingerprint value (`sha-256 AB:...`) of the first m-line of `sdp`. */
export const fingerprintOf = (sdp: string) => getSdpFingerprints(sdp)[0];

/** The DTLS transports a PeerConnection uses (deduplicated). */
export const dtlsTransportsOf = (pc: RTCPeerConnection) => [
  ...new Set(
    [
      ...pc.getTransceivers().map((t) => t.dtlsTransport),
      pc.sctp?.transport,
    ].filter((t): t is RTCDtlsTransport => !!t),
  ),
];

/**
 * The SDP fingerprints (`sha-256 AB:...`) of the certificates
 * `getRemoteCertificates()` returns for `transport`.
 */
export const remoteCertificateFingerprints = (transport: RTCDtlsTransport) =>
  transport
    .getRemoteCertificates()
    .map(
      (der) =>
        `sha-256 ${createHash("sha256")
          .update(Buffer.from(der))
          .digest("hex")
          .toUpperCase()
          .match(/../g)!
          .join(":")}`,
    );

/**
 * Records the state changes of each DTLS transport and of the connection,
 * and what `getRemoteCertificates()` returns at each DTLS state change.
 */
export function recordStates(pc: RTCPeerConnection) {
  const transports = dtlsTransportsOf(pc);
  const dtls = new Map<RTCDtlsTransport, string[]>(
    transports.map((t) => [t, []]),
  );
  const certificates = new Map<RTCDtlsTransport, string[][]>(
    transports.map((t) => [t, []]),
  );
  for (const transport of transports) {
    transport.onStateChange.subscribe((state) => {
      dtls.get(transport)!.push(state);
      certificates
        .get(transport)!
        .push(remoteCertificateFingerprints(transport));
    });
  }
  const connection: string[] = [];
  pc.connectionStateChange.subscribe((state) => connection.push(state));
  return { transports, dtls, certificates, connection };
}

/** The remote certificate the stats report for `transport` (base64). */
export async function remoteCertificateOf(transport: RTCDtlsTransport) {
  const stats = await transport.getStats();
  const remote = stats.find(
    (s) => s.type === "certificate" && String(s.id).endsWith("remote"),
  ) as { base64Certificate?: string; fingerprint?: string } | undefined;
  return remote;
}

/**
 * Arrange: `a` connected to `old` with an audio transceiver both ways and a
 * DataChannel ("initial", created by `a`); `b` is a new PeerConnection with
 * its own certificate. Each description carries its candidates (gathering
 * completes before `setLocalDescription` resolves).
 */
export async function createHandoverPeers({
  bundlePolicy = "max-bundle",
  certificateScope = "standard",
  extraConfig = {},
}: {
  bundlePolicy?: HandoverBundlePolicy;
  certificateScope?: Config["certificateScope"];
  /** More PeerConfig for all three peers (e.g. SPED). */
  extraConfig?: Config;
} = {}) {
  const config = handoverConfig({
    bundlePolicy,
    certificateScope,
    ...extraConfig,
  });
  const a = new RTCPeerConnection(config);
  const old = new RTCPeerConnection(config);
  const b = new RTCPeerConnection(config);
  // old は handover で置き換わる相手: 接続の継続は a と b で確かめる。
  exemptFromContinuation(old, "the handover replaces this peer");
  const aAudio = new MediaStreamTrack({ kind: "audio" });
  const aTransceiver = a.addTransceiver(aAudio, { direction: "sendrecv" });
  const aChannel = a.createDataChannel("initial");

  await a.setLocalDescription(await a.createOffer());
  await old.setRemoteDescription(a.localDescription!);
  const oldTransceiver = old.getTransceivers()[0];
  const oldAudio = new MediaStreamTrack({ kind: "audio" });
  oldTransceiver.direction = "sendrecv";
  await oldTransceiver.sender.replaceTrack(oldAudio);
  const oldChannel = old.onDataChannel.watch(() => true);
  await old.setLocalDescription(await old.createAnswer());
  await a.setRemoteDescription(old.localDescription!);
  const [oldInitial] = await oldChannel;
  await waitForChannelState(aChannel, "open");
  await waitForChannelState(oldInitial, "open");

  return {
    a,
    b,
    old,
    aAudio,
    aTransceiver,
    aChannel,
    oldAudio,
    oldTransceiver,
    oldChannel: oldInitial,
    close: () => Promise.all([a.close(), b.close(), old.close()]),
  };
}

export type HandoverPeers = Awaited<ReturnType<typeof createHandoverPeers>>;

/**
 * Arrange: `a` connected to `old` (audio both ways and, with `dataChannel`,
 * an open DataChannel "initial"), without the third peer of a handover.
 */
export async function createConnectedPair({
  bundlePolicy = "max-bundle",
  dataChannel = true,
  audioCount = 1,
}: {
  bundlePolicy?: HandoverBundlePolicy;
  dataChannel?: boolean;
  /** Audio m-lines before the application one (MIDs 0, 1, ...). */
  audioCount?: number;
} = {}) {
  const config = handoverConfig({ bundlePolicy });
  const a = new RTCPeerConnection(config);
  const old = new RTCPeerConnection(config);
  const aAudio = new MediaStreamTrack({ kind: "audio" });
  a.addTransceiver(aAudio, { direction: "sendrecv" });
  for (let index = 1; index < audioCount; index++) {
    a.addTransceiver(new MediaStreamTrack({ kind: "audio" }), {
      direction: "sendrecv",
    });
  }
  const aChannel = dataChannel ? a.createDataChannel("initial") : undefined;
  await a.setLocalDescription(await a.createOffer());
  await old.setRemoteDescription(a.localDescription!);
  const oldChannel = old.onDataChannel.watch(() => true);
  await old.setLocalDescription(await old.createAnswer());
  await a.setRemoteDescription(old.localDescription!);
  const [oldInitial] = dataChannel ? await oldChannel : [undefined];
  if (aChannel) await waitForChannelState(aChannel, "open");
  if (oldInitial) await waitForChannelState(oldInitial, "open");
  await waitUntil(
    () =>
      a.connectionState === "connected" && old.connectionState === "connected",
    "a and old did not connect",
  );
  return {
    a,
    old,
    aAudio,
    aChannel,
    oldChannel: oldInitial,
    close: () => Promise.all([a.close(), old.close()]),
  };
}

/** `sdp` without any `a=fingerprint` line (session or media level). */
export const withoutFingerprints = (sdp: string) =>
  sdp.replace(/^a=fingerprint:[^\r\n]*\r?\n/gm, "");

/** `b`'s side of the audio m-line after it answered or offered. */
export async function prepareNewPeerMedia(
  b: RTCPeerConnection,
  sctpPort?: number,
) {
  if (sctpPort && b.sctp) {
    // b の SCTP が使う port (SDP の sctp-port と association の local port)。
    const sctp = b.sctp as unknown as {
      port: number;
      sctp: { port: number; localPort: number };
    };
    sctp.port = sctpPort;
    sctp.sctp.port = sctpPort;
    sctp.sctp.localPort = sctpPort;
  }
  const transceiver = b.getTransceivers()[0];
  const bAudio = new MediaStreamTrack({ kind: "audio" });
  // A session with a DataChannel only has no audio to send.
  if (!transceiver) return { bTransceiver: transceiver, bAudio };
  transceiver.direction = "sendrecv";
  await transceiver.sender.replaceTrack(bAudio);
  return { bTransceiver: transceiver, bAudio };
}

/**
 * Act: the handover up to the commit at `a`, through the case's operations
 * (the invariants run after each one).
 *
 * - `caller` (handover-datachannel.html): `a` offers again and `b` answers
 *   (new fingerprint and ICE credentials in the answer).
 * - `callee` (handover.html "initiated at callee"): `b` first answers `a`'s
 *   current offer to adopt its m-lines and MIDs (that round goes nowhere),
 *   then offers; `a` answers (new fingerprint and ICE credentials in the
 *   offer, ICE restart in the answer).
 *
 * `role` is the DTLS role `a` takes in the new association: the `a=setup`
 * of `b`'s answer / offer is rewritten when the default would give the
 * other role. `beforeCommit` runs just before the description that switches
 * `a` (its answer from `b`, or its own answer).
 */
export async function handover(
  c: NegotiationCase,
  { a, b }: Pick<HandoverPeers, "a" | "b">,
  {
    direction,
    role,
    rewriteForA = (sdp) => sdp,
    newPeerSctpPort,
  }: {
    /** The `sctp-port` b uses (a's old peer used 5000). */
    newPeerSctpPort?: number;
    direction: HandoverDirection;
    role: HandoverRole;
    /** Rewrites the description `a` receives (not the one `b` applies). */
    rewriteForA?: (sdp: string) => string;
  },
) {
  let bMedia!: Awaited<ReturnType<typeof prepareNewPeerMedia>>;
  if (direction === "caller") {
    const offer = await a.createOffer();
    await c.setLocal(a, offer);
    await c.setRemote(b, a.localDescription);
    bMedia = await prepareNewPeerMedia(b, newPeerSctpPort);
    const answer = await b.createAnswer();
    // b は actpass に active で答える (a は server)。a を client にするには passive。
    const sdp =
      role === "client" ? withSetup(answer.sdp, "passive") : answer.sdp;
    await c.setRemote(a, { type: "answer", sdp: rewriteForA(sdp) });
    await c.setLocal(b, { type: "answer", sdp });
  } else {
    await c.setRemote(b, a.currentLocalDescription);
    bMedia = await prepareNewPeerMedia(b, newPeerSctpPort);
    await c.setLocal(b, await b.createAnswer());
    const offer = await b.createOffer();
    // b の再 offer は自分の role (client) を書くので a は server で答える。
    // a を client にするには actpass にする。
    const sdp = role === "client" ? withSetup(offer.sdp, "actpass") : offer.sdp;
    await c.setLocal(b, { type: "offer", sdp });
    await c.setRemote(a, { type: "offer", sdp: rewriteForA(sdp) });
    const answer = await a.createAnswer();
    await c.setRemote(b, answer);
    await c.setLocal(a, answer);
  }
  return bMedia;
}

/**
 * Arrange: the caller handover up to `b`'s answer (`sctpPort` for `b`'s
 * SCTP), which `a` has not applied yet.
 */
export async function newPeerAnswer(
  c: NegotiationCase,
  { a, b }: Pick<HandoverPeers, "a" | "b">,
  sctpPort?: number,
) {
  await c.setLocal(a, await a.createOffer());
  await c.setRemote(b, a.localDescription);
  await prepareNewPeerMedia(b, sctpPort);
  return b.createAnswer();
}

/** The remote `sctp-port` the SCTP association of `pc` sends to. */
export const sctpRemotePortOf = (pc: RTCPeerConnection) =>
  (pc.sctp!.sctp as unknown as { remotePort: number }).remotePort;

/** The `m=application` a handover answer deferred (`SctpTransportManager`). */
export const deferredRemoteSctpOf = (pc: RTCPeerConnection) =>
  (pc as unknown as { sctpManager: { deferredRemoteSctp?: unknown } })
    .sctpManager.deferredRemoteSctp;

/** A DataChannel `b` creates after the handover, received and open at `a`. */
export async function openChannelFromNewPeer(
  a: RTCPeerConnection,
  b: RTCPeerConnection,
  label: string,
) {
  const received = a.onDataChannel.watch((channel) => channel.label === label);
  const bChannel = b.createDataChannel(label);
  const [aChannel] = await received;
  await waitForChannelState(aChannel, "open");
  await waitForChannelState(bChannel, "open");
  return { aChannel, bChannel };
}

/** Wait until every DTLS transport of `pc` is connected again. */
export async function waitForConnected(pc: RTCPeerConnection, ms = 10_000) {
  await waitUntil(
    () =>
      pc.connectionState === "connected" &&
      dtlsTransportsOf(pc).every((t) => t.state === "connected"),
    "the new association did not connect",
    ms,
  );
}

/**
 * The track `receiver` delivers the stream of `sender` on: a new remote SSRC
 * (the new peer's sender) gets its own track on the same receiver, as in any
 * renegotiation that changes the remote SSRC.
 */
export async function trackReceiving(
  receiver: RTCRtpTransceiver,
  sender: RTCRtpTransceiver,
) {
  await waitUntil(
    () => receiver.receiver.tracks.some((t) => t.ssrc === sender.sender.ssrc),
    "no track for the new peer's SSRC",
  );
  return receiver.receiver.tracks.find((t) => t.ssrc === sender.sender.ssrc)!;
}

/** Assert: `channel` reached `closed` (close event). */
export async function expectClosed(channel: RTCDataChannel) {
  await waitForChannelState(channel, "closed");
  expect(channel.readyState).toBe("closed");
}

/** SPED (DTLS 1.3 over the ICE Binding exchange) on every peer. */
export const SPED_CONFIG: Config = {
  sped: true,
  dtls: { protocolVersions: [DtlsVersion.V1_3] },
};

const midsOf = (sdp: string) =>
  [...sdp.matchAll(/^a=mid:(\S+)/gm)].map(([, mid]) => mid);

/** `sdp` without any ICE candidate: the receiver checks no new pair yet. */
export const withoutAllCandidates = (sdp: string) =>
  withoutCandidates(sdp, midsOf(sdp));

/** Every candidate `sdp` advertises, as addIceCandidate input. */
export const allCandidatesOf = (sdp: string) =>
  midsOf(sdp).flatMap((mid) => sdpCandidates(sdp, mid));

/**
 * Sends an RTP-shaped datagram (not SRTP-protected) from `pc` over the pair
 * its ICE selected now, below DTLS / SRTP: what the old peer's media looks
 * like to the transport that receives it. Returns a sender that keeps
 * using that pair after `pc`'s own DTLS transport closed.
 */
export function rawMediaSenderOf(pc: RTCPeerConnection) {
  const pair = dtlsTransportsOf(pc)[0].iceTransport.connection.nominated;
  if (!pair) throw new Error("no selected pair");
  return async (sequence: number) => {
    const packet = Buffer.alloc(12 + 20);
    packet[0] = 0x80;
    packet[1] = 111;
    packet.writeUInt16BE(sequence, 2);
    packet.writeUInt32BE(0x927, 8);
    await pair.protocol.sendData(packet, pair.remoteAddr);
  };
}

/**
 * `sdp` with the m-line of `mid` split out of its BUNDLE group (RFC 8843
 * section 7.5) and `rewrite` applied to that m-section only.
 */
export function withMidSplitOut(
  sdp: string,
  mid: string,
  rewrite: (section: string) => string,
) {
  const sections = sdp.split(/(?=^m=)/m);
  const index = sections.findIndex((section) =>
    new RegExp(`^a=mid:${mid}\r?$`, "m").test(section),
  );
  if (index < 1) throw new Error(`no m-line ${mid}`);
  sections[index] = rewrite(sections[index]);
  return sections.join("").replace(
    /^a=group:BUNDLE ([^\r\n]+)/m,
    (_, items: string) =>
      `a=group:BUNDLE ${items
        .split(" ")
        .filter((item) => item !== mid)
        .join(" ")}`,
  );
}

/** `section` with new ICE credentials (a new ICE generation of its own). */
export const withNewIceCredentials = (section: string, ufrag: string) =>
  section
    .replace(/^a=ice-ufrag:[^\r\n]+/m, `a=ice-ufrag:${ufrag}`)
    .replace(/^a=ice-pwd:[^\r\n]+/m, `a=ice-pwd:${ufrag}password1234567890`);
