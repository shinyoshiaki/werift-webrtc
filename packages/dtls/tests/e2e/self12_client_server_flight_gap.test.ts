import { describe, expect, test } from "vitest";
import { HandshakeType } from "../../src/handshake/const";
import { AlertDesc, ContentType } from "../../src/record/const";
import { parsePacket } from "../../src/record/receive";
import { DtlsVersion } from "../../src/version";
import {
  createDtlsPair,
  localAlert,
  observeDtlsPair,
  sendEachRecordAlone,
  waitUntil,
} from "../utils";

describe("e2e/self12: client waiting for the rest of the server flight", () => {
  test("a ServerKeyExchange gap that retransmissions never fill → client handshake_failure alert", async () => {
    // Arrange: server の各 record を別 datagram で送らせ、ServerKeyExchange を毎回落とす
    const pair = createDtlsPair({
      client: { protocolVersions: [DtlsVersion.V1_2] },
      server: { protocolVersions: [DtlsVersion.V1_2] },
    });
    sendEachRecordAlone(pair.serverTransport);
    pair.serverTransport.impair = (record) =>
      parsePacket(record).some(
        (p) =>
          p.recordLayerHeader.contentType === ContentType.handshake &&
          p.recordLayerHeader.epoch === 0 &&
          p.fragment[0] === HandshakeType.server_key_exchange_12,
      )
        ? []
        : [record];
    const seen = observeDtlsPair(pair);

    try {
      // Act: ハンドシェイクを開始し、再送の猶予が尽きるまで待つ
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.clientErrors.length > 0, 10_000);

      // Assert: client はローカルの handshake_failure を 1 回だけ通知し、どちらも接続しない
      expect(localAlert(seen.clientErrors)?.description).toBe(
        AlertDesc.HandshakeFailure,
      );
      expect(seen.clientConnected || seen.serverConnected).toBe(false);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  }, 15_000);
});
