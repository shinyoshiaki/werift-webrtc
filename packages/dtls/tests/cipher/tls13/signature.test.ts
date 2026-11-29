import { X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SignatureScheme } from "../../../src/cipher/const";
import { verifyCertificateVerify } from "../../../src/cipher/tls13/signature";
import { alertDescForHandshakeError } from "../../../src/engine/v1_3/flight-tx";
import { AlertDesc } from "../../../src/record/const";
import { rsaCertificateOptionsOfSize } from "../../utils";

describe("DTLS 1.3 CertificateVerify: peer RSA key size", () => {
  test("a peer RSA key over 8192 bits is refused before the signature is verified", () => {
    // Arrange: 8200 bit の RSA 鍵の証明書（署名は検証させない不正な値）
    const certDer = new X509Certificate(rsaCertificateOptionsOfSize(8200).cert)
      .raw;

    // Act: 検証させ、DTLS 1.3 エンジンがその例外から送る alert を求める
    let error: Error | undefined;
    try {
      verifyCertificateVerify(
        certDer,
        SignatureScheme.rsa_pss_rsae_sha256,
        Buffer.alloc(1025),
        true,
        Buffer.alloc(32),
      );
    } catch (e) {
      error = e as Error;
    }
    const alert = error && alertDescForHandshakeError.call({} as any, error);

    // Assert: 署名を検証する前に拒否し、送る alert は unsupported_certificate（docs のとおり）
    expect(error?.message).toBe(
      "unsupported_certificate: peer RSA key exceeds 8192 bits",
    );
    expect(alert).toBe(AlertDesc.UnsupportedCertificate);
  }, 30_000);
});
