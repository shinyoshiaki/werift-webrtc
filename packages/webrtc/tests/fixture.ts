import { randomBytes } from "crypto";
import { setTimeout } from "timers/promises";

import { vi } from "vitest";
import {
  codecParametersToString,
  type DtlsTransportConfig,
  type DtlsVersion,
  defaultPeerConfig,
  FullIntraRequest,
  isDtls,
  type Kind,
  MediaStreamTrack,
  PictureLossIndication,
  RTCDataChannel,
  RTCDataChannelParameters,
  RTCDtlsTransport,
  type RTCDtlsTransportErrorEvent,
  RTCIceGatherer,
  RTCIceTransport,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpTransceiver,
  RTCSctpTransport,
  type RTCSessionDescription,
  RTP_EXTENSION_URI,
  RtcpPayloadSpecificFeedback,
  RtcpReceiverInfo,
  RtcpRrPacket,
  type RtcpSrPacket,
  RtpHeader,
  RtpPacket,
} from "../src";
import {
  ProtectionProfileAes128CmHmacSha1_80,
  SrtpSession,
} from "../src/imports/rtp";
import { RTCRtpCodingParameters } from "../src/media/parameters";
import { type KeyFrameRequestRouting, RtpRouter } from "../src/media/router";
import { RTCRtpReceiver } from "../src/media/rtpReceiver";
import {
  type RetransmissionBudgetOptions,
  type RetransmissionHistoryOptions,
  RTCRtpSender,
  type RTCRtpSenderOptions,
} from "../src/media/rtpSender";
import { GccBandwidthEstimator } from "../src/media/sender/estimators/gcc/gccBwe";
import type {
  LightweightBandwidthEstimator,
  SenderBandwidthEstimator,
} from "../src/media/sender/senderBWE";
import type { RTCRemoteInboundRtpStreamStats } from "../src/media/stats";
import { compactNtp } from "../src/utils";
import { exchangeIceCandidates, waitUntil } from "./utils";

export const createRtpPacket = (
  sequenceNumber = 0,
  timestamp = 0,
  payload: Buffer = Buffer.from([]),
) => {
  const header = new RtpHeader({
    sequenceNumber,
    timestamp,
    payloadType: 96,
    payloadOffset: 12,
    extension: true,
    marker: false,
    padding: false,
  });
  const rtp = new RtpPacket(header, payload);
  return rtp;
};

export const createDtlsTransport = () => {
  const dtls = new RTCDtlsTransport(
    defaultPeerConfig,
    new RTCIceTransport(new RTCIceGatherer()),
  );
  return dtls;
};

export function createAudioCodec(payloadType = 96) {
  return new RTCRtpCodecParameters({
    mimeType: "audio/opus",
    clockRate: 48000,
    payloadType,
  });
}

export function createVideoCodec(payloadType = 96) {
  return new RTCRtpCodecParameters({
    mimeType: "video/VP8",
    clockRate: 90000,
    payloadType,
  });
}

export function createRtxCodec(payloadType = 97, apt = 96) {
  return new RTCRtpCodecParameters({
    mimeType: "audio/rtx",
    clockRate: 48000,
    payloadType,
    parameters: codecParametersToString({ apt }),
  });
}

