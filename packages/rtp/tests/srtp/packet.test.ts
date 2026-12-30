import { RtpHeader } from "../../src/rtp/rtp";
import { SrtpAuthenticationError } from "../../src/srtp/error";
import {
  finalizeSrtpRtpHeader,
  parseSrtpRtpHeader,
} from "../../src/srtp/packet";

describe("SRTP RTP header padding validation", () => {
  test("pre-auth parse skips padding validation and post-auth finalize validates it", () => {
    // Arrange: P=1 の SRTP パケット。認証前は末尾が暗号文なので 0 でも読める
    const header = new RtpHeader({
      padding: true,
      payloadType: 96,
      sequenceNumber: 1,
      timestamp: 2,
      ssrc: 3,
    });
    const headerBytes = header.serialize(12);
    const cipher = Buffer.from([0xaa, 0xbb, 0xcc, 0x00]);
    const authTag = Buffer.alloc(10);
    const packet = Buffer.concat([headerBytes, cipher, authTag]);

    // Act: 認証前は validatePadding なしでヘッダーだけ読む
    const parsed = parseSrtpRtpHeader(packet, authTag.length);

    // Assert: 認証前は読めて paddingSize はリセットされ、通常の RTP 解析は拒否する
    expect(parsed.padding).toBe(true);
    expect(parsed.paddingSize).toBe(0);
    expect(() => RtpHeader.deSerialize(packet.subarray(0, 16))).toThrow(
      /invalid RTP padding size/,
    );

    // Act: 認証後は平文の末尾オクテットで padding を検証する
    const invalidPayload = cipher;
    const validPayload = Buffer.from([0xaa, 0xbb, 0xcc, 0x02]);

    // Assert: 0 と残量を超える値は拒否され、残量以内の 2 は paddingSize として読む
    expect(() => finalizeSrtpRtpHeader(parsed, invalidPayload)).toThrow(
      SrtpAuthenticationError,
    );
    expect(() =>
      finalizeSrtpRtpHeader(parsed, Buffer.from([0xaa, 0x03])),
    ).toThrow(SrtpAuthenticationError);
    finalizeSrtpRtpHeader(parsed, validPayload);
    expect(parsed.paddingSize).toBe(2);
  });
});
