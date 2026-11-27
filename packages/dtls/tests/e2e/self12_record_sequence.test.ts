import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { ContentType } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { parsePacket } from "../../src/record/receive";
import {
  createDtlsPair,
  createReplayWindowImpairment,
  largeCertificateOptions,
  observeDtlsPair,
  sentRecordNumbers,
  sentRecords,
  waitUntil,
} from "../utils";

/**
 * RFC 6347 §4.1: every DTLS 1.2 record of an epoch carries its own sequence
 * number, also a record of a retransmitted flight. Otherwise a peer with an
 * anti-replay window (RFC 6347 §4.1.2.6) discards the retransmission as a
 * duplicate and never answers it.
 */

/** Whether `data` carries a ChangeCipherSpec or an epoch>0 handshake record (Flight6). */
const isFlight6Datagram = (data: Buffer) =>
  parsePacket(data).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.changeCipherSpec ||
      (p.recordLayerHeader.contentType === ContentType.handshake &&
        p.recordLayerHeader.epoch > 0),
  );

/** Lose the server's first Flight6 (its CCS and Finished datagrams). */
const loseFirstFlight6 = () => {
  let lost = 0;
  return (data: Buffer) => {
    if (lost < 2 && isFlight6Datagram(data)) {
      lost++;
      return true;
    }
    return false;
  };
};

describe("e2e/self12: record sequence numbers", () => {
  test("a peer with a replay window answers the retransmitted Flight5 when the server's Flight6 is lost", async () => {
    // Arrange: 両方向に replay window を持たせ、server の最初の Flight6 を失わせる
    const pair = createDtlsPair();
    const towardServer = createReplayWindowImpairment();
    const towardClient = createReplayWindowImpairment(loseFirstFlight6());
    pair.clientTransport.impair = towardServer.impair;
    pair.serverTransport.impair = towardClient.impair;
    const seen = observeDtlsPair(pair);

    // Act: 接続する（client の Flight5 再送に server が Flight6 の再送で応える必要がある）
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 5000);

    // Assert: 再送された Flight5 は新しい sequence number を持つため replay window で
    // 捨てられず、server の Flight6 の再送で両側が接続する
    expect(towardServer.discarded).toEqual([]);
    expect(seen.clientConnected).toBe(true);
    expect(seen.serverConnected).toBe(true);
    expect(seen.clientErrors).toEqual([]);
    expect(seen.serverErrors).toEqual([]);
  }, 10_000);

  test("every record has its own epoch / sequence number: fragments, retransmissions, a resent Flight6 and application data", async () => {
    // Arrange: 両側に複数 record に分割される大きな証明書（相互認証）を使い、
    // server の最初の Flight6 を失わせて Flight5 の再送と Flight6 の再送を起こす
    const pair = createDtlsPair({
      server: { ...largeCertificateOptions(), certificateRequest: true },
      client: largeCertificateOptions(),
    });
    const lose = loseFirstFlight6();
    pair.serverTransport.impair = (data) => (lose(data) ? [] : [data]);
    const seen = observeDtlsPair(pair);

    // Act: 接続し、双方からアプリデータを送る
    void pair.client.connect();
    await waitUntil(() => seen.clientConnected && seen.serverConnected, 5000);
    await pair.client.send(Buffer.from("from-client"));
    await pair.server.send(Buffer.from("from-server"));
    await waitUntil(
      () => seen.clientData.length > 0 && seen.serverData.length > 0,
    );

    // Assert: 証明書は複数 record に分かれ、Flight6 は再送され、各側が送った
    // record の epoch / sequence number はすべて異なる
    for (const transport of [pair.clientTransport, pair.serverTransport]) {
      const certificateRecords = sentRecords(transport.sent).filter(
        (r) =>
          r.contentType === ContentType.handshake &&
          r.epoch === 0 &&
          FragmentedHandshake.deSerialize(r.fragment).msg_type ===
            HandshakeType.certificate_11,
      );
      expect(certificateRecords.length).toBeGreaterThan(1);
      const numbers = sentRecordNumbers(transport.sent);
      expect(new Set(numbers).size).toBe(numbers.length);
    }
    expect(
      sentRecords(pair.serverTransport.sent).filter(
        (r) => r.contentType === ContentType.changeCipherSpec,
      ).length,
    ).toBeGreaterThan(1);
    expect(seen.clientData.map(String)).toEqual(["from-server"]);
    expect(seen.serverData.map(String)).toEqual(["from-client"]);
  }, 10_000);
});
