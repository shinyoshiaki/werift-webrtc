import { createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";

import {
  createMlDsa44Certificate,
  isMlDsa44Key,
  isMlDsa44Supported,
} from "../../../src/cipher/tls13/mlDsa";
import {
  selectSignatureScheme,
  signCertificateVerify,
  verifyCertificateVerify,
} from "../../../src/cipher/tls13/signature";
import {
  DEFAULT_SIGNATURE_SCHEMES,
  SignatureScheme13,
} from "../../../src/handshake/extensions/signatureAlgorithms";
import { certPem as rsaCert, keyPem as rsaKey } from "../../fixture";
import { derOf } from "../../pqAuth13";
import { flipByte } from "../../utils";

const { mldsa44 } = SignatureScheme13;
const TRANSCRIPT = Buffer.from("transcript");
/** DER of the OIDs id-ml-dsa-44 and id-alg-unsigned. */
const ML_DSA_44_OID = Buffer.from("0609608648016503040311", "hex");
const UNSIGNED_OID = Buffer.from("06082b06010505070624", "hex");
const count = (der: Buffer, part: Buffer) =>
  der.toString("hex").split(part.toString("hex")).length - 1;

describe("ML-DSA-44 certificates and CertificateVerify", () => {
  test("a self-signed certificate verifies with its own key and carries id-ml-dsa-44 three times", () => {
    // Act: 既定（自己署名）の証明書を作る
    const { certPem, keyPem } = createMlDsa44Certificate();
    const cert = new X509Certificate(certPem);

    // Assert: 公開鍵・秘密鍵は ML-DSA-44 で対になり、自己署名が検証できる
    expect(isMlDsa44Supported()).toBe(true);
    expect(isMlDsa44Key(cert.publicKey)).toBe(true);
    expect(cert.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
    expect(cert.verify(cert.publicKey)).toBe(true);
    // Assert: tbs の signature・SPKI・signatureAlgorithm が同じ OID（パラメータなし）
    expect(count(cert.raw, ML_DSA_44_OID)).toBe(3);
  });

  test("an unsigned certificate (RFC 9925) has id-alg-unsigned twice, an empty signature and no ML-DSA signature bytes", () => {
    // Act: 比較用の自己署名証明書と、無署名の証明書を作る
    const signed = derOf(createMlDsa44Certificate().certPem);
    const { certPem } = createMlDsa44Certificate({ unsigned: true });
    const der = derOf(certPem);

    // Assert: id-alg-unsigned が 2 箇所、末尾は長さ 0 の BIT STRING（03 01 00）
    expect(count(der, UNSIGNED_OID)).toBe(2);
    expect(der.subarray(-3).toString("hex")).toBe("030100");
    // Assert: 署名 2420 byte 分だけ小さい
    expect(signed.length - der.length).toBeGreaterThan(2400);
    expect(isMlDsa44Key(new X509Certificate(certPem).publicKey)).toBe(true);
  });

  test.each([
    ["self-signed", false],
    ["unsigned", true],
  ])(
    "CertificateVerify by the key of a %s certificate verifies, and any change fails",
    (_name, unsigned) => {
      // Arrange: 証明書とその秘密鍵
      const { certPem, keyPem } = createMlDsa44Certificate({ unsigned });
      const der = derOf(certPem);

      // Act: server として署名する
      const { algorithm, signature } = signCertificateVerify(
        keyPem,
        true,
        TRANSCRIPT,
        selectSignatureScheme(keyPem, [mldsa44]),
      );
      const check = (sig: Buffer, isServer: boolean, transcript: Buffer) =>
        verifyCertificateVerify(der, algorithm, sig, isServer, transcript);

      // Assert: 正しい署名だけが通る（改変した署名・別の役割・別の transcript は失敗）
      expect(algorithm).toBe(mldsa44);
      expect(signature.length).toBe(2420);
      expect(check(signature, true, TRANSCRIPT)).toBe(true);
      expect(check(flipByte(signature, 0), true, TRANSCRIPT)).toBe(false);
      expect(check(signature, false, TRANSCRIPT)).toBe(false);
      expect(check(signature, true, Buffer.from("other"))).toBe(false);
    },
  );

  test("schemes and key types do not mix, and the default list does not contain mldsa44", () => {
    // Arrange: ML-DSA-44 の証明書と鍵（RSA の鍵は fixture を使う）
    const { certPem, keyPem } = createMlDsa44Certificate();

    // Act / Assert: 既定の一覧は変わらず、ML-DSA 鍵は既定の方式を選べない
    expect(DEFAULT_SIGNATURE_SCHEMES).not.toContain(mldsa44);
    expect(() =>
      selectSignatureScheme(keyPem, DEFAULT_SIGNATURE_SCHEMES),
    ).toThrow(/no overlapping/);
    expect(() => selectSignatureScheme(rsaKey, [mldsa44])).toThrow(
      /no overlapping/,
    );
    // Act / Assert: 鍵の種類と異なる方式の CertificateVerify は illegal_parameter
    expect(() =>
      verifyCertificateVerify(
        derOf(rsaCert),
        mldsa44,
        Buffer.alloc(2420),
        true,
        TRANSCRIPT,
      ),
    ).toThrow(/illegal_parameter/);
    expect(() =>
      verifyCertificateVerify(
        derOf(certPem),
        SignatureScheme13.rsa_pss_rsae_sha256,
        Buffer.alloc(256),
        true,
        TRANSCRIPT,
      ),
    ).toThrow();
  });
});
