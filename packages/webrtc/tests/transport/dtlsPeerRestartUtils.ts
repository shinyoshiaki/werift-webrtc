import { setTimeout } from "timers/promises";

import type { DtlsClient } from "../../../dtls/src";
import { DtlsRandom } from "../../../dtls/src/handshake/random";
import {
  createClientHelloHandshake,
  createHandshakeRecord,
} from "../../../dtls/tests/utils";
import {
  MediaStreamTrack,
  type PeerConfig,
  type RTCDtlsTransport,
  RTCPeerConnection,
  type RtcpPacket,
  RtpHeader,
  RtpPacket,
} from "../../src";
import { awaitMessage, exchangeOfferAnswer, waitUntil } from "../utils";

/**
 * Shared Arrange of the DTLS peer restart tests (RFC 6347 §4.2.8): two
 * connected RTCPeerConnections with audio (pc1 → pc2) and a DataChannel over
 * one BUNDLE transport, and the ways the DTLS client side restarts or is
 * spoofed on the same ICE pair.
 */

/**
 * Arrange: audio or video (pc1 → pc2) and a DataChannel over one connected
 * BUNDLE transport. `rtcp` collects what pc2 reports to the sender of pc1.
 */
export const connectedMediaAndDataPeers = async (
  config: Partial<PeerConfig> = {},
  kind: "audio" | "video" = "audio",
) => {
  const pc1 = new RTCPeerConnection(config);
  const pc2 = new RTCPeerConnection(config);
  const track = new MediaStreamTrack({ kind });
  const { sender } = pc1.addTransceiver(track, { direction: "sendonly" });
  const rtcp: RtcpPacket[] = [];
  sender.onRtcp.subscribe((packet) => rtcp.push(packet));
  const dc1 = pc1.createDataChannel("dc");
  const remoteChannel = new Promise<any>((resolve) =>
    pc2.onDataChannel.subscribe(resolve),
  );
  const received: RtpPacket[] = [];
  pc2.onTrack.subscribe((remote) => {
    remote.onReceiveRtp.subscribe((rtp) => received.push(rtp));
  });
  await exchangeOfferAnswer(pc1, pc2);
  const dc2 = await remoteChannel;
  await waitUntil(() => dc1.readyState === "open", "dc1 did not open");
  await waitUntil(
    () =>
      pc1.connectionState === "connected" &&
      pc2.connectionState === "connected",
    "peers did not connect",
  );
  const [dtls1] = pc1.dtlsTransports;
  const [dtls2] = pc2.dtlsTransports;
  const [client, server] =
    dtls1.role === "client" ? [dtls1, dtls2] : [dtls2, dtls1];
  let sequenceNumber = 0;
  const sendRtp = async (
    count: number,
    from = sequenceNumber,
    {
      intervalMs = 10,
      timestampOffset = 0,
    }: { intervalMs?: number; timestampOffset?: number } = {},
  ) => {
    sequenceNumber = from;
    for (let i = 0; i < count; i++) {
      track.writeRtp(
        new RtpPacket(
          new RtpHeader({
            sequenceNumber: sequenceNumber,
            timestamp: (sequenceNumber * 960 + timestampOffset) >>> 0,
          }),
          Buffer.from([sequenceNumber++ & 0xff]),
        ),
      );
      await setTimeout(intervalMs);
    }
  };
  const events = { serverErrors: 0, serverStates: [] as string[] };
  server.onStateChange.subscribe((state) => events.serverStates.push(state));
  server.addEventListener("error", () => events.serverErrors++);
  return {
    pc1,
    pc2,
    dc1,
    dc2,
    received,
    rtcp,
    sendRtp,
    client,
    server,
    events,
  };
};

/** Restart the DTLS client's association on the same ICE pair (like a peer that lost its DTLS state). */
export const restartDtlsClient = (transport: RTCDtlsTransport) => {
  const socket = transport.dtls as DtlsClient;
  const reconnected = socket.onConnect.asPromise();
  socket.renegotiation();
  void socket.connect();
  return reconnected;
};

export const keyingMaterial = (transport: RTCDtlsTransport) =>
  transport.dtls!.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);

/**
 * An epoch-0 ClientHello without a cookie arriving on the server's ICE pair,
 * as anyone on the path could send it (spoofed, unauthenticated plaintext).
 */
export const injectClientHelloWithoutCookie = (transport: RTCDtlsTransport) => {
  const record = createHandshakeRecord(
    createClientHelloHandshake({ random: new DtlsRandom() }),
    { sequenceNumber: 1 },
  );
  (transport.dtls as any).transport.socket.onData(record);
};

/** RTP pc1 → pc2 and DataChannel messages both ways arrive; returns what arrived. */
export const mediaAndDataFlow = async (
  peers: Awaited<ReturnType<typeof connectedMediaAndDataPeers>>,
  label: string,
) => {
  const receivedBefore = peers.received.length;
  await peers.sendRtp(5);
  const toPc2 = awaitMessage(peers.dc2);
  peers.dc1.send(`${label}-1`);
  const toPc1 = awaitMessage(peers.dc1);
  peers.dc2.send(`${label}-2`);
  await waitUntil(
    () => peers.received.length > receivedBefore,
    `no RTP (${label})`,
  );
  return {
    rtp: peers.received.length > receivedBefore,
    messages: [String(await toPc2), String(await toPc1)],
  };
};