export function createConnectedRtpSender(options?: {
  kind?: Kind;
  track?: MediaStreamTrack;
  rtx?: boolean;
  twcc?: boolean;
  /** Negotiate the SDES RTP stream id (RID) header extension as id 4. */
  rid?: boolean;
  cname?: string;
  /** send codec (default: 48 kHz opus) */
  codec?: RTCRtpCodecParameters;
  /** encrypt sendRtp with a real SrtpSession and decrypt it on a peer session */
  srtpLoopback?: boolean;
  /** `RTCRtpSenderOptions.retransmissionHistory` */
  retransmissionHistory?: RetransmissionHistoryOptions;
  /** `RTCRtpSenderOptions.retransmissionBudget` */
  retransmissionBudget?: RetransmissionBudgetOptions;
  /** `RTCRtpSenderOptions.rtpHeaderExtensionMode` */
  rtpHeaderExtensionMode?: RTCRtpSenderOptions["rtpHeaderExtensionMode"];
}) {
  const kind = options?.kind ?? "audio";
  const track = options?.track ?? new MediaStreamTrack({ kind, remote: true });
  const dtls = createDtlsTransport();
  dtls.state = "connected";
  const sender = new RTCRtpSender(track, {
    retransmissionHistory: options?.retransmissionHistory,
    retransmissionBudget: options?.retransmissionBudget,
    rtpHeaderExtensionMode: options?.rtpHeaderExtensionMode,
  });
  sender.setDtlsTransport(dtls);

  const codecs = [options?.codec ?? createAudioCodec()];
  if (options?.rtx) {
    codecs.push(createRtxCodec());
  }
  const headerExtensions: RTCRtpHeaderExtensionParameters[] = [];
  if (options?.twcc) {
    headerExtensions.push(
      new RTCRtpHeaderExtensionParameters({
        id: 3,
        uri: RTP_EXTENSION_URI.transportWideCC,
      }),
    );
  }
  if (options?.rid) {
    headerExtensions.push(
      new RTCRtpHeaderExtensionParameters({
        id: 4,
        uri: RTP_EXTENSION_URI.sdesRTPStreamID,
      }),
    );
  }

  sender.prepareSend({
    codecs,
    headerExtensions,
    rtcp: options?.cname ? { cname: options.cname, mux: false } : undefined,
  });

  const srtp = options?.srtpLoopback ? createSrtpLoopback() : undefined;
  const sendRtp = vi.spyOn(dtls, "sendRtp");
  if (srtp) {
    sendRtp.mockImplementation(async (payload, header) =>
      srtp.transmit(payload, header),
    );
  } else {
    sendRtp.mockResolvedValue(12);
  }
  const sendRtcp = vi
    .spyOn(dtls, "sendRtcp")
    .mockResolvedValue(undefined as never);

  return { sender, track, dtls, sendRtp, sendRtcp, srtp };
}

/**
 * SRTP sender session and a peer session with swapped keys.
 * `transmit` encrypts like `RTCDtlsTransport.sendRtp` and decrypts on the peer,
 * recording decrypted packets and authentication failures.
 */
export function createSrtpLoopback(
  profile: number = ProtectionProfileAes128CmHmacSha1_80,
) {
  const local = { masterKey: randomBytes(16), masterSalt: randomBytes(14) };
  const remote = { masterKey: randomBytes(16), masterSalt: randomBytes(14) };
  const sender = new SrtpSession({
    keys: {
      localMasterKey: local.masterKey,
      localMasterSalt: local.masterSalt,
      remoteMasterKey: remote.masterKey,
      remoteMasterSalt: remote.masterSalt,
    },
    profile,
  });
  const receiver = new SrtpSession({
    keys: {
      localMasterKey: remote.masterKey,
      localMasterSalt: remote.masterSalt,
      remoteMasterKey: local.masterKey,
      remoteMasterSalt: local.masterSalt,
    },
    profile,
  });

  const received: RtpPacket[] = [];
  const failures: { header: RtpHeader; error: Error }[] = [];
  /** seq numbers whose next transmission is encrypted but lost on the wire */
  const lost = new Set<number>();
  const loseNext = (sequenceNumber: number) => {
    lost.add(sequenceNumber);
  };

  const transmit = (payload: Buffer, header: RtpHeader) => {
    const encrypted = sender.encrypt(payload, header);
    if (lost.delete(header.sequenceNumber)) {
      return encrypted.length;
    }
    try {
      received.push(RtpPacket.deSerialize(receiver.decrypt(encrypted)));
    } catch (error) {
      failures.push({ header, error: error as Error });
    }
    return encrypted.length;
  };

  return { sender, receiver, received, failures, transmit, loseNext };
}

/**
 * Attach a GCC estimator so the sender uses its paced send FIFO, with pacing,
 * probing, and padding disabled. For tests about FIFO order / source epochs
 * (lightweight writes straight through and never queues).
 */
export function attachPacedFifoEstimator(sender: RTCRtpSender) {
  const gcc = new GccBandwidthEstimator(300_000);
  gcc.getPacingBitrateBps = () => 0;
  gcc.shouldTagProbePacket = () => false;
  gcc.pendingProbePaddingPackets = () => 0;
  gcc.pendingLossPaddingPackets = () => 0;
  sender.setBandwidthEstimator(gcc);
  return gcc;
}

export type ConnectedRtpSenderSetup = ReturnType<
  typeof createConnectedRtpSender
>;

/**
 * Hold the first DTLS RTP write of a {@link createConnectedRtpSender} setup
 * until `release()` so later sends stay in the sender's outgoing queue.
 */
