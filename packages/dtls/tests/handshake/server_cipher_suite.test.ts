import { describe, expect, test } from "vitest";
import { DtlsClient } from "../../src";
import { CipherSuite } from "../../src/cipher/const";
import { validateAndNegotiateClientHello } from "../../src/flight/server/commitClientHello";
import {
  createDtls12ClientHello,
  createDtls12ServerWithKey,
  RecordingTransport,
} from "../utils";

const {
  TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195: ECDSA_AES,
  TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199: RSA_AES,
  TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393: ECDSA_CHACHA,
  TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392: RSA_CHACHA,
} = CipherSuite;
const UNKNOWN = 0x009c; // TLS_RSA_WITH_AES_128_GCM_SHA256 (werift は交渉しない)

/**
 * DTLS 1.2 server の cipher suite 選択: 証明書の鍵種別ごとに AES-128-GCM →
 * ChaCha20-Poly1305 の順（server の優先順位）で、client が提示した最初の
 * suite を選ぶ。client の提示順は見ない。
 */
describe("DTLS 1.2 server cipher suite selection", () => {
  test.each([
    // werift の既定の提示リスト
    ["ec", [ECDSA_AES, RSA_AES, ECDSA_CHACHA, RSA_CHACHA], ECDSA_AES],
    ["rsa", [ECDSA_AES, RSA_AES, ECDSA_CHACHA, RSA_CHACHA], RSA_AES],
    // ChaCha を先に並べても server の優先順位（AES-GCM）で選ぶ
    ["ec", [ECDSA_CHACHA, RSA_CHACHA, ECDSA_AES, RSA_AES], ECDSA_AES],
    ["rsa", [ECDSA_CHACHA, RSA_CHACHA, ECDSA_AES, RSA_AES], RSA_AES],
    // ChaCha だけを提示する client（変更前は negotiation failed）
    ["ec", [ECDSA_CHACHA, RSA_CHACHA], ECDSA_CHACHA],
    ["rsa", [ECDSA_CHACHA, RSA_CHACHA], RSA_CHACHA],
    // 鍵種別の合わない AES-GCM と合う ChaCha
    ["ec", [RSA_AES, ECDSA_CHACHA], ECDSA_CHACHA],
    ["rsa", [ECDSA_AES, RSA_CHACHA], RSA_CHACHA],
  ] as const)(
    "a %s certificate offered %s selects %s",
    (key, offered, expected) => {
      // Arrange: 鍵種別ごとの server と、提示リストを持つ ClientHello
      const server = createDtls12ServerWithKey(key);
      const hello = createDtls12ClientHello([], [...offered]);
      try {
        // Act: ClientHello を交渉する
        const negotiated = validateAndNegotiateClientHello(
          hello,
          server.dtls,
          server.cipher,
        );

        // Assert: server の優先順位で鍵種別に合う最初の suite を選ぶ
        expect(negotiated.cipherSuite).toBe(expected);
      } finally {
        server.close();
      }
    },
  );

  test.each([
    // 鍵種別の合わない ChaCha だけ
    ["ec", [RSA_CHACHA]],
    ["rsa", [ECDSA_CHACHA]],
    // 鍵種別の合わない suite だけ
    ["ec", [RSA_AES, RSA_CHACHA]],
    ["rsa", [ECDSA_AES, ECDSA_CHACHA]],
    // 未知の suite だけ
    ["ec", [UNKNOWN]],
    ["rsa", [UNKNOWN]],
  ] as const)("a %s certificate fails negotiation for %j", (key, offered) => {
    // Arrange: 鍵種別に合う suite を含まない ClientHello
    const server = createDtls12ServerWithKey(key);
    const hello = createDtls12ClientHello([], [...offered]);
    try {
      // Act / Assert: 共通の suite がなく交渉に失敗する
      expect(() =>
        validateAndNegotiateClientHello(hello, server.dtls, server.cipher),
      ).toThrow("dtls cipher suite negotiation failed");
    } finally {
      server.close();
    }
  });

  test.each([
    // ChaCha を先に置くと、AES-GCM も提示する client に ChaCha を選ぶ
    ["ec", [ECDSA_CHACHA, ECDSA_AES], [ECDSA_AES, ECDSA_CHACHA], ECDSA_CHACHA],
    ["rsa", [RSA_CHACHA, RSA_AES], [RSA_AES, RSA_CHACHA], RSA_CHACHA],
    // ChaCha だけに絞る
    [
      "ec",
      [ECDSA_CHACHA, RSA_CHACHA],
      [ECDSA_AES, RSA_AES, ECDSA_CHACHA],
      ECDSA_CHACHA,
    ],
    // 絞ったリストの中で client が提示するもの
    ["rsa", [RSA_CHACHA, RSA_AES], [RSA_AES], RSA_AES],
  ] as const)(
    "a %s certificate with cipherSuites %s offered %s selects %s",
    (key, configured, offered, expected) => {
      // Arrange: cipherSuites を設定した server と、提示リストを持つ ClientHello
      const server = createDtls12ServerWithKey(key, {
        cipherSuites: [...configured],
      });
      const hello = createDtls12ClientHello([], [...offered]);
      try {
        // Act: ClientHello を交渉する
        const negotiated = validateAndNegotiateClientHello(
          hello,
          server.dtls,
          server.cipher,
        );

        // Assert: cipherSuites の順で鍵種別に合う最初の suite を選ぶ
        expect(negotiated.cipherSuite).toBe(expected);
      } finally {
        server.close();
      }
    },
  );

  test("a server with cipherSuites fails negotiation for a client that offers none of them", () => {
    // Arrange: ChaCha だけの server と、AES-GCM だけを提示する ClientHello
    const server = createDtls12ServerWithKey("ec", {
      cipherSuites: [ECDSA_CHACHA],
    });
    const hello = createDtls12ClientHello([], [ECDSA_AES, RSA_AES]);
    try {
      // Act / Assert: 共通の suite がなく交渉に失敗する
      expect(() =>
        validateAndNegotiateClientHello(hello, server.dtls, server.cipher),
      ).toThrow("dtls cipher suite negotiation failed");
    } finally {
      server.close();
    }
  });

  test.each([
    [[]],
    [[UNKNOWN]],
    [[ECDSA_CHACHA, ECDSA_CHACHA]],
    [[CipherSuite.TLS_AES_128_GCM_SHA256_0x1301]],
  ] as const)(
    "cipherSuites %j is rejected in the constructor",
    (configured) => {
      // Act / Assert: client も server も constructor で TypeError を投げる
      expect(
        () =>
          new DtlsClient({
            transport: new RecordingTransport(),
            cipherSuites: [...configured] as never,
          }),
      ).toThrow(TypeError);
      expect(() =>
        createDtls12ServerWithKey("ec", {
          cipherSuites: [...configured] as never,
        }),
      ).toThrow(TypeError);
    },
  );
});
