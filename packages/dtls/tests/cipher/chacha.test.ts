import { createCipheriv } from "crypto";
import { describe, expect, test } from "vitest";
import { CipherSuite } from "../../src/cipher/const";
import { createCipher } from "../../src/cipher/create";
import { prfEncryptionKeys } from "../../src/cipher/prf";
import {
  type CipherHeader,
  SessionType,
} from "../../src/cipher/suites/abstract";
import { AeadNonceScheme } from "../../src/cipher/suites/aead";
import { DTLS12_RECORD_EXPANSION } from "../../src/record/builder";
import { ContentType } from "../../src/record/const";
import { initializedDtls12Cipher } from "../utils";

const RSA_CHACHA =
  CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392;
const ECDSA_CHACHA =
  CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393;

const masterSecret = Buffer.alloc(48, 0x11);
const serverRandom = Buffer.alloc(32, 0x22);
const clientRandom = Buffer.alloc(32, 0x33);

/** 共通の Arrange: 固定の master secret / random で鍵を導出した ChaCha の cipher */
const initializedChaCha = (suite: number = RSA_CHACHA) =>
  initializedDtls12Cipher(suite, { masterSecret, serverRandom, clientRandom });

/** DTLS 1.2 の application_data の record header（version は DTLS 1.2 = 0xfefd） */
const header = (epoch: number, sequenceNumber: number): CipherHeader => ({
  type: ContentType.applicationData,
  version: 0xfefd,
  epoch,
  sequenceNumber,
});

const plaintext = Buffer.from("werift chacha20-poly1305 record");

