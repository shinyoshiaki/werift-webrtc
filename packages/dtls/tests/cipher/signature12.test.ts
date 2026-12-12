import { constants, createSign, randomBytes, X509Certificate } from "crypto";
import { describe, expect, test } from "vitest";
import { CipherSuite, NamedCurveAlgorithm } from "../../src/cipher/const";
import {
  HandshakeVerificationError,
  serverEcdhParamsBytes,
  verifyCertificateVerify12,
  verifyFinished12,
  verifyServerKeyExchangeSignature,
} from "../../src/cipher/signature12";
import { SessionType } from "../../src/cipher/suites/abstract";
import { DtlsContext } from "../../src/context/dtls";
import { AlertDesc } from "../../src/record/const";
import { FragmentedHandshake } from "../../src/record/message/fragment";
import { certificateOptions, flipByte, mismatchedKeyPem } from "../utils";

/** Shared Arrange: certificate DER, a ServerKeyExchange body and its signed data. */
const arrangeServerKeyExchange = (
  type: "ec" | "rsa",
  { pss = false, signingKey }: { pss?: boolean; signingKey?: string } = {},
) => {
  const { cert, key } = certificateOptions(type);
  const certDer = new X509Certificate(cert).raw;
  const clientRandom = randomBytes(32);
  const serverRandom = randomBytes(32);
  const publicKey = randomBytes(65);
  const params = Buffer.concat([
    Buffer.from([3, 0, NamedCurveAlgorithm.secp256r1_23, publicKey.length]),
    publicKey,
  ]);
  const signed = Buffer.concat([clientRandom, serverRandom, params]);
  const signature = createSign("sha256")
    .update(signed)
    .sign(
      pss
        ? {
            key: signingKey ?? key,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          }
        : (signingKey ?? key),
    );
  const hashAlgorithm = pss ? 8 : 4;
  const signatureAlgorithm = pss ? 4 : type === "ec" ? 3 : 1;
  const sigHeader = Buffer.alloc(4);
  sigHeader.writeUInt8(hashAlgorithm, 0);
  sigHeader.writeUInt8(signatureAlgorithm, 1);
  sigHeader.writeUInt16BE(signature.length, 2);
  const body = Buffer.concat([params, sigHeader, signature]);
  return {
    certDer,
    clientRandom,
    serverRandom,
    serverKeyExchangeBody: body,
    hashAlgorithm,
    signatureAlgorithm,
    signature,
    cipherSuite:
      type === "ec"
        ? CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195
        : CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199,
    offered: [0x0401, 0x0403],
  };
};

/** Run `fn` and return the HandshakeVerificationError alert it throws. */
const alertOf = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof HandshakeVerificationError) return error.alert;
    throw error;
  }
  return undefined;
};

