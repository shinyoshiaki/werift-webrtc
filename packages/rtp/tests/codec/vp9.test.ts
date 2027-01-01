import { existsSync, readFileSync } from "fs";
import { join } from "path";

import {
  dePacketizeRtpPackets,
  parseVp9FrameHeader,
  type Vp9PacketizeOptions,
  Vp9Packetizer,
  type Vp9PacketizerOptions,
  Vp9RtpPayload,
} from "../../src";
import { loadPayloadVector } from "../utils";

const kMaxOneBytePictureId = 0x7f; // 7 bits
const kMaxTwoBytePictureId = 0x7fff; // 15 bits

// RFC 9628 — VP9 RTP payload descriptor I|P|L|F|B|E|V|Z

describe("packages/rtp/tests/codec/vp9.test.ts", () => {
  test("ParseBasicHeader", () => {
    const b = Buffer.alloc(4);
    b[0] = 0x0c; // I:0 P:0 L:0 F:0 B:1 E:1 V:0 Z:0

    const { offset } = Vp9RtpPayload.parseRtpPayload(b);
    expect(offset).toBe(1);
  });

  test("ParseOneBytePictureId", () => {
    const b = Buffer.alloc(10);
    b[0] = 0x80; // I:1 P:0 L:0 F:0 B:0 E:0 V:0 Z:0
    b[1] = kMaxOneBytePictureId;

    const { offset } = Vp9RtpPayload.parseRtpPayload(b);
    expect(offset).toBe(2);
  });

  test("ParseTwoBytePictureId", () => {
    const packet = Buffer.alloc(10);
    packet[0] = 0x80; // I:1 P:0 L:0 F:0 B:0 E:0 V:0 Z:0
    packet[1] = 0x80 | ((kMaxTwoBytePictureId >> 8) & 0x7f);
    packet[2] = kMaxTwoBytePictureId & 0xff;

    const { offset } = Vp9RtpPayload.parseRtpPayload(packet);
    expect(offset).toBe(3);
  });

  test("ParseLayerInfoWithNonFlexibleMode", () => {
    const kTemporalIdx = 2;
    const kUbit = 1;
    const kSpatialIdx = 1;
    const kDbit = 1;
    const kTl0PicIdx = 17;

    const packet = Buffer.alloc(13);
    packet[0] = 0x20; // I:0 P:0 L:1 F:0 B:0 E:0 V:0 Z:0
    packet[1] = (kTemporalIdx << 5) | (kUbit << 4) | (kSpatialIdx << 1) | kDbit;
    packet[2] = kTl0PicIdx;

    const { offset } = Vp9RtpPayload.parseRtpPayload(packet);
    expect(offset).toBe(3);
  });

  test("ParseLayerInfoWithFlexibleMode", () => {
    const kTemporalIdx = 2;
    const kUbit = 1;
    const kSpatialIdx = 0;
    const kDbit = 0;

    const packet = Buffer.alloc(13);
    packet[0] = 0x38; // I:0 P:0 L:1 F:1 B:1 E:0 V:0 Z:0
    packet[1] = (kTemporalIdx << 5) | (kUbit << 4) | (kSpatialIdx << 1) | kDbit;

    const { offset } = Vp9RtpPayload.parseRtpPayload(packet);
    expect(offset).toBe(2);
  });

  test("ParseRefIdx", () => {
    const kPictureId = 17;
    const kPdiff1 = 17;
    const kPdiff2 = 18;
    const kPdiff3 = 127;

    const packet = Buffer.alloc(13);
    packet[0] = 0xd8; // I:1 P:1 L:0 F:1 B:1 E:0 V:0 Z:0
    packet[1] = 0x80 | ((kPictureId >> 8) & 0x7f); // Two byte pictureID.
    packet[2] = kPictureId;
    packet[3] = (kPdiff1 << 1) | 1; // P_DIFF N:1
    packet[4] = (kPdiff2 << 1) | 1; // P_DIFF N:1
    packet[5] = (kPdiff3 << 1) | 0; // P_DIFF N:0

    const { offset } = Vp9RtpPayload.parseRtpPayload(packet);
    expect(offset).toBe(6);
  });

  test("ParseSsData", () => {
    const kYbit = 0;
    const kNs = 2;
    const kNg = 2;

    const packet = Buffer.alloc(23);
    packet[0] = 0x0a; // I:0 P:0 L:0 F:0 B:1 E:0 V:1 Z:0
    packet[1] = ((kNs - 1) << 5) | (kYbit << 4) | (1 << 3); // N_S Y G:1 -
    packet[2] = kNg; // N_G
    packet[3] = (0 << 5) | (1 << 4) | (0 << 2) | 0; // T:0 U:1 R:0 -
    packet[4] = (2 << 5) | (0 << 4) | (1 << 2) | 0; // T:2 U:0 R:1 -
    packet[5] = 33;

    const { offset, p } = Vp9RtpPayload.parseRtpPayload(packet);
    expect(offset).toBe(6);
    expect(p.bBit).toBeTruthy();
    expect(p.vBit).toBeTruthy();
    expect(p.n_s! + 1).toBe(kNs);
    expect(p.n_g).toBe(kNg);
  });

  // use pion test case
  test("ScalabilityStructureResolutionsNoPayload", () => {
    const b = Buffer.from([
      0x0a,
      (1 << 5) | (1 << 4), // NS:1 Y:1 G:0
      640 >> 8,
      640 & 0xff,
      360 >> 8,
      360 & 0xff,
      1280 >> 8,
      1280 & 0xff,
      720 >> 8,
      720 & 0xff,
    ]);
    const p = Vp9RtpPayload.deSerialize(b);
    expect(p.bBit).toBeTruthy();
    expect(p.vBit).toBeTruthy();
    expect(p.n_s).toBe(1);
    expect(p.y).toBeTruthy();
    expect(p.g).toBeFalsy();
    expect(p.n_g).toBe(0);
    expect(p.width).toEqual([640, 1280]);
    expect(p.height).toEqual([360, 720]);
    expect(p.payload.length).toBe(0);
  });

  // --- Packetizer (RFC 9628 minimal descriptor) ---

  it("packetizes keyframe with P=0, B/E and marker (RFC 9628)", () => {
    // Arrange: MTU より大きいキーフレーム
    const frame = Buffer.alloc(1_500, 0x7b);
    const packetizer = new Vp9Packetizer({ sequenceNumber: 1 });
    // Act: key 指定で P=0
    const packets = packetizer.packetize(frame, 90_000, { frameType: "key" });
    const first = Vp9RtpPayload.deSerialize(packets[0].payload);
    const last = Vp9RtpPayload.deSerialize(packets.at(-1)!.payload);
    // Assert: B on first, E+marker on last, P=0 key
    expect(packets.length).toBeGreaterThan(1);
    expect(first.bBit).toBe(1);
    expect(first.pBit).toBe(0);
    expect(first.isKeyframe).toBe(true);
    expect(last.eBit).toBe(1);
    expect(packets.at(-1)!.header.marker).toBe(true);
  });

  it("packetizes delta with P=1 and round-trips", () => {
    // Arrange
    const frame = Buffer.alloc(1_500, 0x7b);
    const packetizer = new Vp9Packetizer({ sequenceNumber: 5 });
    // Act
    const packets = packetizer.packetize(frame, 90_000, {
      frameType: "delta",
    });
    const depacketized = dePacketizeRtpPackets("VP9", packets);
    const first = Vp9RtpPayload.deSerialize(packets[0].payload);
    // Assert: 往復一致、P=1 で non-key
    expect(packets.length).toBeGreaterThan(1);
    expect(first.pBit).toBe(1);
    expect(depacketized.isKeyframe).toBe(false);
    expect(depacketized.data.equals(frame)).toBe(true);
  });

  it("round-trips keyframe via dePacketizeRtpPackets", () => {
    // Arrange（webrtc userMedia.packetizer.test と同等）
    const frame = Buffer.alloc(1_500, 0x7b);
    const packetizer = new Vp9Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 90_000, { isKeyframe: true });
    const depacketized = dePacketizeRtpPackets("VP9", packets);
    // Assert
    expect(packets.length).toBeGreaterThan(1);
    expect(depacketized.isKeyframe).toBe(true);
    expect(depacketized.data.equals(frame)).toBe(true);
  });

  it("loads committed VP9 vector (GStreamer rtpvp9pay) and matches expected", () => {
    // Arrange
    const path = join(__dirname, "../data/vector_vp9.bin");
    expect(existsSync(path)).toBe(true);
    const payloads = loadPayloadVector("vector_vp9.bin");
    const expected = readFileSync(
      join(__dirname, "../data/vector_vp9_expected.bin"),
    );
    // Act
    expect(payloads.length).toBeGreaterThan(0);
    const restored = Buffer.concat(
      payloads.map((p) => Vp9RtpPayload.deSerialize(p).payload),
    );
    // Assert
    expect(restored).toEqual(expected);
    expect(restored.length).toBeGreaterThan(0);
  });
});

