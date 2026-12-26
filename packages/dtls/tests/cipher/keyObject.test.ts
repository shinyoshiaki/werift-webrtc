import { describe, expect, test } from "vitest";

import { CipherSuite } from "../../src/cipher/const";
import {
  type CipherHeader,
  SessionType,
} from "../../src/cipher/suites/abstract";
import type AEADCipher from "../../src/cipher/suites/aead";
import { ContentType } from "../../src/record/const";
import {
  createEpochProtection,
  decryptRecord,
  encryptRecord,
} from "../../src/record/v1_3/record";
import { initializedDtls12Cipher } from "../utils";

/**
 * The AEAD ciphers turn their Buffer keys into key objects once and reuse
 * them per record. A replaced key (a new `init()` on a DTLS 1.2 peer restart,
 * a direct assignment, a DTLS 1.3 KeyUpdate installing new traffic keys) must
 * take effect from the next record on: the key object of the old key is
 * never used again.
 */

const secrets = (fill: number) => ({
  masterSecret: Buffer.alloc(48, fill),
  serverRandom: Buffer.alloc(32, 0x22),
  clientRandom: Buffer.alloc(32, 0x33),
});

const header = (sequenceNumber: number): CipherHeader => ({
  type: ContentType.applicationData,
  version: 0xfefd,
  epoch: 1,
  sequenceNumber,
});

const opens = (cipher: AEADCipher, record: Buffer, seq: number) => {
  try {
    return cipher.decrypt(SessionType.SERVER, record, header(seq)).toString();
  } catch {
    return "fails";
  }
};

describe("DTLS 1.2 AEAD key objects", () => {
  test.each([
    ["AES-128-GCM", CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195],
    [
      "ChaCha20-Poly1305",
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    ],
  ])(
    "%s: init() で鍵を導出し直すと、次のレコードから新しい鍵で暗号化する",
    (_name, suite) => {
      // Arrange: 古い鍵で 1 レコード暗号化したクライアントと、新旧の鍵のサーバ
      const client = initializedDtls12Cipher(
        suite,
        secrets(0x11),
      ) as AEADCipher;
      const oldServer = initializedDtls12Cipher(
        suite,
        secrets(0x11),
      ) as AEADCipher;
      const newServer = initializedDtls12Cipher(
        suite,
        secrets(0x44),
      ) as AEADCipher;
      const before = client.encrypt(
        SessionType.CLIENT,
        Buffer.from("old"),
        header(1),
      );

      // Act: ピア再開のように鍵を導出し直して次のレコードを暗号化する
      const s = secrets(0x44);
      client.init(s.masterSecret, s.serverRandom, s.clientRandom);
      const after = client.encrypt(
        SessionType.CLIENT,
        Buffer.from("new"),
        header(2),
      );

      // Assert: 再開前のレコードは古い鍵、再開後は新しい鍵でだけ開ける
      expect(opens(oldServer, before, 1)).toBe("old");
      expect(opens(newServer, after, 2)).toBe("new");
      expect(opens(oldServer, after, 2)).toBe("fails");
    },
  );

  test("書き込み鍵を直接入れ替えても、古い鍵の key object を使い続けない", () => {
    // Arrange: 1 レコード暗号化して key object を作らせたクライアント
    const suite = CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195;
    const client = initializedDtls12Cipher(suite, secrets(0x11)) as AEADCipher;
    const reference = initializedDtls12Cipher(
      suite,
      secrets(0x55),
    ) as AEADCipher;
    client.encrypt(SessionType.CLIENT, Buffer.from("warm"), header(1));

    // Act: 書き込み鍵を別の鍵に置き換えて暗号化する
    client.clientWriteKey = reference.clientWriteKey;
    client.clientNonce = Buffer.from(reference.clientNonce!);
    const record = client.encrypt(
      SessionType.CLIENT,
      Buffer.from("swapped"),
      header(2),
    );

    // Assert: 置き換えた鍵のサーバが開ける
    expect(opens(reference, record, 2)).toBe("swapped");
  });
});

describe("DTLS 1.3 record key objects", () => {
  const keys = (fill: number) => ({
    key: Buffer.alloc(16, fill),
    iv: Buffer.alloc(12, fill + 1),
    snKey: Buffer.alloc(16, fill + 2),
  });

  test("KeyUpdate でトラフィック鍵が入れ替わると、次のレコードから新しい鍵（sn_key を含む）を使う", () => {
    // Arrange: 古い鍵で 1 レコード暗号化した送信側のエポック
    const writer = createEpochProtection(3);
    writer.writeKeys = keys(0x10);
    const before = encryptRecord(
      Buffer.from("old"),
      ContentType.applicationData,
      writer,
    );

    // Act: 新しいトラフィック鍵を入れて次のレコードを暗号化する
    writer.writeKeys = keys(0x40);
    const after = encryptRecord(
      Buffer.from("new"),
      ContentType.applicationData,
      writer,
    );

    // Assert: 受信側は、それぞれの鍵でだけ開ける
    const reader = (fill: number) => {
      const ep = createEpochProtection(3);
      ep.readKeys = keys(fill);
      return ep;
    };
    const open = (record: Buffer, fill: number) => {
      try {
        return decryptRecord(record, () => reader(fill))!.content.toString();
      } catch {
        return "fails";
      }
    };
    expect(open(before, 0x10)).toBe("old");
    expect(open(after, 0x40)).toBe("new");
    expect(open(after, 0x10)).toBe("fails");
  });
});
