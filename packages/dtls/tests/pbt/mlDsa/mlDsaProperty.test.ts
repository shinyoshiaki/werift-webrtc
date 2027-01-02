import { createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  createMlDsa44Certificate,
  isMlDsa44Key,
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
import { derOf } from "../../pqAuth13";
import { certificateOptions } from "../../utils";

/**
 * ML-DSA-44 certificates and CertificateVerify (experimental), next to the
 * classic keys:
 * - a certificate is self-signed (RFC 9881) or has no signature (RFC 9925),
 *   and carries its key either way;
 * - a CertificateVerify verifies only with the signer's certificate, role,
 *   transcript and signature unchanged;
 * - a key never signs or verifies with the scheme of another key type, and no
 *   default scheme fits an ML-DSA key.
 *
 * CI runs `WERIFT_DTLS_ML_DSA_SEEDS` (default 60) seeds from
 * `WERIFT_DTLS_ML_DSA_SEED` (default 1).
 */
const { mldsa44 } = SignatureScheme13;
/** DER of the OIDs id-ml-dsa-44 and id-alg-unsigned. */
const ML_DSA_44_OID = "0609608648016503040311";
const UNSIGNED_OID = "06082b06010505070624";
const count = (der: Buffer, part: string) =>
  der.toString("hex").split(part).length - 1;

describe(
  "ML-DSA-44 peer authentication primitives (property)",
  propertyOptions(),
  () => {
    const { cases, title } = propertySeeds("WERIFT_DTLS_ML_DSA", { seeds: 60 });
    const classic = (["ec", "rsa"] as const).map((type) => {
      const { cert, key } = certificateOptions(type);
      return { type, der: derOf(cert), keyPem: key };
    });

    test.each(cases)(
      title("only the unchanged signature of the certificate's key verifies"),
      ({ seed }) => {
        // Arrange: 自己署名か無署名の証明書と、乱数の transcript
        const random = seededRandom(seed);
        const unsigned = random.chance(0.5);
        const isServer = random.chance(0.5);
        const transcript = Buffer.from(
          Array.from({ length: random.int(1, 64) }, () => random.int(0, 256)),
        );
        const flipBit = (value: Buffer) => {
          const copy = Buffer.from(value);
          copy[random.int(0, copy.length)] ^= 1 << random.int(0, 8);
          return copy;
        };

        // Act: 証明書を作る
        const { certPem, keyPem } = createMlDsa44Certificate({ unsigned });
        const cert = new X509Certificate(certPem);
        const der = derOf(certPem);

        // Assert: 公開鍵と秘密鍵が対になる
        expect(isMlDsa44Key(cert.publicKey)).toBe(true);
        expect(cert.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
        if (unsigned) {
          // Assert: 署名の OID は id-alg-unsigned が 2 箇所、末尾は長さ 0 の BIT STRING
          expect(count(der, UNSIGNED_OID)).toBe(2);
          expect(count(der, ML_DSA_44_OID)).toBe(1);
          expect(der.subarray(-3).toString("hex")).toBe("030100");
          // Assert: 2420 byte の署名を含み得ない大きさである
          expect(der.length).toBeLessThan(1312 + 400);
        } else {
          // Assert: tbs・SPKI・署名の OID が同じで、自己署名を検証できる
          expect(count(der, ML_DSA_44_OID)).toBe(3);
          expect(cert.verify(cert.publicKey)).toBe(true);
        }

        // Act: CertificateVerify に署名する
        const { algorithm, signature } = signCertificateVerify(
          keyPem,
          isServer,
          transcript,
          selectSignatureScheme(keyPem, [mldsa44]),
        );
        const check = (
          sig: Buffer,
          role: boolean,
          hash: Buffer,
          certificate = der,
        ) => verifyCertificateVerify(certificate, algorithm, sig, role, hash);

        // Assert: 元の組み合わせだけが通る
        expect(algorithm).toBe(0x0904);
        expect(signature.length).toBe(2420);
        expect(check(signature, isServer, transcript)).toBe(true);
        expect(check(flipBit(signature), isServer, transcript)).toBe(false);
        expect(check(signature, !isServer, transcript)).toBe(false);
        expect(check(signature, isServer, flipBit(transcript))).toBe(false);
        const other = derOf(createMlDsa44Certificate({ unsigned }).certPem);
        expect(check(signature, isServer, transcript, other)).toBe(false);

        // Act / Assert: 既定の方式に ML-DSA はなく、ML-DSA の鍵は既定の方式で署名しない
        expect(DEFAULT_SIGNATURE_SCHEMES).not.toContain(mldsa44);
        expect(() =>
          selectSignatureScheme(keyPem, DEFAULT_SIGNATURE_SCHEMES),
        ).toThrow(/no overlapping/);
        expect(() =>
          verifyCertificateVerify(
            der,
            random.pick(DEFAULT_SIGNATURE_SCHEMES),
            flipBit(signature),
            isServer,
            transcript,
          ),
        ).toThrow(/illegal_parameter/);

        // Act / Assert: ECDSA / RSA の鍵は mldsa44 で署名も検証もしない
        const { der: classicDer, keyPem: classicKey } = random.pick(classic);
        expect(() => selectSignatureScheme(classicKey, [mldsa44])).toThrow(
          /no overlapping/,
        );
        expect(() =>
          verifyCertificateVerify(
            classicDer,
            mldsa44,
            signature,
            isServer,
            transcript,
          ),
        ).toThrow(/illegal_parameter/);
      },
    );
  },
);