/** "10 00 ..." のようなビット列を、末尾を 0 で埋めた Buffer にする */
function bits(text: string): Buffer {
  const b = text.replaceAll(" ", "");
  const bytes: number[] = [];
  for (let i = 0; i < b.length; i += 8) {
    bytes.push(Number.parseInt(b.slice(i, i + 8).padEnd(8, "0"), 2));
  }
  return Buffer.from(bytes);
}

const SYNC = "01001001 10000011 01000010"; // 0x49 0x83 0x42

/** ffmpeg (libvpx-vp9) が出力した key フレームと inter フレーム */
const loadVp9Frames = (profile: number) => {
  const [key, inter] = loadPayloadVector(`frames_vp9_profile${profile}.bin`);
  return { key, inter };
};

// marker(2) profile_low/high(2) [reserved(1)] show_existing(1)
// frame_type(1) show_frame(1) error_resilient(1) ...
const vp9Headers = {
  intraOnly: bits(`10 00 0 1 0 0 1 00 ${SYNC}`),
  intraOnlyErrorResilient: bits(`10 00 0 1 0 1 1 ${SYNC}`),
  hiddenInter: bits("10 00 0 1 0 0 0"),
  showExisting: bits("10 00 1 000"),
};

describe("codec/vp9 parseVp9FrameHeader", () => {
  it.each([0, 1, 2, 3])("実フレーム (profile %i) の種別を返す", (profile) => {
    // Arrange
    const { key, inter } = loadVp9Frames(profile);
    // Act / Assert: key と inter、profile を区別する
    expect(parseVp9FrameHeader(key)).toEqual({ profile, frameType: "key" });
    expect(parseVp9FrameHeader(inter)).toEqual({ profile, frameType: "inter" });
    // Assert: Buffer ではない Uint8Array でも同じ
    expect(parseVp9FrameHeader(new Uint8Array(key))).toEqual({
      profile,
      frameType: "key",
    });
  });

  it.each([
    // libvpx のテストベクタの先頭バイト
    ["84c9306840", 0, "intra-only"], // vp90-2-16-intra-only.webm
    ["88", 0, "show-existing"], // vp90-2-10-show-existing-frame.webm
    ["89", 0, "show-existing"],
  ])("libvpx のベクタ %s を判定する", (hex, profile, frameType) => {
    // Act / Assert
    expect(parseVp9FrameHeader(Buffer.from(hex, "hex"))).toEqual({
      profile,
      frameType,
    });
  });

  it.each([
    ["intra-only", vp9Headers.intraOnly, 0, "intra-only"],
    [
      "intra-only (error_resilient_mode=1)",
      vp9Headers.intraOnlyErrorResilient,
      0,
      "intra-only",
    ],
    [
      "profile 3 の intra-only",
      bits(`10 11 0 0 1 0 0 1 11 ${SYNC}`),
      3,
      "intra-only",
    ],
    ["show_frame=0 の inter", vp9Headers.hiddenInter, 0, "inter"],
    ["show_frame=0 の key", bits(`10 00 0 0 0 0 ${SYNC}`), 0, "key"],
    ["profile 0 の show-existing", vp9Headers.showExisting, 0, "show-existing"],
    ["profile 3 の show-existing", bits("10 11 0 1 111"), 3, "show-existing"],
  ])("%s を区別する", (_, frame, profile, frameType) => {
    // Act / Assert
    expect(parseVp9FrameHeader(frame)).toEqual({ profile, frameType });
  });

  it.each([
    ["profile 0 の key", loadVp9Frames(0).key, 4],
    ["profile 3 の key", loadVp9Frames(3).key, 5],
    ["profile 0 の show-existing", vp9Headers.showExisting, 1],
    ["profile 3 の show-existing", bits("10 11 0 1 111"), 2],
    ["show_frame=0 の inter", vp9Headers.hiddenInter, 2],
    ["intra-only", vp9Headers.intraOnly, 5],
    [
      "intra-only (error_resilient_mode=1)",
      vp9Headers.intraOnlyErrorResilient,
      5,
    ],
  ])("%s: 必要な長さ未満なら undefined", (_, frame, required) => {
    // Act / Assert: 0 バイトから必要長 - 1 まで判定不能
    for (let length = 0; length < required; length++) {
      expect(parseVp9FrameHeader(frame.subarray(0, length))).toBeUndefined();
    }
    // Assert: 必要長ちょうどなら判定できる
    expect(parseVp9FrameHeader(frame.subarray(0, required))).toBeDefined();
  });

  it("frame marker 不正、予約ビット、sync code 不一致は undefined", () => {
    // Arrange
    const { key } = loadVp9Frames(0);
    const key3 = loadVp9Frames(3).key;
    const flip = (frame: Buffer, byte: number, mask: number) => {
      const copy = Buffer.from(frame);
      copy[byte] ^= mask;
      return copy;
    };
    // Act / Assert: frame marker が 0b10 以外
    for (const mask of [0x40, 0x80, 0xc0]) {
      expect(parseVp9FrameHeader(flip(key, 0, mask))).toBeUndefined();
    }
    // Act / Assert: profile 3 の reserved_zero が 1
    expect(parseVp9FrameHeader(flip(key3, 0, 0x08))).toBeUndefined();
    // Act / Assert: sync code の各バイト (key / intra-only)
    for (const byte of [1, 2, 3]) {
      expect(parseVp9FrameHeader(flip(key, byte, 0x01))).toBeUndefined();
      expect(parseVp9FrameHeader(flip(key3, byte, 0x10))).toBeUndefined();
      expect(
        parseVp9FrameHeader(flip(vp9Headers.intraOnly, byte, 0x10)),
      ).toBeUndefined();
    }
  });
});

