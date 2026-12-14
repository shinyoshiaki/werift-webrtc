import { setTimeout } from "timers/promises";

import { vi } from "vitest";
import { SpedSession } from "../../../ice/src/internal/sped";
import { StunOverTurnProtocol } from "../../../ice/src/turn/protocol";
import {
  type DtlsKeyExchange,
  DtlsVersion,
  MediaStreamTrack,
  type RTCDataChannel,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
  RtpHeader,
  RtpPacket,
} from "../../src";
import {
  createDataChannelPair,
  exchangeIceCandidates,
  waitForConnectionState,
} from "../utils";
import { transportStatsOf } from "./warpArrange";

/**
 * Shared Arrange / Assert helpers of the DTLS 1.3 hybrid key exchange tests
 * (`PeerConfig.dtls.keyExchange`).
 */

/** Arrange: a local-only config with DTLS 1.3 and the given key exchange. */
export function keyExchangePeerConfig(
  keyExchange: DtlsKeyExchange | undefined,
  extra: RTCPeerConnectionConfig = {},
): RTCPeerConnectionConfig {
  return {
    iceServers: [],
    iceUseDefaultStunServer: false,
    ...extra,
    dtls: {
      protocolVersions: [DtlsVersion.V1_3],
      keyExchange,
      ...extra.dtls,
    },
  };
}

/** Arrange: a local-only DTLS 1.3 PeerConnection with the given key exchange. */
export function createKeyExchangePeer(
  keyExchange: DtlsKeyExchange | undefined,
  extra: RTCPeerConnectionConfig = {},
) {
  return new RTCPeerConnection(keyExchangePeerConfig(keyExchange, extra));
}

/** Arrange: two PeerConnections with the given key exchange modes. */
export function createKeyExchangePeers(
  a: DtlsKeyExchange | undefined,
  b: DtlsKeyExchange | undefined,
  extra: RTCPeerConnectionConfig = {},
) {
  const pc1 = createKeyExchangePeer(a, extra);
  const pc2 = createKeyExchangePeer(b, extra);
  return {
    pc1,
    pc2,
    close: () => Promise.allSettled([pc1.close(), pc2.close()]),
  };
}

/**
 * Arrange: a video transceiver on each side plus a DataChannel, negotiated
 * and open. Returns the local tracks and the first RTP payload each side
 * receives.
 */
export async function connectWithMediaAndDataChannel(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
) {
  const track1 = new MediaStreamTrack({ kind: "video" });
  const track2 = new MediaStreamTrack({ kind: "video" });
  const transceiver1 = pc1.addTransceiver(track1);
  const transceiver2 = pc2.addTransceiver(track2);
  const firstRtpPayload = (transceiver: typeof transceiver1) =>
    new Promise<Buffer>((resolve) => {
      transceiver.onTrack.subscribe((track) => {
        track.onReceiveRtp.subscribe((rtp) => resolve(rtp.payload));
      });
    });
  const receivedBy1 = firstRtpPayload(transceiver1);
  const receivedBy2 = firstRtpPayload(transceiver2);
  const [dc1, dc2] = await createDataChannelPair(undefined, pc1, pc2);
  return { dc1, dc2, track1, track2, receivedBy1, receivedBy2 };
}

/** Remove the `sped` token from every `a=ice-options` line of `sdp`. */
function withoutSpedIceOption(sdp: string) {
  return sdp.replace(/^a=ice-options:(.*)$/gm, (_line, value: string) => {
    const tokens = value.split(/\s+/).filter((token) => token !== "sped");
    return tokens.length
      ? `a=ice-options:${tokens.join(" ")}`
      : "a=ice-options:";
  });
}

/**
 * Arrange: negotiate a DataChannel between `pc1` (offerer, DTLS server) and
 * `pc2` (answerer, DTLS client) with the `sped` ice-option removed from the
 * offer `pc2` applies, then wait until both are connected. Only the SDP
 * advertisement disappears: both sides still run SPED in ICE.
 */
export async function connectWithoutRemoteSpedOption(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
) {
  pc1.createDataChannel("dc");
  exchangeIceCandidates(pc1, pc2);
  await pc1.setLocalDescription(await pc1.createOffer());
  const offer = pc1.localDescription!;
  await pc2.setRemoteDescription({
    type: offer.type,
    sdp: withoutSpedIceOption(offer.sdp),
  });
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(pc2.localDescription!);
  await Promise.all([
    waitForConnectionState(pc1, "connected", 10_000),
    waitForConnectionState(pc2, "connected", 10_000),
  ]);
  return { strippedOfferSdp: withoutSpedIceOption(offer.sdp) };
}

