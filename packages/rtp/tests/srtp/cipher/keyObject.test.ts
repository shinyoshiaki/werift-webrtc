import { describe, expect, test } from "vitest";

import { RtpHeader } from "../../../src/rtp/rtp";
import { CipherAesCtr } from "../../../src/srtp/cipher/ctr";
import { CipherAesGcm } from "../../../src/srtp/cipher/gcm";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";

/**
 * The SRTP ciphers turn their session keys into key objects once and reuse
 * them per packet. A replaced session key takes effect from the next packet
 * on, so a re-keyed cipher never encrypts with the old key.
 */

const key = (fill: number) => Buffer.alloc(16, fill);
const salt = (fill: number) => Buffer.alloc(14, fill);
const authKey = (fill: number) => Buffer.alloc(20, fill);

const ciphers = {
  "AES-GCM": (fill: number) =>
    new CipherAesGcm(key(fill), salt(1), key(fill + 1), salt(2), nodeSrtpAes),
  "AES-CTR + HMAC-SHA1": (fill: number) =>
    new CipherAesCtr(
      key(fill),
      salt(1),
      key(fill + 1),
      salt(2),
      authKey(3),
      authKey(4),
      nodeSrtpAes,
    ),
};

describe("SRTP cipher key objects", () => {
  test.each(Object.entries(ciphers))(
    "%s: セッション鍵を入れ替えると、次のパケットから新しい鍵で暗号化する",
    (_name, create) => {
      // Arrange: 古い鍵で 1 パケット暗号化した cipher と、新しい鍵の cipher
      const header = new RtpHeader({
        sequenceNumber: 1,
        ssrc: 5,
        payloadType: 96,
      });
      const payload = Buffer.from("media payload");
      const rtcp = Buffer.from("80c80006000000050000000000000000", "hex");
      const cipher = create(0x10);
      const fresh = create(0x40);
      const before = cipher.encryptRtp(header, payload, 0);
      const beforeRtcp = cipher.encryptRTCP(rtcp, 1);

      // Act: re-key のように SRTP / SRTCP のセッション鍵を入れ替える
      cipher.srtpSessionKey = fresh.srtpSessionKey;
      cipher.srtcpSessionKey = fresh.srtcpSessionKey;
      const after = cipher.encryptRtp(header, payload, 0);
      const afterRtcp = cipher.encryptRTCP(rtcp, 1);

      // Assert: 入れ替え後の出力は新しい鍵の cipher と同じで、入れ替え前とは違う
      expect(after).toEqual(fresh.encryptRtp(header, payload, 0));
      expect(afterRtcp).toEqual(fresh.encryptRTCP(rtcp, 1));
      expect(after).not.toEqual(before);
      expect(afterRtcp).not.toEqual(beforeRtcp);
      // Assert: 新しい鍵の cipher で復号できる
      expect(fresh.decryptRtp(after, 0)[0].subarray(12)).toEqual(payload);
    },
  );
});
