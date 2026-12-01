import { describe, expect, test } from "vitest";
import { AlertDesc } from "../../src/record/const";
import {
  createDtlsPair,
  localAlert,
  observeDtlsPair,
  waitUntil,
} from "../utils";

describe("DTLS 1.2 verifyRemoteCertificate without a peer certificate", () => {
  test("a server with a verifier but without certificateRequest fails with bad_certificate and a reason, without calling the verifier", async () => {
    // Arrange: certificateRequest なしで verifier を設定した server（client 証明書は届かない）
    const verified: Buffer[] = [];
    const pair = createDtlsPair({
      server: {
        verifyRemoteCertificate: (certificate) => {
          verified.push(certificate);
          return true;
        },
      },
    });
    const seen = observeDtlsPair(pair);

    try {
      // Act: ハンドシェイクを開始し、server の失敗を待つ
      void pair.client.connect().catch(() => {});
      await waitUntil(() => seen.serverErrors.length > 0);

      // Assert: server は bad_certificate で終わり、理由の Error が付き、verifier は呼ばれない
      const alert = localAlert(seen.serverErrors);
      expect(alert?.description).toBe(AlertDesc.BadCertificate);
      expect((alert?.reason as Error | undefined)?.message).toMatch(
        /no peer certificate was received/,
      );
      expect(verified).toEqual([]);
      expect(seen.serverConnected).toBe(false);
    } finally {
      await pair.client.close().catch(() => {});
      await pair.server.close().catch(() => {});
    }
  });
});
