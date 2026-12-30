import { setTimeout } from "timers/promises";

import { mutateFingerprint } from "../fixture";
import { awaitMessage, waitUntil } from "../utils";
import {
  connectedMediaAndDataPeers,
  keyingMaterial,
  restartDtlsClient,
} from "./dtlsPeerRestartUtils";

/**
 * A DTLS 1.2 peer that starts a new association on the same ICE pair (peer
 * restart, RFC 6347 §4.2.8): the DTLS server switches once the new handshake
 * passed the a=fingerprint check, both sides re-key SRTP, and media and the
 * DataChannel (SCTP over the new DTLS association) flow again. A new
 * certificate that does not match a=fingerprint is never switched to.
 */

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

  test("a peer that restarts with other sequence numbers is not reported as loss or jitter", async () => {
    // Arrange: 20000 から 20 個を受信する
    const peers = await connectedMediaAndDataPeers();
    try {
      await peers.sendRtp(20, 20_000);
      await waitUntil(() => peers.received.length >= 20, "no RTP");
      const receiver = peers.pc2.getReceivers()[0]!;
      const reportOf = () =>
        (receiver as any).buildReceiverReports()[0].reports[0];
      expect(reportOf()).toMatchObject({ packetsLost: 0, fractionLost: 0 });
      const { srtp } = peers.pc2.dtlsTransports[0]!;

      // Act: DTLS を張り直し、送信側は後ろの番号と timestamp から再開する
      await restartDtlsClient(peers.client);
      await waitUntil(
        () => peers.pc2.dtlsTransports[0]!.srtp !== srtp,
        "pc2 did not re-key",
      );
      const before = peers.received.length;
      await peers.sendRtp(20, 5_000);
      await waitUntil(
        () => peers.received.length >= before + 20,
        "no RTP after restart",
      );

      // Assert: 跳んだ番号は損失にならず、timestamp の跳びも jitter (48 kHz) に入らない
      const report = reportOf();
      expect(report).toMatchObject({ packetsLost: 0, fractionLost: 0 });
      expect(report.highestSequence & 0xffff).toBe(5_019);
      expect(report.jitter).toBeLessThan(48_000);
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
