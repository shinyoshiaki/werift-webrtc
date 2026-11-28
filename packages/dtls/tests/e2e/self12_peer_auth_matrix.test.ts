import { describe, expect, test } from "vitest";
import { ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
import {
  certificateOptions,
  createDtlsPair,
  createReplayWindowImpairment,
  hugeCertificateOptions,
  largeCertificateOptions,
  observeDtlsPair,
  seededLoss,
  waitUntil,
  wireInvariantViolations,
} from "../utils";

/**
 * DTLS 1.2 peer authentication × record layer, as a matrix instead of one
 * case per fix: for every mtu, certificate size, client-authentication mode
 * and loss pattern, both werift roles (client and server) talk to a peer with
 * an anti-replay window (RFC 6347 §4.1.2.6) and must
 *
 * - connect without an error,
 * - send every datagram within `min(mtu, 65507)` bytes,
 * - keep every plaintext record body within 2^14 bytes,
 * - give every record (fragments, retransmissions, Flight6 resends) its own
 *   epoch / sequence number, so the replay window discards nothing.
 *
 * OpenSSL as the peer: `self12_openssl_record_recovery.test.ts`.
 */

const certificates = {
  small: certificateOptions("rsa"),
  "2.5KB": largeCertificateOptions(),
  "16KiB+": hugeCertificateOptions(),
} as const;
type CertificateSize = keyof typeof certificates;
type Loss = "none" | "flight6" | "10%";

/** Whether `data` carries the server's Flight6 (its CCS or epoch>0 handshake). */
const isFlight6 = (data: Buffer) =>
  parsePacket(data).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.changeCipherSpec ||
      (p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch > 0),
  );

/**
 * Shared Arrange: a pair with the given mtu / certificate / client
 * authentication, a replay window on both directions and the loss pattern.
 * `flight6` drops every server Flight6 datagram for 300 ms after the first
 * one (the whole first Flight6 is lost; its resend follows the client's
 * Flight5 retransmission).
 */
const arrangeMatrixPair = ({
  mtu,
  certificate,
  clientAuth,
  loss,
  seed,
}: {
  mtu: number;
  certificate: CertificateSize;
  clientAuth: boolean;
  loss: Loss;
  seed: number;
}) => {
  const cert = certificates[certificate];
  const pair = createDtlsPair({
    server: { ...cert, mtu, certificateRequest: clientAuth },
    client: { ...cert, mtu },
  });
  const dropRandom = (s: number) => {
    const lose = seededLoss(0.1, s);
    return () => loss === "10%" && lose();
  };
  const clientLose = dropRandom(seed);
  const serverLose = dropRandom(seed + 1);
  let flight6LossUntil: number | undefined;
  const toServer = createReplayWindowImpairment(() => clientLose());
  const toClient = createReplayWindowImpairment((data) => {
    if (loss === "flight6" && isFlight6(data)) {
      flight6LossUntil ??= Date.now() + 300;
      if (Date.now() < flight6LossUntil) return true;
    }
    return serverLose();
  });
  pair.clientTransport.impair = toServer.impair;
  pair.serverTransport.impair = toClient.impair;
  return { pair, windows: [toServer, toClient] };
};

const cases = ([50, 61, 100, 1200, 20_000] as const).flatMap((mtu) =>
  (["small", "2.5KB", "16KiB+"] as const).flatMap((certificate) =>
    [false, true].flatMap((clientAuth) =>
      (["none", "flight6", "10%"] as const).map(
        (loss) => [mtu, certificate, clientAuth, loss] as const,
      ),
    ),
  ),
);

describe("e2e/self12 peer auth matrix: mtu × certificate × client auth × loss, replay-window peer", () => {
  test.each(cases)(
    "mtu=%s certificate=%s clientAuth=%s loss=%s",
    async (mtu, certificate, clientAuth, loss) => {
      // Arrange: 組み合わせに応じたペアと、両方向の replay window・損失
      const { pair, windows } = arrangeMatrixPair({
        mtu,
        certificate,
        clientAuth,
        loss,
        seed: mtu * 31 + certificate.length,
      });
      const seen = observeDtlsPair(pair);

      // Act: ハンドシェイクを開始し、両側の接続を待つ
      void pair.client.connect();
      await waitUntil(
        () => seen.clientConnected && seen.serverConnected,
        25_000,
      );

      // Assert: 両側が接続し、エラーがなく、両ロールの送信がすべて不変条件を満たし、
      // replay window は 1 件も捨てない
      expect(seen.clientConnected).toBe(true);
      expect(seen.serverConnected).toBe(true);
      expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      const limit = Math.min(mtu, 65_507);
      expect(wireInvariantViolations(pair.clientTransport.sent, limit)).toEqual(
        [],
      );
      expect(wireInvariantViolations(pair.serverTransport.sent, limit)).toEqual(
        [],
      );
      for (const w of windows) expect(w.discarded).toEqual([]);
      await pair.client.close();
      await pair.server.close();
    },
    30_000,
  );

  test("mtu=70000 is capped to the UDP maximum payload (65507) with a certificate over 16 KiB", async () => {
    // Arrange: mtu を UDP の上限より大きくし、16 KiB を超える証明書で相互認証する
    const { pair } = arrangeMatrixPair({
      mtu: 70_000,
      certificate: "16KiB+",
      clientAuth: true,
      loss: "none",
      seed: 1,
    });
    const seen = observeDtlsPair(pair);

    // Act: 接続する
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 10_000);

    // Assert: 両側が接続し、送信は 65507 byte 以下・平文 2^14 byte 以下・番号一意
    expect(seen.clientConnected && seen.serverConnected).toBe(true);
    expect(wireInvariantViolations(pair.clientTransport.sent, 65_507)).toEqual(
      [],
    );
    expect(wireInvariantViolations(pair.serverTransport.sent, 65_507)).toEqual(
      [],
    );
  }, 15_000);
});