describe("signature12: verifyServerKeyExchangeSignature", () => {
  test.each(["ec", "rsa"] as const)(
    "accepts a %s signature made with the certificate key",
    (type) => {
      // Arrange: 正しい鍵で署名した SKE
      const args = arrangeServerKeyExchange(type);

      // Act: 検証する
      const alert = alertOf(() => verifyServerKeyExchangeSignature(args));

      // Assert: 例外なく通る
      expect(alert).toBeUndefined();
    },
  );

  test("accepts rsa_pss_rsae_sha256 when it was offered (dual-stack ClientHello)", () => {
    // Arrange: RSA-PSS で署名した SKE と、0x0804 を含む提示リスト
    const args = arrangeServerKeyExchange("rsa", { pss: true });

    // Act: 0x0804 を提示した場合と提示していない場合で検証する
    const offered = alertOf(() =>
      verifyServerKeyExchangeSignature({
        ...args,
        offered: [0x0403, 0x0804, 0x0401],
      }),
    );
    const notOffered = alertOf(() => verifyServerKeyExchangeSignature(args));

    // Assert: 提示時は通り、未提示なら illegal_parameter
    expect(offered).toBeUndefined();
    expect(notOffered).toBe(AlertDesc.IllegalParameter);
  });

  test.each(["ec", "rsa"] as const)(
    "rejects a %s signature made with another key (decrypt_error)",
    (type) => {
      // Arrange: 証明書と別の鍵で署名した SKE
      const args = arrangeServerKeyExchange(type, {
        signingKey: mismatchedKeyPem(type),
      });

      // Act: 検証する
      const alert = alertOf(() => verifyServerKeyExchangeSignature(args));

      // Assert: 証明書と別の鍵による署名は検証に失敗し、decrypt_error になる
      expect(alert).toBe(AlertDesc.DecryptError);
    },
  );

  test.each([
    ["ECDHE public key", 10],
    ["client random", -1],
  ] as const)("rejects a modified %s (decrypt_error)", (name, index) => {
    // Arrange: 署名対象の一部を 1 バイト変える
    const args = arrangeServerKeyExchange("ec");
    const tampered =
      name === "client random"
        ? { ...args, clientRandom: flipByte(args.clientRandom, index) }
        : {
            ...args,
            serverKeyExchangeBody: flipByte(args.serverKeyExchangeBody, index),
          };

    // Act: 検証する
    const alert = alertOf(() => verifyServerKeyExchangeSignature(tampered));

    // Assert: 署名対象（ECDHE 公開鍵・client random）が変わると検証に失敗し、decrypt_error になる
    expect(alert).toBe(AlertDesc.DecryptError);
  });

  test("rejects a certificate key that does not match the cipher suite (unsupported_certificate)", () => {
    // Arrange: RSA 証明書の SKE を ECDHE_ECDSA suite として検証する
    const args = arrangeServerKeyExchange("rsa");

    // Act: 検証する
    const alert = alertOf(() =>
      verifyServerKeyExchangeSignature({
        ...args,
        cipherSuite: CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195,
      }),
    );

    // Assert: 証明書の鍵種別（RSA）が suite（ECDHE_ECDSA）と合わないので unsupported_certificate になる
    expect(alert).toBe(AlertDesc.UnsupportedCertificate);
  });

  test.each([
    ["ec", CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393],
    ["rsa", CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392],
  ] as const)(
    "verifies a ServerKeyExchange signed for the ChaCha20-Poly1305 suite %s",
    (type, cipherSuite) => {
      // Arrange: 正しい鍵で署名した SKE と、鍵種別に合う ChaCha の suite
      const args = { ...arrangeServerKeyExchange(type), cipherSuite };
      const other = type === "ec" ? "rsa" : "ec";
      const mismatched = arrangeServerKeyExchange(other);

      // Act: 合う鍵種別と合わない鍵種別の証明書で検証する
      const matching = alertOf(() => verifyServerKeyExchangeSignature(args));
      const notMatching = alertOf(() =>
        verifyServerKeyExchangeSignature({ ...mismatched, cipherSuite }),
      );

      // Assert: 合う証明書は通り、合わない証明書は unsupported_certificate になる
      expect(matching).toBeUndefined();
      expect(notMatching).toBe(AlertDesc.UnsupportedCertificate);
    },
  );

  test("rejects a signature algorithm that does not match the key type (illegal_parameter)", () => {
    // Arrange: ECDSA 鍵の SKE を rsa(1) として検証する
    const args = arrangeServerKeyExchange("ec");

    // Act: 検証する
    const alert = alertOf(() =>
      verifyServerKeyExchangeSignature({ ...args, signatureAlgorithm: 1 }),
    );

    // Assert: 署名方式（rsa）が証明書の鍵種別（ECDSA）と合わないので illegal_parameter になる
    expect(alert).toBe(AlertDesc.IllegalParameter);
  });
});

describe("signature12: serverEcdhParamsBytes", () => {
  test("serverEcdhParamsBytes returns the received ServerECDHParams bytes and rejects a truncated or non-named-curve body", () => {
    // Arrange: 署名付きの SKE 本文と、その ServerECDHParams 部分（curve_type || named_curve || 長さ || 公開鍵）
    const { serverKeyExchangeBody } = arrangeServerKeyExchange("ec");
    const paramsLength = 4 + serverKeyExchangeBody[3];

    // Act: 正しい本文、公開鍵が途中で切れた本文、named_curve 以外の curve_type の本文を渡す
    const params = serverEcdhParamsBytes(serverKeyExchangeBody);
    const truncated = alertOf(() =>
      serverEcdhParamsBytes(
        serverKeyExchangeBody.subarray(0, paramsLength - 1),
      ),
    );
    const short = alertOf(() =>
      serverEcdhParamsBytes(serverKeyExchangeBody.subarray(0, 3)),
    );
    const explicitCurve = Buffer.from(serverKeyExchangeBody);
    explicitCurve[0] = 1;
    const notNamed = alertOf(() => serverEcdhParamsBytes(explicitCurve));

    // Assert: 受信したバイト列そのもの（再エンコードしない）を返し、途中で切れた本文は decode_error、
    // named_curve 以外は illegal_parameter になる
    expect(params.equals(serverKeyExchangeBody.subarray(0, paramsLength))).toBe(
      true,
    );
    expect(params.buffer).toBe(serverKeyExchangeBody.buffer);
    expect(truncated).toBe(AlertDesc.DecodeError);
    expect(short).toBe(AlertDesc.DecodeError);
    expect(notNamed).toBe(AlertDesc.IllegalParameter);
  });
});