describe("DTLS 1.2 AEAD_CHACHA20_POLY1305 (RFC 7905)", () => {
  test("node:crypto chacha20-poly1305 matches the RFC 8439 §2.8.2 AEAD test vector", () => {
    // Arrange: RFC 8439 §2.8.2 の key / nonce / AAD / 平文
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i));
    const nonce = Buffer.from("070000004041424344454647", "hex");
    const aad = Buffer.from("50515253c0c1c2c3c4c5c6c7", "hex");
    const pt = Buffer.from(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );

    // Act: primitive で暗号化する
    const c = createCipheriv("chacha20-poly1305", key, nonce, {
      authTagLength: 16,
    });
    c.setAAD(aad, { plaintextLength: pt.length });
    const ct = Buffer.concat([c.update(pt), c.final()]);

    // Assert: RFC の暗号文と tag に一致する
    expect(ct.toString("hex")).toBe(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d63dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b3692ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc3ff4def08e4b7a9de576d26586cec64b6116",
    );
    expect(c.getAuthTag().toString("hex")).toBe(
      "1ae10b594f09e26a7e902ecbd0600691",
    );
  });

  test.each([
    [RSA_CHACHA, "TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256", 2],
    [ECDSA_CHACHA, "TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256", 3],
  ] as const)(
    "createCipher(%s) builds an RFC 7905 ChaCha20-Poly1305 cipher",
    (suite, name, kxId) => {
      // Act: suite から cipher を作る
      const cipher = createCipher(suite);

      // Assert: RFC 7905 §2 のパラメータ（key 32 / fixed IV 12 / 明示 nonce 0 / tag 16 / SHA-256）
      expect(cipher.id).toBe(suite);
      expect(cipher.name).toBe(name);
      expect(cipher.blockAlgorithm).toBe("chacha20-poly1305");
      expect(cipher.nonceScheme).toBe(AeadNonceScheme.xor);
      expect(cipher.keyLength).toBe(32);
      expect(cipher.ivLength).toBe(12);
      expect(cipher.nonceLength).toBe(12);
      expect(cipher.nonceExplicitLength).toBe(0);
      expect(cipher.authTagLength).toBe(16);
      expect(cipher.hashAlgorithm).toBe("sha256");
      expect(cipher.kx?.id).toBe(kxId);
      // Assert: レコードの増分の表と一致する
      expect(DTLS12_RECORD_EXPANSION[suite]).toBe(16);
    },
  );

  test.each([
    ["epoch 1 / seq 0", 1, 0],
    ["epoch 1 / seq 1", 1, 1],
    ["epoch 0xabcd / seq 2^48 - 1", 0xabcd, 2 ** 48 - 1],
  ] as const)(
    "the nonce is write_IV XOR (epoch ‖ sequence_number) as in RFC 7905 (%s)",
    (_, epoch, seq) => {
      // Arrange: 同じ鍵導出で client の write key / write_IV を求める
      const cipher = initializedChaCha();
      const keys = prfEncryptionKeys(
        masterSecret,
        clientRandom,
        serverRandom,
        32,
        12,
        12,
      );
      const padded = Buffer.alloc(12);
      padded.writeUInt16BE(epoch, 4);
      padded.writeUIntBE(seq, 6, 6);
      const nonce = Buffer.from(keys.clientNonce.map((b, i) => b ^ padded[i]));
      const aad = cipher.encodeAdditionalBuffer(
        header(epoch, seq),
        plaintext.length,
      );
      const direct = createCipheriv(
        "chacha20-poly1305",
        keys.clientWriteKey,
        nonce,
        { authTagLength: 16 },
      );
      direct.setAAD(aad, { plaintextLength: plaintext.length });
      const expected = Buffer.concat([
        direct.update(plaintext),
        direct.final(),
        direct.getAuthTag(),
      ]);

      // Act: client として record を暗号化する
      const record = cipher.encrypt(
        SessionType.CLIENT,
        plaintext,
        header(epoch, seq),
      );

      // Assert: 式どおりの nonce で node:crypto を直接呼んだ結果と一致し、明示 nonce を載せない
      expect(record.equals(expected)).toBe(true);
      expect(record.length).toBe(plaintext.length + 16);
    },
  );

  test.each([
    ["client → server", SessionType.CLIENT, SessionType.SERVER],
    ["server → client", SessionType.SERVER, SessionType.CLIENT],
  ] as const)("a record round-trips %s", (_, sender, receiver) => {
    // Arrange: 両端で同じ鍵を導出する
    const a = initializedChaCha(ECDSA_CHACHA);
    const b = initializedChaCha(ECDSA_CHACHA);

    // Act: 送信側で暗号化し、受信側で復号する
    const record = a.encrypt(sender, plaintext, header(1, 5));
    const decrypted = b.decrypt(receiver, record, header(1, 5));

    // Assert: 平文に戻り、暗号文は平文 + tag 16 bytes
    expect(decrypted.equals(plaintext)).toBe(true);
    expect(record.length).toBe(plaintext.length + 16);
  });

  test("the same plaintext under a different epoch or sequence number gives a different record", () => {
    // Arrange
    const cipher = initializedChaCha();

    // Act: epoch / seq だけを変えて暗号化する
    const base = cipher.encrypt(SessionType.CLIENT, plaintext, header(1, 7));
    const otherSeq = cipher.encrypt(
      SessionType.CLIENT,
      plaintext,
      header(1, 8),
    );
    const otherEpoch = cipher.encrypt(
      SessionType.CLIENT,
      plaintext,
      header(2, 7),
    );

    // Assert: nonce が変わるので暗号文が異なる
    expect(base.equals(otherSeq)).toBe(false);
    expect(base.equals(otherEpoch)).toBe(false);
  });

  test.each([
    ["tag", (r: Buffer) => (r[r.length - 1] ^= 1), header(1, 3)],
    ["ciphertext", (r: Buffer) => (r[0] ^= 1), header(1, 3)],
    [
      "AAD content type",
      () => {},
      { ...header(1, 3), type: ContentType.handshake },
    ],
    ["AAD version", () => {}, { ...header(1, 3), version: 0xfeff }],
    ["AAD epoch", () => {}, header(2, 3)],
    ["AAD sequence number", () => {}, header(1, 4)],
  ] as const)("a modified %s fails to decrypt", (_, modify, receivedHeader) => {
    // Arrange: client が epoch 1 / seq 3 で暗号化した record
    const sender = initializedChaCha();
    const receiver = initializedChaCha();
    const record = Buffer.from(
      sender.encrypt(SessionType.CLIENT, plaintext, header(1, 3)),
    );

    // Act: record または header を改ざんする
    modify(record);

    // Assert: 認証に失敗して例外になる
    expect(() =>
      receiver.decrypt(SessionType.SERVER, record, receivedHeader),
    ).toThrow();
  });

  test.each([0, 1, 15])(
    "a record shorter than the tag is rejected before decryption (%i bytes)",
    (length) => {
      // Arrange
      const cipher = initializedChaCha();

      // Act / Assert: tag 16 bytes に満たない record は復号前に例外になる
      expect(() =>
        cipher.decrypt(SessionType.SERVER, Buffer.alloc(length), header(1, 0)),
      ).toThrow(/AEAD record too short/);
    },
  );

  test("an empty plaintext gives a tag-only record that decrypts", () => {
    // Arrange
    const sender = initializedChaCha();
    const receiver = initializedChaCha();

    // Act
    const record = sender.encrypt(
      SessionType.CLIENT,
      Buffer.alloc(0),
      header(1, 0),
    );

    // Assert: tag だけの 16 bytes で、空の平文に戻る
    expect(record.length).toBe(16);
    expect(receiver.decrypt(SessionType.SERVER, record, header(1, 0))).toEqual(
      Buffer.alloc(0),
    );
  });

  test("interleaved encrypt / decrypt does not modify the write_IV", () => {
    // Arrange: 同じ cipher で送受信を交互に行う（server 側）
    const server = initializedChaCha();
    const client = initializedChaCha();
    const clientIv = Buffer.from(server.clientNonce!);
    const serverIv = Buffer.from(server.serverNonce!);

    // Act: 交互に暗号化・復号する
    for (let seq = 0; seq < 4; seq++) {
      const fromClient = client.encrypt(
        SessionType.CLIENT,
        plaintext,
        header(1, seq),
      );
      expect(
        server.decrypt(SessionType.SERVER, fromClient, header(1, seq)),
      ).toEqual(plaintext);
      const fromServer = server.encrypt(
        SessionType.SERVER,
        plaintext,
        header(1, seq + 100),
      );
      expect(
        client.decrypt(SessionType.CLIENT, fromServer, header(1, seq + 100)),
      ).toEqual(plaintext);
    }

    // Assert: write_IV は変わらない
    expect(server.clientNonce).toEqual(clientIv);
    expect(server.serverNonce).toEqual(serverIv);
  });
});