export function holdFirstDtlsWrite(
  sendRtp: ConnectedRtpSenderSetup["sendRtp"],
) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  sendRtp.mockImplementation(async () => {
    if (sendRtp.mock.calls.length === 1) {
      await held;
    }
    return 12;
  });
  return { release };
}

export function sentRtpHeaders(sendRtp: ConnectedRtpSenderSetup["sendRtp"]) {
  return sendRtp.mock.calls.map(([, header]) => header);
}

/**
 * Replace `performance.now()` with a manually advanced monotonic clock so
 * RTP send times and SR generation times are deterministic.
 * Call `restore()` (or `vi.restoreAllMocks()`) after the test.
 */
export function mockMonotonicClock(startMs = 1000) {
  let nowMs = startMs;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  return {
    get nowMs() {
      return nowMs;
    },
    set(ms: number) {
      nowMs = ms;
    },
    advance(ms: number) {
      nowMs += ms;
    },
    restore: () => spy.mockRestore(),
  };
}

/** Build the RTCP Sender Report the sender would send at `nowMs` (`performance.now()`). */
export function buildSenderReportAt(sender: RTCRtpSender, nowMs: number) {
  return (sender as any).buildSenderReport(nowMs) as RtcpSrPacket;
}

/** SR の NTP timestamp から、RR が LSR として返す compact NTP を作る。 */
export function lsrOf(sr: RtcpSrPacket) {
  return compactNtp(sr.senderInfo.ntpTimestamp);
}

/** 秒を RR の DLSR 単位 (1/65536 秒) に変換する。 */
export function dlsrUnits(seconds: number) {
  return Math.round(seconds * 65536);
}

/** `ssrc` 宛の report block を 1 つ持つ Receiver Report を作る。 */
export function createReceiverReport(props: {
  ssrc: number;
  lsr: number;
  /** 1/65536 秒単位 */
  dlsr: number;
  packetsLost?: number;
  fractionLost?: number;
}) {
  return new RtcpRrPacket({
    ssrc: 0x1234,
    reports: [
      new RtcpReceiverInfo({
        ssrc: props.ssrc,
        fractionLost: props.fractionLost ?? 0,
        packetsLost: props.packetsLost ?? 0,
        highestSequence: 0,
        jitter: 0,
        lsr: props.lsr,
        dlsr: props.dlsr,
      }),
    ],
  });
}

export async function remoteInboundRtpStats(sender: RTCRtpSender) {
  const report = await sender.getStats();
  return Array.from(report.values()).find(
    (stat) => stat.type === "remote-inbound-rtp",
  ) as RTCRemoteInboundRtpStreamStats | undefined;
}

/** Seconds between the NTP epoch (1900) and the Unix epoch (1970). */
const NTP_UNIX_OFFSET_SEC = 2208988800;

/**
 * RFC 3550 の 64bit NTP timestamp を実装とは独立に組み立てる。
 * 上位32bit=秒、下位32bit=秒の小数部 (x / 2^32)。
 */
export function rfc3550Ntp(epochMs: number) {
  const wholeSec = Math.floor(epochMs / 1000);
  const fractionMs = epochMs - wholeSec * 1000;
  const seconds = BigInt(wholeSec + NTP_UNIX_OFFSET_SEC);
  const fraction = BigInt(Math.floor((fractionMs * 2 ** 32) / 1000));
  return (seconds << 32n) | fraction;
}

/** 2 つの NTP timestamp の差を RFC 3550 の定義に従い ms で返す。 */
export function ntpDiffMs(later: bigint, earlier: bigint) {
  return (Number(later - earlier) / 2 ** 32) * 1000;
}

export async function generateOffer() {
  const pc = new RTCPeerConnection();
  const offer = await pc.createOffer();
  pc.close();
  return offer;
}

export async function generateAnswer(offer: RTCSessionDescription) {
  const pc = new RTCPeerConnection();
  await pc.setRemoteDescription(offer);
  const answer = await pc.createAnswer();
  pc.close();
  return answer;
}

export function dtlsPeerConfig(
  protocolVersions?: readonly DtlsVersion[],
  helloRetryRequest?: boolean,
): RTCPeerConnectionConfig {
  return {
    iceServers: [],
    dtls: {
      protocolVersions,
      helloRetryRequest,
    },
  };
}