describe("codec/vp9 Vp9Packetizer の P ビットのデフォルト", () => {
  /** 全パケットの P ビット */
  const pBits = (
    frame: Buffer,
    options?: Vp9PacketizeOptions,
    packetizerOptions: Vp9PacketizerOptions = {},
  ) =>
    new Vp9Packetizer({ maxPayloadSize: 200, ...packetizerOptions })
      .packetize(frame, 0, options)
      .map((p) => Vp9RtpPayload.deSerialize(p.payload).pBit);
  const all = (pBit: number, length: number) => Array(length).fill(pBit);

  it.each([0, 1, 2, 3])(
    "指定なしなら、key (profile %i) の全パケットが P=0、inter は P=1",
    (profile) => {
      // Arrange
      const { key, inter } = loadVp9Frames(profile);
      // Act
      const keyBits = pBits(key);
      const interBits = pBits(inter);
      // Assert: 分割された key はどのパケットも P=0
      expect(keyBits.length).toBeGreaterThan(1);
      expect(keyBits).toEqual(all(0, keyBits.length));
      expect(interBits).toEqual([1]);
    },
  );

  it("指定なしなら、key 以外と判定不能なデータは P=1 で送る", () => {
    // Act / Assert: intra-only / 非表示の inter / show-existing
    for (const frame of Object.values(vp9Headers)) {
      expect(pBits(frame)).toEqual([1]);
    }
    // Act / Assert: 判定不能 (ダミー、切り詰めた key) も例外なく送る
    expect(pBits(Buffer.alloc(300, 0x7b))).toEqual([1, 1]);
    expect(pBits(loadVp9Frames(0).key.subarray(0, 3))).toEqual([1]);
    // Act / Assert: 空データは従来どおりパケットなし
    expect(pBits(Buffer.alloc(0))).toEqual([]);
  });

  it("frameType > 呼び出しの isKeyframe > コンストラクタ > 自動判定", () => {
    // Arrange
    const { key, inter } = loadVp9Frames(0);
    const first = (...args: Parameters<typeof pBits>) => pBits(...args)[0];
    // Act / Assert: コンストラクタの指定は自動判定より優先
    expect(pBits(key, undefined, { isKeyframe: false })).not.toContain(0);
    expect(first(inter, undefined, { isKeyframe: true })).toBe(0);
    // Act / Assert: 呼び出しの isKeyframe はコンストラクタより優先
    expect(first(key, { isKeyframe: false }, { isKeyframe: true })).toBe(1);
    expect(first(inter, { isKeyframe: true }, { isKeyframe: false })).toBe(0);
    // Act / Assert: frameType は isKeyframe より優先
    expect(
      first(
        key,
        { frameType: "delta", isKeyframe: true },
        { isKeyframe: true },
      ),
    ).toBe(1);
    expect(
      first(
        inter,
        { frameType: "key", isKeyframe: false },
        { isKeyframe: false },
      ),
    ).toBe(0);
    // Act / Assert: undefined は未指定として次の候補へ進む
    expect(first(key, { isKeyframe: undefined })).toBe(0);
    expect(
      first(key, { isKeyframe: undefined }, { isKeyframe: undefined }),
    ).toBe(0);
    expect(first(key, { isKeyframe: undefined }, { isKeyframe: false })).toBe(
      1,
    );
  });

  it("自動判定の P が GStreamer rtpvp9pay の P と一致する", () => {
    // Arrange: 元の descriptor の P と、B〜E で復元したフレーム
    const frames: { pBit: number; chunks: Buffer[] }[] = [];
    for (const payload of loadPayloadVector("vector_vp9.bin")) {
      const p = Vp9RtpPayload.deSerialize(payload);
      if (p.bBit) frames.push({ pBit: p.pBit, chunks: [] });
      frames.at(-1)!.chunks.push(p.payload);
    }
    // Act
    const actual = frames.map((f) => pBits(Buffer.concat(f.chunks))[0]);
    // Assert: key と delta の両方を含み、すべて一致
    expect(new Set(actual)).toEqual(new Set([0, 1]));
    expect(actual).toEqual(frames.map((f) => f.pBit));
  });
});
