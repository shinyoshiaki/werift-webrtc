import { X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";
import { SignatureScheme } from "../../../src/cipher/const";
import { verifyCertificateVerify } from "../../../src/cipher/tls13/signature";
import { rsaCertificateOptionsOfSize } from "../../utils";

describe("DTLS 1.3 CertificateVerify: peer RSA key size", () => {
  test("a peer RSA key over 8192 bits is refused before the signature is verified", () => {
    // Arrange: 8200 bit の RSA 鍵の証明書（署名は検証させない不正な値）
    const certDer = new X509Certificate(rsaCertificateOptionsOfSize(8200).cert)
      .raw;

    // Act / Assert: 署名を検証する前に unsupported_certificate で拒否する
    expect(() =>
      verifyCertificateVerify(
        certDer,
        SignatureScheme.rsa_pss_rsae_sha256,
        Buffer.alloc(1025),
        true,
        Buffer.alloc(32),
      ),
    ).toThrow("unsupported_certificate: peer RSA key exceeds 8192 bits");
  }, 30_000);
});