/**
 * Arrange + Act: connect `pc1` (offerer, DTLS server) and `pc2` (answerer,
 * DTLS client) over direct DTLS with a DataChannel, recording the
 * message_seq of every ClientHello `pc2` sends (1 = after a
 * HelloRetryRequest) and how many fragments its first ClientHello had.
 */
export async function connectRecordingClientHellos(
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
) {
  pc1.createDataChannel("dc");
  exchangeIceCandidates(pc1, pc2);
  await pc1.setLocalDescription(await pc1.createOffer());
  await pc2.setRemoteDescription(pc1.localDescription!);
  const hellos = recordSentClientHelloSequences(pc2);
  try {
    await pc2.setLocalDescription(await pc2.createAnswer());
    await pc1.setRemoteDescription(pc2.localDescription!);
    await Promise.all([
      waitForConnectionState(pc1, "connected", 10_000),
      waitForConnectionState(pc2, "connected", 10_000),
    ]);
    return {
      clientHelloSequences: hellos.clientHelloSequences(),
      firstClientHelloFragments: hellos.firstClientHelloFragments(),
    };
  } finally {
    hellos.stop();
  }
}

/** Act helper: write RTP on `track` every 100 ms until `received` settles. */
export async function sendRtpUntil(
  track: MediaStreamTrack,
  payload: string,
  received: Promise<Buffer>,
  timeoutMs = 5_000,
) {
  let settled = false;
  void received.finally(() => {
    settled = true;
  });
  const deadline = Date.now() + timeoutMs;
  while (!settled && Date.now() < deadline) {
    track.writeRtp(
      new RtpPacket(new RtpHeader(), Buffer.from(payload)).serialize(),
    );
    await setTimeout(100);
  }
  if (!settled) throw new Error(`RTP "${payload}" was not received`);
  return received;
}

/** Act helper: send `message` on `from` and resolve with what `to` receives. */
export function roundTrip(
  from: RTCDataChannel,
  to: RTCDataChannel,
  message: string,
) {
  const received = new Promise<string>((resolve) => {
    to.onmessage = ({ data }) => resolve(data.toString());
  });
  from.send(message);
  return received;
}

/** Assert helper: transport stats fields that show the negotiated handshake. */
export async function handshakeStatsOf(pc: RTCPeerConnection) {
  const stats = await transportStatsOf(pc);
  return {
    tlsVersion: stats.tlsVersion,
    warpTlsGroup: stats.warpTlsGroup,
    srtpCipher: stats.srtpCipher,
  };
}

const DTLS_HANDSHAKE = 22;
const DTLS_CLIENT_HELLO = 1;
const DTLS_SERVER_HELLO = 2;

/** Epoch-0 ClientHello / ServerHello records carried in one datagram. */
function countEpoch0Hellos(packet: Buffer) {
  let pos = 0;
  const count = { clientHello: 0, serverHello: 0 };
  while (pos + 13 <= packet.length && packet[pos] === DTLS_HANDSHAKE) {
    const epoch = packet.readUInt16BE(pos + 3);
    const end = pos + 13 + packet.readUInt16BE(pos + 11);
    if (end > packet.length) break;
    if (epoch === 0 && packet[pos + 13] === DTLS_CLIENT_HELLO) {
      count.clientHello++;
    }
    if (epoch === 0 && packet[pos + 13] === DTLS_SERVER_HELLO) {
      count.serverHello++;
    }
    pos = end;
  }
  return count;
}

/** message_seq of the epoch-0 ClientHello fragments in one datagram. */
function epoch0ClientHelloSequences(packet: Buffer) {
  const sequences: number[] = [];
  let pos = 0;
  while (pos + 13 <= packet.length && packet[pos] === DTLS_HANDSHAKE) {
    const epoch = packet.readUInt16BE(pos + 3);
    const end = pos + 13 + packet.readUInt16BE(pos + 11);
    if (end > packet.length) break;
    // handshake header: msg_type (1), length (3), message_seq (2)
    if (epoch === 0 && packet[pos + 13] === DTLS_CLIENT_HELLO) {
      sequences.push(packet.readUInt16BE(pos + 13 + 4));
    }
    pos = end;
  }
  return sequences;
}

/**
 * Arrange: record every SPED L1 flight (the DTLS datagrams a SPED session
 * embeds in ICE Binding requests / responses) of every session.
 */
