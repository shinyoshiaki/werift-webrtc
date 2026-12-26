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
import type { SCTP } from "../../../sctp/src";
import { internalsOf } from "../../../sctp/tests/internals";

export type HandoverDirection = "caller" | "callee";

export type DtlsRoleOfAInNewAssociation = "client" | "server";

type Config = NonNullable<ConstructorParameters<typeof RTCPeerConnection>[0]>;

export type HandoverBundlePolicy = "max-bundle" | "balanced" | "disable";

export type HandoverRow = {
  direction: HandoverDirection;
  role: DtlsRoleOfAInNewAssociation;
  bundlePolicy: HandoverBundlePolicy;
};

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
  certificateScope: "standard",
  ...config,
});

export const withSetup = (
  sdp: string,
  setup: "actpass" | "active" | "passive",
) => sdp.replace(/a=setup:\w+/g, `a=setup:${setup}`);

export const withFingerprintsOf = (sdp: string, source: string) => {
  const [fingerprint] = getSdpFingerprints(source);
  return sdp.replace(/^a=fingerprint:.*$/gm, `a=fingerprint:${fingerprint}`);
};

export const fingerprintOf = (sdp: string) => getSdpFingerprints(sdp)[0];

export const dtlsTransportsOf = (pc: RTCPeerConnection) => [
  ...new Set(
    [
      ...pc.getTransceivers().map((t) => t.dtlsTransport),
      pc.sctp?.transport,
    ].filter((t): t is RTCDtlsTransport => !!t),
  ),
];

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

export async function remoteCertificateOf(transport: RTCDtlsTransport) {
  const stats = await transport.getStats();
  const remote = stats.find(
    (s) => s.type === "certificate" && String(s.id).endsWith("remote"),
  ) as { base64Certificate?: string; fingerprint?: string } | undefined;
  return remote;
}

export async function createHandoverPeers({
  bundlePolicy = "max-bundle",
  certificateScope = "standard",
  extraConfig = {},
}: {
  bundlePolicy?: HandoverBundlePolicy;
  certificateScope?: Config["certificateScope"];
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

export async function createConnectedPair({
  bundlePolicy = "max-bundle",
  dataChannel = true,
  audioCount = 1,
}: {
  bundlePolicy?: HandoverBundlePolicy;
  dataChannel?: boolean;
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

export const withoutFingerprints = (sdp: string) =>
  sdp.replace(/^a=fingerprint:[^\r\n]*\r?\n/gm, "");

export async function prepareNewPeerMedia(
  b: RTCPeerConnection,
  sctpPort?: number,
) {
  if (sctpPort && b.sctp) {
    const sctp = b.sctp as unknown as { port: number; sctp: SCTP };
    sctp.port = sctpPort;
    sctp.sctp.port = sctpPort;
    internalsOf(sctp.sctp).localPort = sctpPort;
  }
  const transceiver = b.getTransceivers()[0];
  const bAudio = new MediaStreamTrack({ kind: "audio" });
  if (!transceiver) return { bTransceiver: transceiver, bAudio };
  transceiver.direction = "sendrecv";
  await transceiver.sender.replaceTrack(bAudio);
  return { bTransceiver: transceiver, bAudio };
}

export type HandoverNegotiation = Pick<
  NegotiationCase,
  "setLocal" | "setRemote"
>;

export const directNegotiation: HandoverNegotiation = {
  setLocal: async (pc, description) => {
    await pc.setLocalDescription(description as never);
    return undefined;
  },
  setRemote: async (pc, description) => {
    await pc.setRemoteDescription(description as never);
    return undefined;
  },
};

export async function handover(
  c: HandoverNegotiation,
  { a, b }: Pick<HandoverPeers, "a" | "b">,
  {
    direction,
    role,
    rewriteForA = (sdp) => sdp,
    newPeerSctpPort,
  }: {
    newPeerSctpPort?: number;
    direction: HandoverDirection;
    role: DtlsRoleOfAInNewAssociation;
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
    const sdp =
      role === "client" ? withSetup(answer.sdp, "passive") : answer.sdp;
    await c.setRemote(a, { type: "answer", sdp: rewriteForA(sdp) });
    await c.setLocal(b, { type: "answer", sdp });
  } else {
    await c.setRemote(b, a.currentLocalDescription);
    bMedia = await prepareNewPeerMedia(b, newPeerSctpPort);
    await c.setLocal(b, await b.createAnswer());
    const offer = await b.createOffer();
    const sdp = role === "client" ? withSetup(offer.sdp, "actpass") : offer.sdp;
    await c.setLocal(b, { type: "offer", sdp });
    await c.setRemote(a, { type: "offer", sdp: rewriteForA(sdp) });
    const answer = await a.createAnswer();
    await c.setRemote(b, answer);
    await c.setLocal(a, answer);
  }
  return bMedia;
}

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

export const sctpRemotePortOf = (pc: RTCPeerConnection) =>
  internalsOf(pc.sctp!.sctp).remotePort;

export const deferredRemoteSctpOf = (pc: RTCPeerConnection) =>
  (pc as unknown as { sctpManager: { deferredRemoteSctp?: unknown } })
    .sctpManager.deferredRemoteSctp;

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

export async function waitForConnected(pc: RTCPeerConnection, ms = 10_000) {
  await waitUntil(
    () =>
      pc.connectionState === "connected" &&
      dtlsTransportsOf(pc).every((t) => t.state === "connected"),
    "the new association did not connect",
    ms,
  );
}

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

export async function expectClosed(channel: RTCDataChannel) {
  await waitForChannelState(channel, "closed");
  expect(channel.readyState).toBe("closed");
}

export const SPED_CONFIG: Config = {
  sped: true,
  dtls: { protocolVersions: [DtlsVersion.V1_3] },
};

const midsOf = (sdp: string) =>
  [...sdp.matchAll(/^a=mid:(\S+)/gm)].map(([, mid]) => mid);

export const withoutAllCandidates = (sdp: string) =>
  withoutCandidates(sdp, midsOf(sdp));

export const allCandidatesOf = (sdp: string) =>
  midsOf(sdp).flatMap((mid) => sdpCandidates(sdp, mid));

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

export const withNewIceCredentials = (section: string, ufrag: string) =>
  section
    .replace(/^a=ice-ufrag:[^\r\n]+/m, `a=ice-ufrag:${ufrag}`)
    .replace(/^a=ice-pwd:[^\r\n]+/m, `a=ice-pwd:${ufrag}password1234567890`);
