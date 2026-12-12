import { setTimeout } from "timers/promises";

import type { DtlsClient } from "../../../dtls/src";
import {
  MediaStreamTrack,
  type RTCDtlsTransport,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
} from "../../src";
import { mutateFingerprint } from "../fixture";
import { awaitMessage, exchangeOfferAnswer, waitUntil } from "../utils";

/**
 * A DTLS 1.2 peer that starts a new association on the same ICE pair (peer
 * restart, RFC 6347 §4.2.8): the DTLS server switches once the new handshake
 * passed the a=fingerprint check, both sides re-key SRTP, and media and the
 * DataChannel (SCTP over the new DTLS association) flow again. A new
 * certificate that does not match a=fingerprint is never switched to.
 */

/** Arrange: audio (pc1 → pc2) and a DataChannel over one connected BUNDLE transport. */
const connectedMediaAndDataPeers = async () => {
  const pc1 = new RTCPeerConnection();
  const pc2 = new RTCPeerConnection();
  const track = new MediaStreamTrack({ kind: "audio" });
  pc1.addTransceiver(track, { direction: "sendonly" });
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
  const sendRtp = async (count: number) => {
    for (let i = 0; i < count; i++) {
      track.writeRtp(
        new RtpPacket(
          new RtpHeader({
            sequenceNumber: sequenceNumber,
            timestamp: sequenceNumber * 960,
          }),
          Buffer.from([sequenceNumber++ & 0xff]),
        ),
      );
      await setTimeout(10);
    }
  };
  const events = { serverErrors: 0, serverStates: [] as string[] };
  server.onStateChange.subscribe((state) => events.serverStates.push(state));
  server.addEventListener("error", () => events.serverErrors++);
  return { pc1, pc2, dc1, dc2, received, sendRtp, client, server, events };
};

/** Restart the DTLS client's association on the same ICE pair (like a peer that lost its DTLS state). */
const restartDtlsClient = (transport: RTCDtlsTransport) => {
  const socket = transport.dtls as DtlsClient;
  const reconnected = socket.onConnect.asPromise();
  socket.renegotiation();
  void socket.connect();
  return reconnected;
};

const keyingMaterial = (transport: RTCDtlsTransport) =>
  transport.dtls!.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);

describe("RTCDtlsTransport DTLS peer restart", () => {
  test("media and DataChannel recover after the DTLS client restarts its association on the same ICE pair", async () => {
    // Arrange: 接続済みで、メディアが届いていることを確かめる
    const peers = await connectedMediaAndDataPeers();
    try {
      await peers.sendRtp(5);
      await waitUntil(() => peers.received.length > 0, "no RTP before restart");
      const keysBefore = keyingMaterial(peers.server);
      const srtpBefore = peers.server.srtp;
      const clientSrtpBefore = peers.client.srtp;
      let peerRestarts = 0;
      peers.server.dtls!.onPeerRestart.subscribe(() => peerRestarts++);

      // Act: DTLS クライアント側だけが同じ ICE ペアで DTLS を最初から張り直す
      await restartDtlsClient(peers.client);
      await waitUntil(() => peerRestarts > 0, "server did not switch");

      // Assert: サーバーは 1 回だけ乗り換え、鍵と SRTP セッションが新しくなり、状態は connected のまま
      expect(peerRestarts).toBe(1);
      expect(keyingMaterial(peers.server)).toEqual(
        keyingMaterial(peers.client),
      );
      expect(keyingMaterial(peers.server).equals(keysBefore)).toBe(false);
      expect(peers.server.srtp).not.toBe(srtpBefore);
      expect(peers.server.state).toBe("connected");
      expect(peers.events).toEqual({ serverErrors: 0, serverStates: [] });
      // Assert: 張り直した DTLS クライアント側も、接続中の onConnect（ローカルの renegotiation()）で SRTP を入れ直す
      expect(peers.client.srtp).not.toBe(clientSrtpBefore);
      expect(peers.client.state).toBe("connected");

      // Act: 張り直した後にメディアと DataChannel のメッセージを送る
      const receivedBefore = peers.received.length;
      await peers.sendRtp(5);
      const toPc2 = awaitMessage(peers.dc2);
      peers.dc1.send("after-restart-1");
      const toPc1 = awaitMessage(peers.dc1);
      peers.dc2.send("after-restart-2");

      // Assert: 新しい鍵で RTP が届き、DataChannel も双方向に届く
      await waitUntil(
        () => peers.received.length > receivedBefore,
        "no RTP after restart",
      );
      expect(String(await toPc2)).toBe("after-restart-1");
      expect(String(await toPc1)).toBe("after-restart-2");
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);

  test("a restart whose certificate does not match a=fingerprint is not switched to and the transport stays connected", async () => {
    // Arrange: サーバー側の a=fingerprint を書き換え、張り直しの証明書が一致しないようにする
    const peers = await connectedMediaAndDataPeers();
    try {
      const remote = (peers.server as any).remoteParameters;
      (peers.server as any).remoteParameters = {
        ...remote,
        fingerprints: remote.fingerprints.map((f: any) => ({
          ...f,
          value: mutateFingerprint(f.value),
        })),
      };
      const keysBefore = keyingMaterial(peers.server);
      const srtpBefore = peers.server.srtp;
      let peerRestarts = 0;
      peers.server.dtls!.onPeerRestart.subscribe(() => peerRestarts++);
      const clientFailed = new Promise<void>((resolve) =>
        peers.client.dtls!.onError.subscribe(() => resolve()),
      );

      // Act: DTLS クライアント側が張り直しを試みる
      void restartDtlsClient(peers.client);
      await clientFailed;
      await setTimeout(100);

      // Assert: サーバーは乗り換えず、鍵・SRTP・状態は変わらず、エラーも出ない
      expect(peerRestarts).toBe(0);
      expect(keyingMaterial(peers.server)).toEqual(keysBefore);
      expect(peers.server.srtp).toBe(srtpBefore);
      expect(peers.server.state).toBe("connected");
      expect(peers.events).toEqual({ serverErrors: 0, serverStates: [] });
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);

  test("a restart that negotiates no SRTP profile fails the transport instead of silently stopping media", async () => {
    // Arrange: 張り直すクライアントが use_srtp を提示しないようにする
    const peers = await connectedMediaAndDataPeers();
    try {
      (peers.client.dtls as any).options.srtpProfiles = [];
      const serverError = new Promise<any>((resolve) =>
        peers.server.addEventListener("error", resolve),
      );

      // Act: SRTP なしで張り直す
      await restartDtlsClient(peers.client);
      const event = await serverError;

      // Assert: サーバーは乗り換えた後に SRTP 鍵を作れず、failed と error イベントで通知する
      expect(peers.server.state).toBe("failed");
      expect(peers.events.serverStates).toEqual(["failed"]);
      expect(event.error.errorDetail).toBe("dtls-failure");
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);
});