export function recordSpedL1Flights() {
  const flights: Buffer[][] = [];
  const original = SpedSession.prototype.replaceL1;
  const spy = vi
    .spyOn(SpedSession.prototype, "replaceL1")
    .mockImplementation(function (this: SpedSession, packets) {
      flights.push(packets.map((packet) => Buffer.from(packet)));
      original.call(this, packets);
    });
  return {
    /** Largest ClientHello / ServerHello fragment count of one L1 flight. */
    maxHelloFragments: () =>
      flights.reduce(
        (max, flight) => {
          const sum = flight.map(countEpoch0Hellos).reduce(
            (a, b) => ({
              clientHello: a.clientHello + b.clientHello,
              serverHello: a.serverHello + b.serverHello,
            }),
            { clientHello: 0, serverHello: 0 },
          );
          return {
            clientHello: Math.max(max.clientHello, sum.clientHello),
            serverHello: Math.max(max.serverHello, sum.serverHello),
          };
        },
        { clientHello: 0, serverHello: 0 },
      ),
    /** message_seq values of the epoch-0 ClientHello fragments (1 = after a HelloRetryRequest). */
    clientHelloSequences: () =>
      [...new Set(flights.flat().flatMap(epoch0ClientHelloSequences))].sort(
        (a, b) => a - b,
      ),
    maxDatagramBytes: () =>
      Math.max(0, ...flights.flat().map((packet) => packet.length)),
    packets: () => flights.flat(),
    stop: () => spy.mockRestore(),
  };
}

/**
 * Arrange: record the message_seq of every epoch-0 ClientHello fragment `pc`
 * sends, on the direct ICE path and in SPED L1 flights (1 = after a
 * HelloRetryRequest). Call after the ICE transport exists.
 */
export function recordSentClientHelloSequences(pc: RTCPeerConnection) {
  const datagrams: Buffer[] = [];
  const connection = pc.dtlsTransports[0].iceTransport.connection;
  const original = connection.send;
  const directSpy = vi
    .spyOn(connection, "send")
    .mockImplementation(async (data: Buffer) => {
      datagrams.push(Buffer.from(data));
      return original.call(connection, data);
    });
  const spedFlights = recordSpedL1Flights();
  return {
    clientHelloSequences: () =>
      [
        ...new Set(
          [...datagrams, ...spedFlights.packets()].flatMap(
            epoch0ClientHelloSequences,
          ),
        ),
      ].sort((a, b) => a - b),
    /** Distinct fragments (by fragment_offset) of the first ClientHello (message_seq 0). */
    firstClientHelloFragments: () =>
      new Set(
        [...datagrams, ...spedFlights.packets()].flatMap(
          firstClientHelloFragmentOffsets,
        ),
      ).size,
    stop: () => {
      directSpy.mockRestore();
      spedFlights.stop();
    },
  };
}

/** fragment_offset of the epoch-0 ClientHello fragments with message_seq 0 in one datagram. */
function firstClientHelloFragmentOffsets(packet: Buffer) {
  const offsets: number[] = [];
  let pos = 0;
  while (pos + 13 <= packet.length && packet[pos] === DTLS_HANDSHAKE) {
    const epoch = packet.readUInt16BE(pos + 3);
    const end = pos + 13 + packet.readUInt16BE(pos + 11);
    if (end > packet.length) break;
    // handshake header: msg_type (1), length (3), message_seq (2), fragment_offset (3)
    if (
      epoch === 0 &&
      packet[pos + 13] === DTLS_CLIENT_HELLO &&
      packet.readUInt16BE(pos + 13 + 4) === 0
    ) {
      offsets.push(packet.readUIntBE(pos + 13 + 6, 3));
    }
    pos = end;
  }
  return offsets;
}

/**
 * Arrange: record every DTLS datagram (first byte 20..63) werift relays
 * through a TURN allocation (`StunOverTurnProtocol.sendData`: the direct
 * DTLS path on a relay pair, which SPED does not carry).
 */
export function recordRelayedDtls() {
  const datagrams: Buffer[] = [];
  const transports = new Set<string>();
  const original = StunOverTurnProtocol.prototype.sendData;
  const spy = vi
    .spyOn(StunOverTurnProtocol.prototype, "sendData")
    .mockImplementation(function (this: StunOverTurnProtocol, data, addr) {
      const first = data[0] ?? 0;
      if (first >= 20 && first <= 63) {
        datagrams.push(Buffer.from(data));
        transports.add(this.turn.transport.constructor.name);
      }
      return original.call(this, data, addr);
    });
  return {
    /** message_seq values of the relayed epoch-0 ClientHello fragments. */
    clientHelloSequences: () =>
      [...new Set(datagrams.flatMap(epoch0ClientHelloSequences))].sort(
        (a, b) => a - b,
      ),
    /** Relayed epoch-0 ClientHello fragments (message_seq 0). */
    clientHelloFragments: () =>
      datagrams.map(countEpoch0Hellos).reduce((n, c) => n + c.clientHello, 0),
    maxDatagramBytes: () =>
      Math.max(0, ...datagrams.map((packet) => packet.length)),
    /** Class names of the client-to-TURN-server transports that carried DTLS. */
    turnTransports: () => [...transports].sort(),
    stop: () => spy.mockRestore(),
  };
}
