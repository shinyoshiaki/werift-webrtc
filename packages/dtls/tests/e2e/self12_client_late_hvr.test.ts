import { describe, expect, test } from "vitest";
import { COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE } from "../../src/context/dtls";
import { HandshakeType } from "../../src/handshake/const";
import { ServerHelloVerifyRequest } from "../../src/handshake/message/server/helloVerifyRequest";
import { ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
import { DtlsVersion } from "../../src/version";
import {
  createDtlsPair,
  createHandshakeRecord,
  observeDtlsPair,
  sendEachRecordAlone,
  sentRecords,
  waitUntil,
} from "../utils";

/** epoch 0 の handshake record が `type` のメッセージか */
const isHandshakeRecord = (record: Buffer, type: number) =>
  parsePacket(record).some(
    (p) =>
      p.recordLayerHeader.contentType === ContentType.handshake &&
      p.recordLayerHeader.epoch === 0 &&
      p.fragment[0] === type,
  );

describe("e2e/self12: client HelloVerifyRequest after the ServerHello", () => {
  test("a HelloVerifyRequest that arrives after the ServerHello is ignored, even when it echoes the cookie ClientHello", async () => {
    // Arrange: DTLS 1.2 のペア。server の各 record を別 datagram で送らせ、
    // ServerHello だけを先に届けて残りの Flight4 を止める
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_2] },
      server: { protocolVersions: [DtlsVersion.V1_2] },
    });
    sendEachRecordAlone(pair.serverTransport);
    const held: Buffer[] = [];
    let serverHelloSeen = false;
    let released = false;
    pair.serverTransport.impair = (record) => {
      if (isHandshakeRecord(record, HandshakeType.server_hello_2)) {
        serverHelloSeen = true;
        return [record];
      }
      if (serverHelloSeen && !released) {
        held.push(record);
        return [];
      }
      return [record];
    };
    const seen = observeDtlsPair(pair);
    const forgedCookie = Buffer.alloc(20, 0xee);
    const forged = new ServerHelloVerifyRequest(
      { major: 254, minor: 253 },
      forgedCookie,
    ).toFragment();
    forged.message_seq = 1;

    try {
      void pair.client.connect().catch(() => {});
      await waitUntil(() => serverHelloSeen, 3000);
      await new Promise((r) => setTimeout(r, 20));

      // Act: cookie 付き ClientHello のレコード番号を echo する、新しい cookie の
      // HelloVerifyRequest を届けてから、止めていた Flight4 の残りを届ける
      pair.clientTransport.onData(
        createHandshakeRecord(forged, {
          sequenceNumber: COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
        }),
        pair.serverTransport.address,
      );
      await new Promise((r) => setTimeout(r, 20));
      released = true;
      for (const record of held.splice(0)) {
        pair.clientTransport.onData(record, pair.serverTransport.address);
      }
      await waitUntil(() => seen.clientConnected && seen.serverConnected, 5000);

      // Assert: 偽の cookie で ClientHello を出し直さず、両側がエラーなく接続する
      const resentWithForgedCookie = sentRecords(
        pair.clientTransport.sent,
      ).some(
        (r) =>
          r.contentType === ContentType.handshake &&
          r.fragment[0] === HandshakeType.client_hello_1 &&
          r.fragment.includes(forgedCookie),
      );
      expect(resentWithForgedCookie).toBe(false);
      expect(seen.clientErrors).toEqual([]);
      expect(seen.serverErrors).toEqual([]);
      expect(seen.clientConnected && seen.serverConnected).toBe(true);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 15_000);
});
