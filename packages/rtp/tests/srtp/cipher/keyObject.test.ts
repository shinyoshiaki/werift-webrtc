import { describe, expect, test } from "vitest";

import { RtpHeader } from "../../../src/rtp/rtp";
import { CipherAesCtr } from "../../../src/srtp/cipher/ctr";
import { CipherAesGcm } from "../../../src/srtp/cipher/gcm";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";
import type {
  SrtpAesProvider,
  SrtpKeyHandle,
} from "../../../src/srtp/cipher/provider";

/**
 * The SRTP ciphers import each session key once per key generation and reuse
 * the provider handle per packet. A replaced key (re-key) takes effect from
 * the next packet on, and no additional key import happens for later packets.
 */

const key = (fill: number) => Buffer.alloc(16, fill);
const salt = (fill: number) => Buffer.alloc(14, fill);
const authKey = (fill: number) => Buffer.alloc(20, fill);

/**
 * Provider wrapper counting `importKey` calls (one per key generation). The
 * packet operations accept only a key it imported: `nodeSrtpAes` also works
 * with a raw Buffer key, but converts it on every packet.
 */
function countingProvider() {
  let imports = 0;
  let failNext = false;
  const handles = new Set<SrtpKeyHandle>();
  const imported = (handle: SrtpKeyHandle) => {
    if (!handles.has(handle)) throw new Error("the key was not imported");
    return handle;
  };
  const provider: SrtpAesProvider = {
    importKey(value) {
      if (failNext) {
        failNext = false;
        throw new Error("importKey failed");
      }
      imports++;
      const handle = nodeSrtpAes.importKey(value);
      handles.add(handle);
      return handle;
    },
    ecbEncryptBlock: (value, block) =>
      nodeSrtpAes.ecbEncryptBlock(value, block),
    ctr: (handle, counter, data) =>
      nodeSrtpAes.ctr(imported(handle), counter, data),
    gcmSeal: (handle, iv, aad, plaintext) =>
      nodeSrtpAes.gcmSeal(imported(handle), iv, aad, plaintext),
    gcmOpen: (handle, iv, aad, ciphertext, tag) =>
      nodeSrtpAes.gcmOpen(imported(handle), iv, aad, ciphertext, tag),
    hmacSha1: (handle, ...parts) =>
      nodeSrtpAes.hmacSha1(imported(handle), ...parts),
  };
  return {
    provider,
    get imports() {
      return imports;
    },
    /** Make the next importKey call throw. */
    failNextImport() {
      failNext = true;
    },
  };
}

type MakeCipher = (
  aes: SrtpAesProvider,
  srtpFill: number,
  srtcpFill: number,
) => CipherAesGcm | CipherAesCtr;

const ciphers: Record<string, { make: MakeCipher; keySlots: number }> = {
  "AES-GCM": {
    keySlots: 2,
    make: (aes, srtpFill, srtcpFill) =>
      new CipherAesGcm(key(srtpFill), salt(1), key(srtcpFill), salt(2), aes),
  },
  "AES-CTR + HMAC-SHA1": {
    keySlots: 4,
    make: (aes, srtpFill, srtcpFill) =>
      new CipherAesCtr(
        key(srtpFill),
        salt(1),
        key(srtcpFill),
        salt(2),
        authKey(3),
        authKey(4),
        aes,
      ),
  },
};

const header = new RtpHeader({
  sequenceNumber: 1,
  ssrc: 5,
  payloadType: 96,
});
const payload = Buffer.from("media payload");
const rtcp = Buffer.from("80c80006000000050000000000000000", "hex");