export async function dtlsTransportPair(config: DtlsTransportConfig = {}) {
  const [transport1, transport2] = await iceTransportPair();
  await setTimeout(100);
  transport1.connection.iceControlling = true;
  transport2.connection.iceControlling = false;

  const certificate = await createTestCertificate();
  const session1 = new RTCDtlsTransport(config, transport1, certificate);
  const session2 = new RTCDtlsTransport(config, transport2, certificate);

  session1.setRemoteParams(session2.localParameters);
  session2.setRemoteParams(session1.localParameters);
  await Promise.all([session1.start(), session2.start()]);

  if (session1.role === "client") {
    return [session1, session2];
  } else {
    return [session2, session1];
  }
}

/** Arrange: gathered ICE transports with remote params set, not started yet. */
export const preparedIceTransportPair = async () => {
  const gatherer1 = new RTCIceGatherer();
  const transport1 = new RTCIceTransport(gatherer1);
  transport1.connection.iceControlling = true;
  const gatherer2 = new RTCIceGatherer();
  const transport2 = new RTCIceTransport(gatherer2);
  transport2.connection.iceControlling = false;

  expect(transport1.state).toBe("new");
  expect(transport2.state).toBe("new");

  await Promise.all([gatherer1.gather(), gatherer2.gather()]);

  gatherer2.localCandidates.forEach(transport1.addRemoteCandidate);
  gatherer1.localCandidates.forEach(transport2.addRemoteCandidate);
  expect(transport1.state).toBe("completed");
  expect(transport2.state).toBe("completed");

  transport1.setRemoteParams(gatherer2.localParameters);
  transport2.setRemoteParams(gatherer1.localParameters);

  return [transport1, transport2] as const;
};

/** ICE 接続済み・DTLS 未開始の transport ペア (証明書は明示的に渡す)。 */
export async function createDtlsSessions(config: DtlsTransportConfig = {}) {
  const [transport1, transport2] = await iceTransportPair();
  const certificate = await createTestCertificate();

  const session1 = new RTCDtlsTransport(config, transport1, certificate);
  const session2 = new RTCDtlsTransport(config, transport2, certificate);

  return [session1, session2] as const;
}

/** キャッシュされない新しい DTLS 証明書。 */
export const createTestCertificate = () =>
  RTCDtlsTransport.generateCertificate();

/** SDP 内の全 a=fingerprint の値。 */
export const getSdpFingerprints = (sdp: string) =>
  sdp
    .split(/\r?\n/)
    .filter((line) => line.startsWith("a=fingerprint:"))
    .map((line) => line.slice("a=fingerprint:".length).trim());

export const iceTransportPair = async () => {
  const [transport1, transport2] = await preparedIceTransportPair();
  await Promise.all([transport1.start(), transport2.start()]);

  return [transport1, transport2];
};

const HRR_RANDOM = Buffer.from(
  "CF21AD74E59A6111BE1D8C021E65B891C2A211167ABB8C5E079E09E2C8A8339C",
  "hex",
);
const COOKIE_EXTENSION_TYPE = 44;
const CONTENT_HANDSHAKE = 22;
const HS_SERVER_HELLO = 2;

export async function negotiateWithDtlsCapture(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
) {
  exchangeIceCandidates(offerer, answerer);
  const offererDatagrams = attachDtlsDatagramCapture(offerer);
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  const answererDatagrams = attachDtlsDatagramCapture(answerer);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
  return { offererDatagrams, answererDatagrams };
}

export function attachDtlsDatagramCapture(pc: RTCPeerConnection) {
  const datagrams: Buffer[] = [];
  for (const dtls of pc.dtlsTransports) {
    dtls.iceTransport.connection.onData.subscribe((buf) => {
      if (isDtls(buf)) {
        datagrams.push(Buffer.from(buf));
      }
    });
  }
  return datagrams;
}

export function inspectCookieHelloRetryRequests(datagrams: Buffer[]) {
  const hits: { hasCookie: boolean }[] = [];
  for (const datagram of datagrams) {
    let offset = 0;
    while (offset + 13 <= datagram.length) {
      const contentType = datagram[offset];
      const length = datagram.readUInt16BE(offset + 11);
      const fragmentStart = offset + 13;
      const fragmentEnd = fragmentStart + length;
      if (fragmentEnd > datagram.length) {
        break;
      }
      if (contentType === CONTENT_HANDSHAKE && length >= 12) {
        const hsType = datagram[fragmentStart];
        if (hsType === HS_SERVER_HELLO) {
          const body = datagram.subarray(fragmentStart + 12, fragmentEnd);
          const parsed = parseServerHelloHrr(body);
          if (parsed?.isHrr) {
            hits.push({ hasCookie: parsed.hasCookie });
          }
        }
      }
      offset = fragmentEnd;
    }
  }
  return hits;
}

