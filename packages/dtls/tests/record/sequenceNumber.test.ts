import { ContentType } from "../../src";
import { SessionType } from "../../src/cipher/suites/abstract";
import {
  COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
  DtlsContext,
} from "../../src/context/dtls";
import { HandshakeType } from "../../src/handshake/const";
import {
  connectDtlsPair,
  createDtlsPair,
  type PairedTransport,
  sentRecords,
} from "../utils";

/** epoch ごとの record sequence number 一覧 */
const sequenceNumbersOf = (transport: PairedTransport, epoch: number) =>
  sentRecords(transport.sent)
    .filter((r) => r.epoch === epoch)
    .map((r) => ({
      contentType: r.contentType,
      sequenceNumber: r.sequenceNumber,
    }));

describe("record sequence number (RFC 6347 §4.1)", () => {
  test.each(["client", "server"] as const)(
    "%s の Finished は epoch 1 の 0 番で、epoch 1 の番号は重複しない",
    async (side) => {
      // Arrange
      const pair = createDtlsPair({ server: { certificateRequest: true } });
      await connectDtlsPair(pair);
      const socket = side === "client" ? pair.client : pair.server;
      const transport =
        side === "client" ? pair.clientTransport : pair.serverTransport;

      // Act: 確立後に application data と close_notify を送る
      await socket.send(Buffer.from("1"));
      await socket.send(Buffer.from("2"));
      await socket.close({ notify: true });

      // Assert: epoch 1 は Finished(0) から 1 ずつ増え、同じ番号を使わない
      const records = sequenceNumbersOf(transport, 1);
      expect(records).toEqual([
        { contentType: ContentType.handshake, sequenceNumber: 0 },
        { contentType: ContentType.applicationData, sequenceNumber: 1 },
        { contentType: ContentType.applicationData, sequenceNumber: 2 },
        { contentType: ContentType.alert, sequenceNumber: 3 },
      ]);
    },
  );

  test("every write epoch, epoch 0 included, numbers its records from 0", () => {
    // Arrange: まだ何も送っていない DTLS 1.2 の context
    const dtls = new DtlsContext({} as any, SessionType.CLIENT);

    // Act / Assert: epoch 0 と epoch 1 の最初の番号はどちらも 0 で、epoch ごとに独立して 1 ずつ増える
    expect(dtls.recordSequenceNumber).toBe(-1);
    expect(dtls.peekNextRecordSequenceNumber(0)).toBe(0);
    expect(dtls.nextRecordSequenceNumber(0)).toBe(0);
    expect(dtls.nextRecordSequenceNumber(0)).toBe(1);
    expect(dtls.peekNextRecordSequenceNumber(1)).toBe(0);
    expect(dtls.nextRecordSequenceNumber(1)).toBe(0);
    expect(dtls.nextRecordSequenceNumber(0)).toBe(2);
    expect(dtls.nextRecordSequenceNumber(1)).toBe(1);
  });

  test("the first ClientHello of a handshake is record 0 of epoch 0, and the cookie ClientHello continues from 65536 without gaps", async () => {
    // Arrange: DTLS 1.2 のペア
    const pair = createDtlsPair({ server: { certificateRequest: true } });

    // Act: 損失のない経路で接続する
    await connectDtlsPair(pair);

    // Assert: client の最初の epoch 0 レコードは ClientHello で番号 0
    const records = sentRecords(pair.clientTransport.sent).filter(
      (r) => r.epoch === 0,
    );
    expect(records[0].contentType).toBe(ContentType.handshake);
    expect(records[0].fragment[0]).toBe(HandshakeType.client_hello_1);
    expect(records[0].sequenceNumber).toBe(0);
    // Assert: cookie 付き ClientHello から後は 65536 から欠番も重複もなく続く
    //（独自採番の server の HelloVerifyRequest の番号と重ならない）
    const cookiePath = records.slice(1);
    expect(cookiePath[0].fragment[0]).toBe(HandshakeType.client_hello_1);
    expect(cookiePath.map((r) => r.sequenceNumber)).toEqual(
      cookiePath.map((_, i) => COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE + i),
    );
    // Assert: server の HelloVerifyRequest は最初の ClientHello の番号 0 を echo する
    const server = sentRecords(pair.serverTransport.sent).filter(
      (r) => r.epoch === 0,
    );
    expect(server[0].fragment[0]).toBe(HandshakeType.hello_verify_request_3);
    expect(server[0].sequenceNumber).toBe(0);

    await pair.client.close().catch(() => {});
    await pair.server.close().catch(() => {});
  });
});
