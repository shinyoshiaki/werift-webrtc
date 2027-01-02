import { describe, expect, test } from "vitest";

import { SignatureScheme13 } from "../../src/handshake/extensions/signatureAlgorithms";
import { ClientHello } from "../../src/handshake/message/client/hello";
import { CLIENT_HELLO, epoch0Messages } from "../hybrid13";
import {
  classicOptions,
  closePair,
  createPqAuthPair,
  runHandshake,
} from "../pqAuth13";

const SIGNATURE_ALGORITHMS = 13;

/**
 * The authentication itself is covered by the properties in
 * `tests/pbt/{mlDsa,peerAuthHandshake,peerAuthRejection,peerAuthOptions}`.
 */
describe("e2e/self13 ML-DSA-44 peer authentication (experimental)", () => {
  test("without the option the ClientHello offers the same schemes as before", async () => {
    // Arrange: 実験オプションなし
    const pair = createPqAuthPair({
      client: classicOptions(),
      server: classicOptions(),
    });
    try {
      // Act: 既定の設定でハンドシェイクを完了する
      const seen = await runHandshake(pair);

      const [body] = epoch0Messages(pair.clientTransport.sent, CLIENT_HELLO);
      const offered = ClientHello.deSerialize(body).extensions.find(
        (e) => e.type === SIGNATURE_ALGORITHMS,
      );

      // Assert: mldsa44(0x0904) は現れず、従来の方式で認証する
      expect(seen.clientConnected).toBe(true);
      expect(offered?.data.toString("hex")).not.toContain("0904");
      expect(pair.client.peerAuthentication).toEqual({
        type: "certificate",
        signatureScheme: SignatureScheme13.rsa_pss_rsae_sha256,
      });
    } finally {
      await closePair(pair);
    }
  });
});