function parseServerHelloHrr(body: Buffer) {
  if (body.length < 2 + 32 + 1) {
    return;
  }
  const random = body.subarray(2, 34);
  const isHrr = random.equals(HRR_RANDOM);
  if (!isHrr) {
    return { isHrr: false, hasCookie: false };
  }
  let offset = 34;
  const sessionIdLen = body[offset];
  offset += 1 + sessionIdLen;
  offset += 2;
  offset += 1;
  if (offset + 2 > body.length) {
    return { isHrr: true, hasCookie: false };
  }
  const extLen = body.readUInt16BE(offset);
  offset += 2;
  const extEnd = Math.min(body.length, offset + extLen);
  let hasCookie = false;
  while (offset + 4 <= extEnd) {
    const type = body.readUInt16BE(offset);
    const len = body.readUInt16BE(offset + 2);
    if (type === COOKIE_EXTENSION_TYPE) {
      hasCookie = true;
    }
    offset += 4 + len;
  }
  return { isHrr: true, hasCookie };
}

/** router に受信 stream R (sendrecv 相当) を SSRC で登録する。 */
function registerRemoteVideoReceiver(router: RtpRouter) {
  const receiverTransceiver = new RTCRtpTransceiver(
    "video",
    createDtlsTransport(),
    new RTCRtpReceiver(defaultPeerConfig, "video", 0),
    new RTCRtpSender("video"),
    "recvonly",
  );
  const remoteSsrc = 0x0abc0001;
  router.registerRtpReceiverBySsrc(receiverTransceiver, {
    encodings: [
      new RTCRtpCodingParameters({ ssrc: remoteSsrc, payloadType: 96 }),
    ],
    codecs: [],
    headerExtensions: [],
  });
  return { receiver: receiverTransceiver.receiver, remoteSsrc };
}

/**
 * router に送信 stream A / B / C と受信 stream R (sendrecv 相当) を登録する。
 * RTCP feedback の配送先を検証するための Arrange。
 */
export function createRtcpFeedbackRouter() {
  const router = new RtpRouter();
  const createSender = () => {
    const sender = new RTCRtpSender("video");
    router.registerRtpSender(sender);
    return sender;
  };
  const senderA = createSender();
  const senderB = createSender();
  const senderC = createSender();
  const { receiver, remoteSsrc } = registerRemoteVideoReceiver(router);

  const rtcpSpies = {
    senderA: vi.spyOn(senderA, "handleRtcpPacket"),
    senderB: vi.spyOn(senderB, "handleRtcpPacket"),
    senderC: vi.spyOn(senderC, "handleRtcpPacket"),
    receiver: vi.spyOn(receiver, "handleRtcpPacket"),
  };

  return { router, senderA, senderB, senderC, receiver, remoteSsrc, rtcpSpies };
}

/**
 * video sender 1 本と audio sender 1 本、受信 stream R を登録した router。
 * target SSRC が未登録の keyframe request の扱い (KeyFrameRequestRouting) を検証する Arrange。
 */
export function createSingleVideoSenderRouter(
  keyFrameRequestRouting: KeyFrameRequestRouting = "fallback",
) {
  const router = new RtpRouter();
  router.keyFrameRequestRouting = keyFrameRequestRouting;
  const video = new RTCRtpSender("video");
  const audio = new RTCRtpSender("audio");
  router.registerRtpSender(video);
  router.registerRtpSender(audio);
  const { receiver, remoteSsrc } = registerRemoteVideoReceiver(router);

  const rtcpSpies = {
    video: vi.spyOn(video, "handleRtcpPacket"),
    audio: vi.spyOn(audio, "handleRtcpPacket"),
    receiver: vi.spyOn(receiver, "handleRtcpPacket"),
  };

  return { router, video, audio, receiver, remoteSsrc, rtcpSpies };
}

export function createPliPacket(props: {
  senderSsrc: number;
  mediaSsrc: number;
}) {
  return new RtcpPayloadSpecificFeedback({
    feedback: new PictureLossIndication(props),
  });
}

