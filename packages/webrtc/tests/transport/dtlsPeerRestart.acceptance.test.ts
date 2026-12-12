import { describe, expect, test } from "vitest";

import { mutateFingerprint } from "../fixture";
import {
  connectedMediaAndDataPeers,
  injectClientHelloWithoutCookie,
  keyingMaterial,
  mediaAndDataFlow,
  restartDtlsClient,
} from "./dtlsPeerRestartUtils";

/**
 * Acceptance test of ticket 6646baee: a peer that restarts its DTLS 1.2
 * association on the same ICE pair used to be ignored after connect (v0.28.0 –
 * v0.29.3), so media and the DataChannel stopped; now werift switches to the
 * new association once it passed every check, and media and data flow again.
 * A ClientHello anyone on the path can send, or a restart with a certificate
 * that does not match a=fingerprint, never touches the working connection.
 * Two real RTCPeerConnections over loopback ICE; the restart is a real
 * DtlsClient handshake on the same ICE pair.
 */
describe("acceptance: a DTLS 1.2 peer restart on the same ICE pair is accepted safely", () => {
  test("5.1章: 相手が同じ fingerprint のまま DTLS を張り直すと、新しい鍵に乗り換わり、メディアと DataChannel が流れ続ける", async () => {
    // Arrange: 接続済みでメディアと DataChannel が通じていること (前提)
    const peers = await connectedMediaAndDataPeers();
    try {
      expect(await mediaAndDataFlow(peers, "before")).toEqual({
        rtp: true,
        messages: ["before-1", "before-2"],
      });
      const keysBefore = keyingMaterial(peers.server);

      // Act: DTLS クライアント側だけが同じ ICE ペアで DTLS を最初から張り直す (修正前はサーバーが無視してタイムアウトした)
      await restartDtlsClient(peers.client);

      // Assert: サーバーは新しい鍵に乗り換え、両端の鍵が一致し、状態は connected のまま
      expect(keyingMaterial(peers.server).equals(keysBefore)).toBe(false);
      expect(keyingMaterial(peers.server)).toEqual(
        keyingMaterial(peers.client),
      );
      expect(peers.events).toEqual({ serverErrors: 0, serverStates: [] });

      // Assert: 新しい鍵で RTP と DataChannel の双方向メッセージが届く
      expect(await mediaAndDataFlow(peers, "after")).toEqual({
        rtp: true,
        messages: ["after-1", "after-2"],
      });
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);

  test("1.3章・4章: 経路上の誰でも送れる cookie なしの ClientHello では、接続中の鍵も状態も変わらない", async () => {
    // Arrange: 接続済みのペアと、その時点の鍵
    const peers = await connectedMediaAndDataPeers();
    try {
      const keysBefore = keyingMaterial(peers.server);
      const srtpBefore = peers.server.srtp;

      // Act: サーバーの ICE ペアに cookie なしの ClientHello を届ける (v0.27 以前はこれ 1 通で鍵が消えた)
      injectClientHelloWithoutCookie(peers.server);

      // Assert: 鍵・SRTP セッション・状態は変わらず、エラーも出ない
      expect(keyingMaterial(peers.server)).toEqual(keysBefore);
      expect(peers.server.srtp).toBe(srtpBefore);
      expect(peers.events).toEqual({ serverErrors: 0, serverStates: [] });

      // Assert: 同じ接続でメディアと DataChannel が流れ続ける
      expect(await mediaAndDataFlow(peers, "kept")).toEqual({
        rtp: true,
        messages: ["kept-1", "kept-2"],
      });
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);

  test("2.2章: a=fingerprint と一致しない証明書での張り直しには乗り換えず、サーバー側の鍵と状態は変わらない", async () => {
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
      const clientFailed = new Promise<void>((resolve) =>
        peers.client.dtls!.onError.subscribe(() => resolve()),
      );

      // Act: DTLS クライアント側が張り直しを試み、サーバーの検証で拒否される
      void restartDtlsClient(peers.client);
      await clientFailed;

      // Assert: サーバーは乗り換えず、鍵と状態は変わらず、エラーも出ない
      expect(keyingMaterial(peers.server)).toEqual(keysBefore);
      expect(peers.server.state).toBe("connected");
      expect(peers.events).toEqual({ serverErrors: 0, serverStates: [] });
    } finally {
      await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
    }
  }, 30_000);
});