describe("signature12: verifyCertificateVerify12", () => {
  test.each([
    ["ec", 0x0403],
    ["rsa", 0x0401],
  ] as const)(
    "accepts a %s CertificateVerify and rejects a modified transcript",
    (type, algorithm) => {
      // Arrange: transcript に証明書の鍵で署名する
      const { cert, key } = certificateOptions(type);
      const certDer = new X509Certificate(cert).raw;
      const transcript = randomBytes(300);
      const signature = createSign("sha256").update(transcript).sign(key);
      const args = {
        certDer,
        transcript,
        algorithm,
        signature,
        allowed: [0x0401, 0x0403],
      };

      // Act: 正しい transcript と 1 バイト変えた transcript で検証する
      const ok = alertOf(() => verifyCertificateVerify12(args));
      const bad = alertOf(() =>
        verifyCertificateVerify12({
          ...args,
          transcript: flipByte(transcript, 0),
        }),
      );

      // Assert: 正しい方は通り、改ざんは decrypt_error
      expect(ok).toBeUndefined();
      expect(bad).toBe(AlertDesc.DecryptError);
    },
  );

  test("rejects an algorithm outside the CertificateRequest list (illegal_parameter)", () => {
    // Arrange: CR に含まれない sha384 で署名した CV
    const { cert, key } = certificateOptions("rsa");
    const transcript = randomBytes(64);
    const signature = createSign("sha384").update(transcript).sign(key);

    // Act: 検証する
    const alert = alertOf(() =>
      verifyCertificateVerify12({
        certDer: new X509Certificate(cert).raw,
        transcript,
        algorithm: 0x0501,
        signature,
        allowed: [0x0401, 0x0403],
      }),
    );

    // Assert: CertificateRequest で許していない方式（sha384 / rsa）なので illegal_parameter になる
    expect(alert).toBe(AlertDesc.IllegalParameter);
  });
});

describe("signature12: verifyFinished12", () => {
  test("accepts the expected verify_data and rejects a mismatch or wrong length", () => {
    // Arrange: 期待値と、1 バイト違い・長さ違いの verify_data
    const expected = randomBytes(12);

    // Act: それぞれ比較する
    const ok = alertOf(() => verifyFinished12(expected, Buffer.from(expected)));
    const flipped = alertOf(() =>
      verifyFinished12(expected, flipByte(expected, 11)),
    );
    const short = alertOf(() =>
      verifyFinished12(expected, expected.subarray(0, 11)),
    );

    // Assert: 一致のみ通り、他は decrypt_error
    expect(ok).toBeUndefined();
    expect(flipped).toBe(AlertDesc.DecryptError);
    expect(short).toBe(AlertDesc.DecryptError);
  });
});

describe("DtlsContext transcript by message_seq", () => {
  test("cuts the transcript by message_seq whatever order the messages were cached in", () => {
    // Arrange: flight 4 と、逆順に受信した flight 5（Finished, CV, CKE, Certificate）
    const dtls = new DtlsContext({} as any, SessionType.SERVER);
    const msg = (type: number, seq: number) =>
      new FragmentedHandshake(type, 1, seq, 0, 1, Buffer.from([seq]));
    dtls.bufferHandshakeCache([msg(1, 1), msg(2, 1)], false, 4);
    for (const [type, seq] of [
      [20, 5],
      [15, 4],
      [16, 3],
      [11, 2],
    ]) {
      dtls.bufferHandshakeCache([msg(type, seq)], false, 5);
    }

    // Act: CKE まで（EMS）、CV より前、Finished より前を切り出す
    const ems = dtls.handshakesBefore(5, 3, true).map((h) => h.msg_type);
    const cv = dtls.handshakesBefore(5, 4).map((h) => h.msg_type);
    const finished = dtls.handshakesBefore(5, 5).map((h) => h.msg_type);
    const range = dtls.receivedRange(5, 2, 5);
    const gap = dtls.receivedRange(5, 2, 6);

    // Assert: CV は EMS に混ざらず、各範囲は送信順になる
    expect(ems).toEqual([1, 2, 11, 16]);
    expect(cv).toEqual([1, 2, 11, 16]);
    expect(finished).toEqual([1, 2, 11, 16, 15]);
    expect(range.complete).toBe(true);
    expect(gap.complete).toBe(false);
  });
});