/** transceiver の transport から RTCP をそのまま送る (sendRtcpPLI の codec 判定を通さない)。 */
export function sendRawRtcp(
  transceiver: RTCRtpTransceiver,
  packet: RtcpPayloadSpecificFeedback,
) {
  return transceiver.dtlsTransport!.sendRtcp([packet]);
}

export function createFirPacket(props: {
  senderSsrc: number;
  mediaSsrc?: number;
  fir: { ssrc: number; sequenceNumber: number }[];
}) {
  return new RtcpPayloadSpecificFeedback({
    feedback: new FullIntraRequest({ mediaSsrc: 0, ...props }),
  });
}

/**
 * RR + SDES + FIR + PLI の複合 RTCP を RFC どおりの実バイト列で組み立てる (serializer を通さない)。
 * FIR は 1 エントリ (RFC 5104 4.3.1.1: length = 2 + 2 * 1)、media SSRC = 0 の libwebrtc 形式。
 */
export function createCompoundFeedbackBytes(props: {
  senderSsrc: number;
  fir: { ssrc: number; sequenceNumber: number };
  pliMediaSsrc: number;
}) {
  const word = (value: number) => {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value >>> 0);
    return buf;
  };
  const sender = word(props.senderSsrc);
  return Buffer.concat([
    // RR: rc=0, length=1
    Buffer.from("80c90001", "hex"),
    sender,
    // SDES: sc=1, length=2, CNAME "r" + END
    Buffer.from("81ca0002", "hex"),
    sender,
    Buffer.from("01017200", "hex"),
    // FIR: FMT=4, length=4, media SSRC=0, FCI = SSRC + Seq nr + reserved
    Buffer.from("84ce0004", "hex"),
    sender,
    word(0),
    word(props.fir.ssrc),
    Buffer.from([props.fir.sequenceNumber, 0, 0, 0]),
    // PLI: FMT=1, length=2
    Buffer.from("81ce0002", "hex"),
    sender,
    word(props.pliMediaSsrc),
  ]);
}

export async function outboundRtpStats(sender: RTCRtpSender) {
  const report = await sender.getStats();
  return Array.from(report.values()).find(
    (stat) => stat.type === "outbound-rtp",
  ) as { pliCount?: number; firCount?: number };
}

/**
 * werift 同士で sendrecv video を 1 本ずつ接続し、双方が相手の RTP を 1 つ受けた状態にする。
 * 受信側の SSRC と codec が確定するので、PLI を送れる。
 */
/** Arrange helper: the transceiver of a sender `addTrack()` returned. */
export function transceiverOfSender(
  pc: RTCPeerConnection,
  sender: RTCRtpSender,
): RTCRtpTransceiver {
  const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
  if (!transceiver) throw new Error("no transceiver for the sender");
  return transceiver;
}

export async function createConnectedSendrecvVideoPeers(
  pc1Config?: RTCPeerConnectionConfig,
) {
  // The answerer uses addTrack(): JSEP 5.10 pairs only a transceiver
  // addTrack() created with the offer's m-line.
  const connect = (pc: RTCPeerConnection, answerer = false) => {
    const track = new MediaStreamTrack({ kind: "video" });
    const transceiver = answerer
      ? transceiverOfSender(pc, pc.addTrack(track))
      : pc.addTransceiver(track, { direction: "sendrecv" });
    const received = new Promise<void>((resolve) =>
      transceiver.onTrack.subscribe((remote) =>
        remote.onReceiveRtp.once(() => resolve()),
      ),
    );
    transceiver.sender.onReady.subscribe(() => {
      const timer = setInterval(() => {
        if (transceiver.sender.stopped) return clearInterval(timer);
        track.writeRtp(new RtpPacket(new RtpHeader(), Buffer.from("rtp")));
      }, 20);
      received.finally(() => setTimeout(100).then(() => clearInterval(timer)));
    });
    return { transceiver, received };
  };
  const pc1 = new RTCPeerConnection(pc1Config);
  const pc2 = new RTCPeerConnection();
  const peer1 = connect(pc1);
  const peer2 = connect(pc2, true);

  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription!);
  await pc2.setLocalDescription(await pc2.createAnswer());
  await pc1.setRemoteDescription(pc2.localDescription!);
  await Promise.all([peer1.received, peer2.received]);

  return {
    pc1,
    pc2,
    transceiver1: peer1.transceiver,
    transceiver2: peer2.transceiver,
  };
}