describe("SRTP cipher key objects", () => {
  test.each(Object.entries(ciphers))(
    "%s: 鍵の世代ごとに 1 回だけ importKey し、複数パケットで再利用する",
    (_name, { make, keySlots }) => {
      // Arrange: importKey を数える provider と暗号器
      const counted = countingProvider();
      const cipher = make(counted.provider, 0x10, 0x11);

      // Act: 同じ鍵で RTP / RTCP を複数回暗号化・復号する
      const first = cipher.encryptRtp(header, payload, 0);
      const second = cipher.encryptRtp(header, payload, 0);
      const firstRtcp = cipher.encryptRTCP(rtcp, 1);
      cipher.decryptRtp(first, 0);
      cipher.decryptRTCP(firstRtcp);

      // Assert: パケット数に関係なく、使った鍵スロット分だけ変換する
      expect(second).toEqual(first);
      expect(counted.imports).toBe(keySlots);
    },
  );

  test.each(Object.entries(ciphers))(
    "%s: セッション鍵を入れ替えると次のパケットから新しい鍵で暗号化し、その世代を 1 回だけ変換する",
    (_name, { make, keySlots }) => {
      // Arrange: 古い鍵で 1 パケット暗号化した cipher と、新しい鍵の cipher
      const counted = countingProvider();
      const cipher = make(counted.provider, 0x10, 0x11);
      const fresh = make(nodeSrtpAes, 0x40, 0x41);
      const before = cipher.encryptRtp(header, payload, 0);
      const beforeRtcp = cipher.encryptRTCP(rtcp, 1);
      expect(counted.imports).toBe(keySlots);

      // Act: re-key のように SRTP / SRTCP のセッション鍵を入れ替える
      cipher.srtpSessionKey = fresh.srtpSessionKey;
      cipher.srtcpSessionKey = fresh.srtcpSessionKey;
      const after = cipher.encryptRtp(header, payload, 0);
      const afterRtcp = cipher.encryptRTCP(rtcp, 1);
      const again = cipher.encryptRtp(header, payload, 0);

      // Assert: 入れ替え後の出力は新しい鍵の cipher と同じで、入れ替え前とは違う
      expect(after).toEqual(fresh.encryptRtp(header, payload, 0));
      expect(afterRtcp).toEqual(fresh.encryptRTCP(rtcp, 1));
      expect(again).toEqual(after);
      expect(after).not.toEqual(before);
      expect(afterRtcp).not.toEqual(beforeRtcp);
      // Assert: 入れ替えたセッション鍵 2 つだけが新しい世代として変換され、2 回目以降は増えない
      expect(counted.imports).toBe(keySlots + 2);
      // Assert: 新しい鍵の cipher で復号できる
      expect(fresh.decryptRtp(after, 0)[0].subarray(12)).toEqual(payload);
    },
  );

  test.each(Object.entries(ciphers))(
    "%s: 新しい鍵の importKey が失敗しても、同じ新しい鍵で再試行すると旧鍵のハンドルを使わない",
    (_name, { make }) => {
      // Arrange: 初回の鍵で 1 パケット暗号化した cipher と、新しい鍵の cipher
      const counted = countingProvider();
      const cipher = make(counted.provider, 0x10, 0x11);
      const fresh = make(nodeSrtpAes, 0x40, 0x41);
      const before = cipher.encryptRtp(header, payload, 0);
      const initialImports = counted.imports;

      // Act: SRTP の鍵 Buffer を入れ替え、その変換だけを失敗させる
      cipher.srtpSessionKey = fresh.srtpSessionKey;
      counted.failNextImport();
      // Assert: 失敗したパケットは例外になる
      expect(() => cipher.encryptRtp(header, payload, 0)).toThrow(
        "importKey failed",
      );
      // Act: 同じ新しい鍵のまま再試行する
      const retried = cipher.encryptRtp(header, payload, 0);

      // Assert: 再試行は新しい鍵で変換し直し、新しい鍵の cipher と同じ出力になる
      expect(retried).toEqual(fresh.encryptRtp(header, payload, 0));
      expect(retried).not.toEqual(before);
      // Assert: 成功した変換は、入れ替えた鍵の 1 回だけ増える
      expect(counted.imports).toBe(initialImports + 1);
    },
  );

  test("AES-CTR + HMAC-SHA1: HMAC-SHA1 鍵を入れ替えると次のパケットから新しいタグになり、その世代を 1 回だけ変換する", () => {
    // Arrange: 古い HMAC 鍵で 1 パケット暗号化した cipher
    const counted = countingProvider();
    const cipher = new CipherAesCtr(
      key(0x10),
      salt(1),
      key(0x11),
      salt(2),
      authKey(3),
      authKey(4),
      counted.provider,
    );
    const before = cipher.encryptRtp(header, payload, 0);
    expect(counted.imports).toBe(2);

    // Act: re-key のように HMAC-SHA1 鍵だけを入れ替える
    (cipher as any).srtpSessionAuthTag = authKey(0x33);
    const after = cipher.encryptRtp(header, payload, 0);
    const again = cipher.encryptRtp(header, payload, 0);

    // Assert: タグが変わり、新しい鍵の cipher と一致し、変換は 1 回だけ増える
    expect(after).not.toEqual(before);
    expect(again).toEqual(after);
    expect(counted.imports).toBe(3);
    const reference = new CipherAesCtr(
      key(0x10),
      salt(1),
      key(0x11),
      salt(2),
      authKey(0x33),
      authKey(4),
      nodeSrtpAes,
    );
    expect(after).toEqual(reference.encryptRtp(header, payload, 0));
    expect(reference.decryptRtp(after, 0)[0].subarray(12)).toEqual(payload);
  });
});