/** Arrange: `count` packets sent through `estimator` from `firstSeq`, `sentAtMs` apart by `stepMs`. */
export function recordSentPackets(
  estimator: LightweightBandwidthEstimator,
  {
    count,
    firstSeq = 0,
    sentAtMs = Date.now(),
    stepMs = 0,
  }: { count: number; firstSeq?: number; sentAtMs?: number; stepMs?: number },
) {
  for (let i = 0; i < count; i++) {
    const at = sentAtMs + i * stepMs;
    estimator.rtpPacketSent({
      // RTCRtpSender reports the extended transport-wide sequence number.
      wideSeq: firstSeq + i,
      size: 1000,
      sendingAtMs: at,
      sentAtMs: at,
    });
  }
}

/** Test-only read: the packets `estimator` keeps for transport-cc feedback. */
export function pendingFeedback(estimator: LightweightBandwidthEstimator) {
  const adapter = (
    estimator as unknown as {
      feedbackAdapter: {
        history: Map<number, unknown>;
        prune(nowMs: number): void;
      };
    }
  ).feedbackAdapter;
  // The source test uses an exact 10 s boundary; advance one millisecond so
  // the adapter's strict "older than max age" rule is deterministic.
  adapter.prune(Date.now() + 1);
  // Tests that reason about the wire map should see the 16-bit sequence view;
  // the adapter internally uses an extended sequence for generation safety.
  return new Map(
    [...adapter.history].map(([seq, info]) => [seq & 0xffff, info]),
  );
}

/**fingerprint 値の先頭 1 文字を変えた (一致しなくなる) 値 */
export function mutateFingerprint(value: string) {
  const normalized = value.replace(/[^0-9a-f]/gi, "").toUpperCase();
  const flipped = `${normalized[0] === "A" ? "B" : "A"}${normalized.slice(1)}`;
  return flipped.match(/.{2}/g)!.join(":");
}

/**DTLS transport が指定の状態になるまで待つ */
export async function waitForDtlsState(
  session: RTCDtlsTransport,
  state: RTCDtlsTransport["state"],
  timeoutMs = 5_000,
) {
  const started = Date.now();
  while (session.state !== state) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for dtls state ${state}`);
    }
    await setTimeout(50);
  }
}

/**DTLS transport が ICE へ渡した DTLS alert record (content type 21) を記録する */
export function recordSentDtlsAlerts(session: RTCDtlsTransport) {
  const connection = session.iceTransport.connection;
  const alerts: { epoch: number; fragment: Buffer }[] = [];
  const order: ("alert" | "ice-close")[] = [];
  const send = connection.send.bind(connection);
  connection.send = (data: Buffer) => {
    if (data[0] === 21) {
      alerts.push({ epoch: data.readUInt16BE(3), fragment: data.subarray(13) });
      order.push("alert");
    }
    return send(data);
  };
  const close = connection.close.bind(connection);
  connection.close = () => {
    order.push("ice-close");
    return close();
  };
  return { alerts, order };
}

/**RTCDtlsTransport の statechange と error イベントを記録する */
export function recordDtlsEvents(session: RTCDtlsTransport) {
  const states: string[] = [];
  const errors: RTCDtlsTransportErrorEvent[] = [];
  session.addEventListener("statechange", () => states.push(session.state));
  session.addEventListener("error", (e: RTCDtlsTransportErrorEvent) =>
    errors.push(e),
  );
  return { states, errors };
}

/**SDP の全 a=fingerprint をゼロ値に書き換える (WPT dtls-fingerprint-validation) */
export const zeroSdpFingerprints = (sdp: string) =>
  sdp.replace(
    /a=fingerprint:(\S+) (\S+)/g,
    (_, algorithm: string, value: string) =>
      `a=fingerprint:${algorithm} ${value.replace(/[0-9a-f]/gi, "0")}`,
  );

/**
 * DataChannel を 1 本開いて接続済みの PeerConnection の組を作る
 * (dc1: pc1 が作った channel、dc2: pc2 が受け取った channel)
 */
export async function connectedDataChannelPeers(label = "dc") {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  const dc1 = pc1.createDataChannel(label);
  const remoteChannel = new Promise<any>((resolve) =>
    pc2.onDataChannel.subscribe(resolve),
  );
  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription!);
  await pc2.setLocalDescription(await pc2.createAnswer());
  await pc1.setRemoteDescription(pc2.localDescription!);
  const dc2 = await remoteChannel;
  await waitUntil(() => dc1.readyState === "open", "dc1 did not open");
  await waitUntil(
    () =>
      pc1.connectionState === "connected" &&
      pc2.connectionState === "connected",
    "peers did not connect",
  );
  return { pc1, pc2, dc1, dc2 };
}

/**
 * pc.close() の送信順を記録する: SCTP ABORT の送信、DTLS alert の送信、ICE の close
 */
export function recordCloseOrder(pc: RTCPeerConnection) {
  const dtls = pc.sctp!.transport;
  const { order: dtlsOrder } = recordSentDtlsAlerts(dtls);
  const order: ("sctp-abort" | "alert" | "ice-close")[] = [];
  // stop() has the association queue the ABORT, which is sent at once.
  const { association } = pc.sctp!.sctp as any;
  const abort = association.abort.bind(association);
  association.abort = () => {
    order.push("sctp-abort");
    abort();
  };
  const push = dtlsOrder.push.bind(dtlsOrder);
  dtlsOrder.push = (...items) => {
    order.push(...items);
    return push(...items);
  };
  return order;
}

/** テスト中の未捕捉例外 / 未処理 rejection を集める (dispose で購読解除) */
export function captureUnhandledErrors() {
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(error);
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return {
    errors,
    dispose: () => {
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    },
  };
}

/**
 * 接続済み DTLS の組の上に SCTP を確立し、negotiated DataChannel を 1 本開く。
 * `beforeBind` は SCTP が DTLS の状態を購読する前に呼ばれる（購読順を再現する）。
 */
export async function sctpOverDtlsPair(
  beforeBind: (dtls: [RTCDtlsTransport, RTCDtlsTransport]) => void = () => {},
) {
  const [clientDtls, serverDtls] = await dtlsTransportPair();
  beforeBind([clientDtls, serverDtls]);
  const client = new RTCSctpTransport();
  const server = new RTCSctpTransport();
  client.setDtlsTransport(clientDtls);
  server.setDtlsTransport(serverDtls);
  const serverChannel = new RTCDataChannel(
    server,
    new RTCDataChannelParameters({ label: "dc", id: 1, negotiated: true }),
  );
  new RTCDataChannel(
    client,
    new RTCDataChannelParameters({ label: "dc", id: 1, negotiated: true }),
  );
  await Promise.all([server.start(client.port), client.start(server.port)]);
  await waitUntil(
    () => server.state === "connected" && serverChannel.readyState === "open",
    `sctp ${server.state} / dc ${serverChannel.readyState}`,
  );
  return { clientDtls, serverDtls, client, server, serverChannel };
}

/** offer / answer を 1 往復して両 peer の description を適用する（ICE candidate は SDP に含める） */
export async function exchangeOfferAnswer(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
) {
  await offerer.setLocalDescription(await offerer.createOffer());
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

/**
 * audio の transceiver を sendrecv で交渉し、接続済みにした PeerConnection の組を作る
 * （送信側の定期 RTCP が動く状態）
 */
export async function connectedMediaPeers() {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  const track = new MediaStreamTrack({ kind: "audio" });
  pc1.addTransceiver(track, { direction: "sendrecv" });
  await exchangeOfferAnswer(pc1, pc2);
  await waitUntil(
    () =>
      pc1.connectionState === "connected" &&
      pc2.connectionState === "connected",
    "media peers did not connect",
  );
  // 送信側の定期 RTCP は最初の RTP 送信で動き出すので、数パケット送る
  for (let sequenceNumber = 0; sequenceNumber < 5; sequenceNumber++) {
    track.writeRtp(
      new RtpPacket(
        new RtpHeader({ sequenceNumber, timestamp: sequenceNumber * 960 }),
        Buffer.from([0]),
      ),
    );
    await setTimeout(20);
  }
  return { pc1, pc2, track };
}

/**
 * DTLS transport が ICE に渡した SRTP / SRTCP パケット（先頭 2 bit が RTP version 2）を
 * RTP / RTCP に分けて記録する
 */
export function recordIceMediaSends(transport: RTCDtlsTransport) {
  const sent = { rtp: 0, rtcp: 0 };
  const connection = transport.iceTransport.connection;
  const send = connection.send.bind(connection);
  connection.send = (data: Buffer) => {
    if (data.length >= 2 && data[0] >> 6 === 2) {
      const payloadType = data[1] & 0x7f;
      if (data[1] >= 192 && data[1] <= 223) sent.rtcp++;
      else if (payloadType >= 0) sent.rtp++;
    }
    return send(data);
  };
  return sent;
}
