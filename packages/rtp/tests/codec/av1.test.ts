import { existsSync, readFileSync } from "fs";
import { join } from "path";

import {
  AV1Obu,
  AV1RtpPayload,
  type Av1PacketizeOptions,
  Av1Packetizer,
  type Av1PacketizerOptions,
  createAv1AggregationHeader,
  dePacketizeRtpPackets,
  leb128decode,
  parseAv1FrameHeader,
  splitAv1Obus,
} from "../../src";
import { leb128encode } from "../../src/codec/leb128";
import { loadPayloadVector } from "../utils";

describe("codec/av1 leb128", () => {
  test.each([
    [0, "00"],
    [127, "7f"],
    [128, "8001"],
    [255, "ff01"],
    [16384, "808001"],
  ])("encode/decode round-trip for %i", (value, hex) => {
    // Act: encode して decode で戻す
    const encoded = leb128encode(value as number);
    const [decoded, bytes] = leb128decode(encoded);

    // Assert: 期待 hex と往復結果が一致すること
    expect(encoded.toString("hex")).toBe(hex);
    expect(decoded).toBe(value);
    expect(bytes).toBe(encoded.length);
  });

  test("rejects negative, non-integer, and unsafe values on encode", () => {
    // Act / Assert: 不正入力を拒否すること
    expect(() => leb128encode(-1)).toThrow();
    expect(() => leb128encode(1.5)).toThrow();
    expect(() => leb128encode(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  });

  test("rejects incomplete decode input", () => {
    // Arrange: continuation bit が立ったまま終端がない入力
    const incomplete = Buffer.from([0x80]);

    // Act / Assert: 終端のない入力を拒否すること
    expect(() => leb128decode(incomplete)).toThrow(/incomplete/);
  });

  test("AV1 OBU serialize with size field uses leb128encode", () => {
    // Arrange
    const obu = new AV1Obu();
    obu.obu_forbidden_bit = 0;
    obu.obu_type = "OBU_FRAME";
    obu.obu_extension_flag = 0;
    obu.obu_has_size_field = 1;
    obu.obu_reserved_1bit = 0;
    obu.payload = Buffer.alloc(128, 0xab);

    // Act: size field 付きで serialize する
    const serialized = obu.serialize();

    // Assert: header(1) + leb128(128=0x80 0x01) + payload
    expect(serialized.subarray(1, 3).toString("hex")).toBe("8001");
    expect(serialized.subarray(3).equals(obu.payload)).toBe(true);
  });
});

// AV1 RTP §4.4 Aggregation Header + packetizer (W=0, Z/Y/N)

describe("codec/av1 packetizer", () => {
  it("createAv1AggregationHeader rejects N=1 and Z=1 together", () => {
    // Act / Assert: AV1 RTP §4.4 の制約
    expect(() =>
      createAv1AggregationHeader({
        startsWithFragment: true,
        endsWithFragment: false,
        startsNewCodedVideoSequence: true,
      }),
    ).toThrow(/N=1 and Z=1/);
  });

  it("splitAv1Obus handles no-size-field single OBU", () => {
    // Arrange: header 0x30 (type FRAME, no size) + payload
    const sample = Buffer.concat([Buffer.from([0x30]), Buffer.alloc(10, 0x55)]);
    // Act
    const obus = splitAv1Obus(sample);
    // Assert
    expect(obus.length).toBe(1);
    expect(obus[0].equals(sample)).toBe(true);
  });

  it("packetizes fragmented keyframe with Z/Y/N bits (AV1 RTP §4.4)", () => {
    // Arrange: size field 無し単一 OBU、断片化が必要
    const frame = Buffer.concat([
      Buffer.from([0x30]),
      Buffer.alloc(2_600, 0x55),
    ]);
    const packetizer = new Av1Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 90_000, {
      frameType: "key",
      startsNewCodedVideoSequence: true,
    });
    const payloads = packets.map((p) => AV1RtpPayload.deSerialize(p.payload));
    // Assert: N は先頭のみ、Z/Y 断片ビット、最終 marker
    expect(packets.length).toBeGreaterThan(2);
    expect(payloads[0].nBit_RtpStartsNewCodedVideoSequence).toBe(1);
    expect(payloads[0].zBit_RtpStartsWithFragment).toBe(0);
    expect(payloads[0].yBit_RtpEndsWithFragment).toBe(1);
    payloads.slice(1, -1).forEach((payload) => {
      expect(payload.nBit_RtpStartsNewCodedVideoSequence).toBe(0);
      expect(payload.zBit_RtpStartsWithFragment).toBe(1);
      expect(payload.yBit_RtpEndsWithFragment).toBe(1);
    });
    expect(payloads.at(-1)?.nBit_RtpStartsNewCodedVideoSequence).toBe(0);
    expect(payloads.at(-1)?.zBit_RtpStartsWithFragment).toBe(1);
    expect(payloads.at(-1)?.yBit_RtpEndsWithFragment).toBe(0);
    expect(packets.at(-1)?.header.marker).toBe(true);
  });

  it("round-trips OBUs via dePacketizeRtpPackets / getFrame", () => {
    // Arrange（webrtc userMedia.packetizer.test と同等）
    const frame = Buffer.concat([
      Buffer.from([0x30]),
      Buffer.alloc(1_500, 0x55),
    ]);
    const packetizer = new Av1Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 90_000, {
      isKeyframe: true,
      startsNewCodedVideoSequence: true,
    });
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert
    expect(packets.length).toBeGreaterThan(1);
    expect(depacketized.isKeyframe).toBe(true);
    expect(depacketized.data.equals(frame)).toBe(true);
  });

  it("round-trips two adjacent fragmented OBUs without dropping the second", () => {
    // Arrange: size field 付き OBU を 2 つ、どちらも MTU を超える（元データが期待値）
    const makeObu = (fill: number) =>
      Buffer.concat([
        Buffer.from([0x32]),
        Buffer.from(leb128encode(1_500)),
        Buffer.alloc(1_500, fill),
      ]);
    const frame = Buffer.concat([makeObu(0x11), makeObu(0x22)]);
    const packetizer = new Av1Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 90_000, {
      isKeyframe: true,
      startsNewCodedVideoSequence: true,
    });
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert: RTP 上は size field なし。復元時は末尾以外のみ size field 付きで両 OBU が復元される
    const expected = Buffer.concat([
      makeObu(0x11),
      Buffer.from([0x30]),
      Buffer.alloc(1_500, 0x22),
    ]);
    expect(packets.length).toBeGreaterThan(2);
    expect(depacketized.data.length).toBe(expected.length);
    expect(depacketized.data.equals(expected)).toBe(true);
  });

  it("delta frame does not set N bit", () => {
    // Arrange
    const frame = Buffer.concat([Buffer.from([0x30]), Buffer.alloc(50, 0x11)]);
    // Act
    const packets = new Av1Packetizer({ sequenceNumber: 1 }).packetize(
      frame,
      0,
      { frameType: "delta" },
    );
    const first = AV1RtpPayload.deSerialize(packets[0].payload);
    // Assert
    expect(first.nBit_RtpStartsNewCodedVideoSequence).toBe(0);
    expect(dePacketizeRtpPackets("AV1", packets).isKeyframe).toBe(false);
  });

  // --- size field 付き OBU（obu_has_size_field + LEB128）---

  /**
   * Build OBU with size field: F=0, type, X=0, S=1, R=0 + leb128(body) + body.
   * Header bit layout matches AV1Obu / getBit (MSB first).
   */
  function makeObuWithSize(typeId: number, body: Buffer): Buffer {
    // F(1)|type(4)|X(1)|S(1)|R(1) → S=1
    const header = Buffer.from([((typeId & 0x0f) << 3) | 0x02]);
    return Buffer.concat([header, leb128encode(body.length), body]);
  }

  /** OBU without size field (remainder is body). Header S=0. */
  function makeObuNoSize(typeId: number, body: Buffer): Buffer {
    const header = Buffer.from([(typeId & 0x0f) << 3]);
    return Buffer.concat([header, body]);
  }

  /** RTP 往復後に非末尾 OBU は size field 付き、末尾 OBU は無しに正規化する */
  function canonicalizeObuSizes(frame: Buffer): Buffer {
    const obus = splitAv1Obus(frame);
    return Buffer.concat(
      obus.map((wire, index) => {
        const obu = AV1Obu.deSerialize(wire);
        obu.obu_has_size_field = index < obus.length - 1 ? 1 : 0;
        return obu.serialize();
      }),
    );
  }

  it("splitAv1Obus parses size-fielded single and multi OBU", () => {
    // Arrange: SEQUENCE_HEADER + FRAME both with size
    const obu1 = makeObuWithSize(1, Buffer.from([0xaa, 0xbb]));
    const obu2 = makeObuWithSize(6, Buffer.from([0x11, 0x22, 0x33]));
    const sample = Buffer.concat([obu1, obu2]);
    // Act
    const obus = splitAv1Obus(sample);
    // Assert: 各 OBU が size を含めて分割される
    expect(obus.length).toBe(2);
    expect(obus[0].equals(obu1)).toBe(true);
    expect(obus[1].equals(obu2)).toBe(true);
  });

  it("AV1Obu.deSerialize strips LEB128 so serialize round-trips size-field OBU", () => {
    // Arrange
    const body = Buffer.alloc(128, 0xab);
    const wire = makeObuWithSize(6, body);
    // Act: size field を正しく読んでから再 serialize
    const obu = AV1Obu.deSerialize(wire);
    // Assert: payload は body のみ（LEB128 を含まない）
    expect(obu.obu_has_size_field).toBe(1);
    expect(obu.payload.equals(body)).toBe(true);
    expect(obu.serialize().equals(wire)).toBe(true);
  });

  it("omits internal OBU size fields from RTP elements", () => {
    // Arrange: サイズ付きの Sequence Header と分割される Frame OBU を用意する
    const sequenceHeader = makeObuWithSize(1, Buffer.from([0xaa, 0xbb]));
    const frameObu = makeObuWithSize(6, Buffer.alloc(500, 0x55));
    const frame = Buffer.concat([sequenceHeader, frameObu]);
    const packetizer = new Av1Packetizer({
      sequenceNumber: 1,
      maxPayloadSize: 80,
    });

    // Act: RTP packet 化し、先頭 packet と各 OBU の先頭 fragment を読む
    const packets = packetizer.packetize(frame, 90_000, {
      frameType: "key",
      startsNewCodedVideoSequence: true,
    });
    const firstPacket = AV1RtpPayload.deSerialize(packets[0].payload);
    const obuStarts = packets
      .flatMap(
        (packet) => AV1RtpPayload.deSerialize(packet.payload).obu_or_fragment,
      )
      .filter((obu) => !obu.isContinuation);

    // Assert: Sequence Header と Frame fragment を同じ packet にまとめ、内部 size field を省略する
    expect(firstPacket.w_RtpNumObus).toBe(2);
    expect(firstPacket.obu_or_fragment).toHaveLength(2);
    expect(firstPacket.yBit_RtpEndsWithFragment).toBe(1);
    expect(firstPacket.nBit_RtpStartsNewCodedVideoSequence).toBe(1);
    expect(obuStarts).toHaveLength(2);
    expect(
      obuStarts.every(
        (obu) => AV1Obu.deSerialize(obu.data).obu_has_size_field === 0,
      ),
    ).toBe(true);
    expect(dePacketizeRtpPackets("AV1", packets).data).toEqual(
      canonicalizeObuSizes(frame),
    );
  });

  it("packetize/depacketize round-trips size-fielded single OBU", () => {
    // Arrange: size field 付き単一 OBU
    const frame = makeObuWithSize(6, Buffer.alloc(40, 0x55));
    const packetizer = new Av1Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 0, {
      isKeyframe: true,
      startsNewCodedVideoSequence: true,
    });
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert: RTP 要素は size field なし（S=0）で、復元後は size field なしの OBU になる
    expect(packets.length).toBe(1);
    expect(packets[0].payload.subarray(1)[0] & 0x02).toBe(0);
    expect(depacketized.isKeyframe).toBe(true);
    expect(
      depacketized.data.equals(makeObuNoSize(6, Buffer.alloc(40, 0x55))),
    ).toBe(true);
  });

  it("packetize/depacketize round-trips multi OBU with size fields", () => {
    // Arrange: 先頭 size 付き + 末尾 size 無し（典型的な AU）
    const obu1 = makeObuWithSize(1, Buffer.from([0x01, 0x02, 0x03]));
    const obu2 = makeObuNoSize(6, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    const frame = Buffer.concat([obu1, obu2]);
    const packetizer = new Av1Packetizer({ sequenceNumber: 1 });
    // Act
    const packets = packetizer.packetize(frame, 0, {
      frameType: "key",
      startsNewCodedVideoSequence: true,
    });
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert: 小さい OBU 2 つは W=2 で 1 パケットに集約され、元の AU に復元される
    expect(packets.length).toBe(1);
    expect(AV1RtpPayload.deSerialize(packets[0].payload).w_RtpNumObus).toBe(2);
    expect(depacketized.data.equals(frame)).toBe(true);
  });

  it("packetize/depacketize round-trips fragmented size-fielded OBU", () => {
    // Arrange: MTU 超過の size field 付き OBU を断片化
    const body = Buffer.alloc(500, 0x77);
    const frame = makeObuWithSize(6, body);
    const packetizer = new Av1Packetizer({
      sequenceNumber: 1,
      maxPayloadSize: 80,
    });
    // Act
    const packets = packetizer.packetize(frame, 90_000, {
      isKeyframe: true,
      startsNewCodedVideoSequence: true,
    });
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert: 断片 Z/Y 後も size field なしの OBU として復元される
    expect(packets.length).toBeGreaterThan(1);
    expect(depacketized.isKeyframe).toBe(true);
    expect(depacketized.data.equals(makeObuNoSize(6, body))).toBe(true);
  });

  it("drops temporal delimiter OBUs from RTP packets", () => {
    // Arrange: TD(size 付き, 空 payload) + SEQUENCE_HEADER + FRAME
    const frame = Buffer.concat([
      makeObuWithSize(2, Buffer.alloc(0)),
      makeObuWithSize(1, Buffer.from([0x01, 0x02])),
      makeObuNoSize(6, Buffer.from([0xaa, 0xbb])),
    ]);
    // Act
    const packets = new Av1Packetizer({ sequenceNumber: 1 }).packetize(
      frame,
      0,
      { frameType: "key" },
    );
    const payloads = packets.map((p) => AV1RtpPayload.deSerialize(p.payload));
    // Assert: TD は送られず、残りの OBU は size field なしで N ビットは先頭に付く
    expect(packets.length).toBe(1);
    expect(payloads[0].nBit_RtpStartsNewCodedVideoSequence).toBe(1);
    expect(payloads[0].obu_or_fragment.map((e) => e.data)).toEqual([
      makeObuNoSize(1, Buffer.from([0x01, 0x02])),
      makeObuNoSize(6, Buffer.from([0xaa, 0xbb])),
    ]);
  });

  it("packs sequence header and fragmented frame so only first packet has Z=0 and only last has Y=0", () => {
    // Arrange: TD + SEQUENCE_HEADER + 大きな FRAME（Chrome へ送る fixture と同じ構成）
    const seqHdr = makeObuWithSize(1, Buffer.alloc(10, 0x01));
    const frameObu = makeObuWithSize(6, Buffer.alloc(1_000, 0x66));
    const frame = Buffer.concat([
      makeObuWithSize(2, Buffer.alloc(0)),
      seqHdr,
      frameObu,
    ]);
    // Act
    const packets = new Av1Packetizer({
      sequenceNumber: 1,
      maxPayloadSize: 400,
    }).packetize(frame, 0, { frameType: "key" });
    const payloads = packets.map((p) => AV1RtpPayload.deSerialize(p.payload));
    const depacketized = dePacketizeRtpPackets("AV1", packets);
    // Assert: libwebrtc は DD 無しだと Z=0 をフレーム先頭、Y=0 をフレーム末尾とみなすため、
    // 先頭パケットだけ Z=0、末尾パケットだけ Y=0 になっていること
    expect(packets.length).toBeGreaterThan(2);
    expect(payloads.map((p) => p.zBit_RtpStartsWithFragment)).toEqual([
      0,
      ...payloads.slice(1).map(() => 1),
    ]);
    expect(payloads.map((p) => p.yBit_RtpEndsWithFragment)).toEqual([
      ...payloads.slice(0, -1).map(() => 1),
      0,
    ]);
    // 先頭パケットはシーケンスヘッダとフレーム先頭断片の 2 要素で N=1
    expect(payloads[0].w_RtpNumObus).toBe(2);
    expect(payloads[0].nBit_RtpStartsNewCodedVideoSequence).toBe(1);
    // 全パケットが MTU 以内で、復元結果は TD を除いた AU になる
    packets.forEach((p) => expect(p.payload.length).toBeLessThanOrEqual(400));
    expect(depacketized.isKeyframe).toBe(true);
    expect(
      depacketized.data.equals(
        Buffer.concat([
          makeObuWithSize(1, Buffer.alloc(10, 0x01)),
          makeObuNoSize(6, Buffer.alloc(1_000, 0x66)),
        ]),
      ),
    ).toBe(true);
  });

  it("loads committed AV1 vector and getFrame matches expected", () => {
    // Arrange: synthetic size-field OBU（GST に rtpav1pay が無い環境向け）
    const path = join(__dirname, "../data/vector_av1.bin");
    expect(existsSync(path)).toBe(true);
    const payloads = loadPayloadVector("vector_av1.bin");
    const expected = readFileSync(
      join(__dirname, "../data/vector_av1_expected.bin"),
    );
    // Act
    expect(payloads.length).toBeGreaterThan(0);
    const chunks = payloads.map((p) => AV1RtpPayload.deSerialize(p));
    const frame = AV1RtpPayload.getFrame(chunks);
    // Assert
    expect(frame).toEqual(expected);
    expect(frame.length).toBeGreaterThan(0);
  });

  it("parses W=0 payloads where every OBU element has a length prefix", () => {
    // Arrange: W=0, 2 つの OBU 要素（どちらも長さ前置）
    const obuA = Buffer.from([0x30, 0x01, 0x02]);
    const obuB = Buffer.from([0x30, 0x03]);
    const buf = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from([obuA.length]),
      obuA,
      Buffer.from([obuB.length]),
      obuB,
    ]);
    // Act
    const p = AV1RtpPayload.deSerialize(buf);
    // Assert
    expect(p.obu_or_fragment.map((o) => o.data)).toEqual([obuA, obuB]);
    expect(p.obu_or_fragment.every((o) => !o.isFragment)).toBe(true);
  });

  it("sets N only when a coded video sequence starts, not for every keyframe", () => {
    // Arrange: Sequence Header OBU (type 1) 付き / 無しの keyframe
    const seqHdr = Buffer.from([0x0a, 0x01, 0x00]); // type=1, has_size, size=1
    const frameObu = Buffer.from([0x32, 0x02, 0x55, 0x55]); // type=6 (FRAME)
    const nBit = (data: Buffer, opts: object) =>
      AV1RtpPayload.deSerialize(
        new Av1Packetizer({ sequenceNumber: 1 }).packetize(data, 0, opts)[0]
          .payload,
      ).nBit_RtpStartsNewCodedVideoSequence;
    // Act / Assert
    // シーケンスヘッダを含む keyframe → 新しい coded video sequence
    expect(nBit(Buffer.concat([seqHdr, frameObu]), { frameType: "key" })).toBe(
      1,
    );
    // シーケンス途中の keyframe (ヘッダ無し) → N=0
    expect(nBit(frameObu, { frameType: "key" })).toBe(0);
    // ヘッダが繰り返されていても、明示 false なら N=0
    expect(
      nBit(Buffer.concat([seqHdr, frameObu]), {
        frameType: "key",
        startsNewCodedVideoSequence: false,
      }),
    ).toBe(0);
    // delta フレームは明示 true でも指定どおり (out-of-band header 用)
    expect(
      nBit(frameObu, { frameType: "key", startsNewCodedVideoSequence: true }),
    ).toBe(1);
    expect(
      nBit(Buffer.concat([seqHdr, frameObu]), { frameType: "delta" }),
    ).toBe(0);
  });
});

describe("codec/av1 Av1Packetizer layer boundaries", () => {
  // type=6 (FRAME) + extension flag + has_size, 拡張ヘッダの SID だけ変える
  const layerObu = (extension: number) =>
    Buffer.from([0x36, extension, 0x01, 0xaa]);
  const payloadsOf = (data: Buffer) =>
    new Av1Packetizer({ sequenceNumber: 1 }).packetize(data, 0);

  test("異なる spatial_id の OBU は別 packet に分離する", () => {
    // Arrange: SID=0 と SID=1 の OBU 列
    const data = Buffer.concat([layerObu(0x00), layerObu(0x08)]);

    // Act
    const packets = payloadsOf(data);

    // Assert: レイヤーごとに 1 packet、元の OBU が復元できる
    expect(packets).toHaveLength(2);
    expect(packets.at(-1)!.header.marker).toBe(true);
    for (const p of packets) {
      expect(AV1RtpPayload.deSerialize(p.payload).obu_or_fragment).toHaveLength(
        1,
      );
    }
  });

  test("同一レイヤーの OBU は 1 packet に集約する", () => {
    // Arrange
    const data = Buffer.concat([layerObu(0x08), layerObu(0x08)]);

    // Act
    const packets = payloadsOf(data);

    // Assert
    expect(packets).toHaveLength(1);
  });

  test("拡張ヘッダなしの OBU はレイヤー付き OBU と集約できる", () => {
    // Arrange: temporal delimiter (拡張なし) + SID=1 の OBU
    const data = Buffer.concat([Buffer.from([0x12, 0x00]), layerObu(0x08)]);

    // Act
    const packets = payloadsOf(data);

    // Assert
    expect(packets).toHaveLength(1);
  });

  test("断片化された OBU の後に別レイヤーの OBU が来ても分離する", () => {
    // Arrange: MTU を超える SID=0 の OBU と SID=1 の OBU
    const big = Buffer.concat([
      Buffer.from([0x36, 0x00, 0xc8, 0x01]),
      Buffer.alloc(200, 1),
    ]);
    const data = Buffer.concat([big, layerObu(0x08)]);

    // Act
    const packets = new Av1Packetizer({
      sequenceNumber: 1,
      maxPayloadSize: 100,
    }).packetize(data, 0);

    // Assert: 最後の packet は SID=1 の OBU のみ
    const last = AV1RtpPayload.deSerialize(packets.at(-1)!.payload);
    expect(last.obu_or_fragment).toHaveLength(1);
    expect(last.obu_or_fragment[0].data.length).toBe(3);
    expect(packets.length).toBeGreaterThan(2);
  });
});

describe("codec/av1 フレームヘッダーの判定", () => {
  const SEQUENCE_HEADER = 1;
  const TEMPORAL_DELIMITER = 2;
  const FRAME_HEADER = 3;
  const PADDING = 15;
  const FRAME = 6;

  /** OBU を組み立てる。sizeField=false は末尾の OBU だけで使える */
  const obu = (
    type: number,
    body: number[],
    { sizeField = true, extension = false } = {},
  ) =>
    Buffer.from([
      (type << 3) | (extension ? 0x04 : 0) | (sizeField ? 0x02 : 0),
      ...(extension ? [0x28] : []),
      ...(sizeField ? [body.length] : []),
      ...body,
    ]);
  // show_existing_frame(1) frame_type(2) show_frame(1)
  const frameBody = (type: number, showFrame: number) => [
    (type << 5) | (showFrame << 4),
    0x55,
  ];
  const KEY = 0;
  const INTER = 1;
  const INTRA_ONLY = 2;
  const SWITCH = 3;
  const sequenceHeader = obu(SEQUENCE_HEADER, [0x00, 0x00]);
  // still_picture=1, reduced_still_picture_header=1
  const reducedSequenceHeader = obu(SEQUENCE_HEADER, [0x18, 0x00]);
  const shownKey = obu(FRAME, frameBody(KEY, 1));
  const shownInter = obu(FRAME, frameBody(INTER, 1));
  const keyUnit = Buffer.concat([sequenceHeader, shownKey]);
  const interUnit = Buffer.concat([sequenceHeader, shownInter]);

  /** 全パケットの N ビット */
  const nBits = (
    data: Buffer,
    options?: Av1PacketizeOptions,
    packetizerOptions: Av1PacketizerOptions = {},
  ) =>
    new Av1Packetizer({ maxPayloadSize: 200, ...packetizerOptions })
      .packetize(data, 0, options)
      .map(
        (p) =>
          AV1RtpPayload.deSerialize(p.payload)
            .nBit_RtpStartsNewCodedVideoSequence,
      );

  // frames_av1.bin (libaom, GOP 15) の期待値。FFmpeg の trace_headers で確認済み
  const K = { frameType: "key", showFrame: true, hasSequenceHeader: true };
  const I = { frameType: "inter", showFrame: true, hasSequenceHeader: false };
  const H = { ...I, showFrame: false };
  const S = { ...I, frameType: "show-existing" };
  const realHeaders = [
    ...[K, H, I, S, H, S, I, S, H, I, S, H, S, I, S],
    ...[K, H, S, I, I],
  ];

  it("実際の temporal unit の種別を返す", () => {
    // Act
    const headers = loadPayloadVector("frames_av1.bin").map((unit) =>
      parseAv1FrameHeader(unit),
    );
    // Assert
    expect(headers).toEqual(realHeaders);
  });

  it("SVT-AV1 の open GOP の非表示 intra-only を区別し、N=1 は先頭の key だけ", () => {
    // Arrange: 期待値は FFmpeg の trace_headers で確認済み
    const units = loadPayloadVector("frames_av1_opengop.bin");
    const miniGop =
      "show-existing inter show-existing inter/hidden ".repeat(3) +
      "show-existing inter";
    const laterGop =
      "show-existing inter show-existing inter/hidden ".repeat(5) +
      "show-existing inter";
    const expected =
      `key+seq intra-only/hidden ${miniGop} show-existing intra-only/hidden ${laterGop}`.split(
        " ",
      );
    // Act
    const actual = units.map((unit) => {
      const header = parseAv1FrameHeader(unit)!;
      const hidden = header.showFrame ? "" : "/hidden";
      const seq = header.hasSequenceHeader ? "+seq" : "";
      return `${header.frameType}${hidden}${seq}`;
    });
    const startsSequence = units.map((unit) => nBits(unit)[0]);
    // Assert: 実フレームの種別が一致し、非表示の intra-only は N=0 のまま
    expect(actual).toEqual(expected);
    expect(startsSequence).toEqual(units.map((_, i) => (i === 0 ? 1 : 0)));
  });

  it("libaom の still picture (reduced still picture header) は表示される key", () => {
    // Arrange
    const [unit] = loadPayloadVector("frames_av1_still.bin");
    // Act
    const header = parseAv1FrameHeader(unit);
    const bits = nBits(unit);
    // Assert: frame header に種別がなくても key と判定し、先頭だけ N=1
    expect(header).toEqual(K);
    expect(bits[0]).toBe(1);
  });

  it("Buffer ではない Uint8Array (途中から始まる view) も読める", () => {
    // Arrange
    const padded = new Uint8Array([0xff, ...keyUnit, 0xff]);
    // Act / Assert
    expect(parseAv1FrameHeader(padded.subarray(1, -1))).toEqual(K);
  });

  it.each([
    ["intra-only", frameBody(INTRA_ONLY, 1), "intra-only", true],
    ["switch", frameBody(SWITCH, 1), "switch", true],
    ["非表示の key", frameBody(KEY, 0), "key", false],
    ["非表示の inter", frameBody(INTER, 0), "inter", false],
    ["show-existing", [0x80], "show-existing", true],
  ])("%s を、OBU の形式によらず区別する", (_, body, frameType, showFrame) => {
    // Arrange: Frame Header / Frame OBU、拡張ヘッダー、size field の全組み合わせ
    for (const type of [FRAME_HEADER, FRAME]) {
      for (const extension of [false, true]) {
        for (const sizeField of [false, true]) {
          const frame = obu(type, body, { extension, sizeField });
          // Act / Assert
          expect(parseAv1FrameHeader(frame)).toEqual({
            frameType,
            showFrame,
            hasSequenceHeader: false,
          });
          // Act / Assert: 先行する OBU があっても同じ
          expect(
            parseAv1FrameHeader(
              Buffer.concat([
                obu(TEMPORAL_DELIMITER, []),
                sequenceHeader,
                frame,
              ]),
            ),
          ).toEqual({ frameType, showFrame, hasSequenceHeader: true });
        }
      }
    }
  });

  it("reduced still picture は常に表示される key とみなす", () => {
    // Arrange: 通常なら show-existing と読める先頭ビット
    const unit = Buffer.concat([reducedSequenceHeader, obu(FRAME, [0x80])]);
    // Act / Assert
    expect(parseAv1FrameHeader(unit)).toEqual(K);
    expect(nBits(unit)).toEqual([1]);
  });

  it("最初のフレームだけを見る", () => {
    // Act / Assert
    expect(
      parseAv1FrameHeader(Buffer.concat([shownInter, shownKey])),
    ).toMatchObject({ frameType: "inter" });
  });

  it("判定できない入力では undefined を返し、例外を投げない", () => {
    // Act / Assert: 空、本体のない OBU、フレームを含まない OBU 列
    expect(parseAv1FrameHeader(Buffer.alloc(0))).toBeUndefined();
    expect(parseAv1FrameHeader(obu(FRAME, []))).toBeUndefined();
    expect(
      parseAv1FrameHeader(obu(FRAME, [], { sizeField: false })),
    ).toBeUndefined();
    expect(
      parseAv1FrameHeader(Buffer.concat([obu(SEQUENCE_HEADER, []), shownKey])),
    ).toBeUndefined();
    expect(
      parseAv1FrameHeader(
        Buffer.concat([
          obu(TEMPORAL_DELIMITER, []),
          sequenceHeader,
          obu(PADDING, [0x00]),
        ]),
      ),
    ).toBeUndefined();
    // Act / Assert: 途中で切れた OBU (フレームまで届かない位置と、フレームの途中)
    for (let length = 0; length < keyUnit.length; length++) {
      expect(parseAv1FrameHeader(keyUnit.subarray(0, length))).toBeUndefined();
    }
    // Act / Assert: 拡張ヘッダーの欠落、終わらない LEB128
    expect(parseAv1FrameHeader(Buffer.from([0x34]))).toBeUndefined();
    expect(
      parseAv1FrameHeader(Buffer.from([0x32, ...Array(9).fill(0xff)])),
    ).toBeUndefined();
    // Act / Assert: packetizer の例外は従来どおり
    expect(() => nBits(keyUnit.subarray(0, -1))).toThrow();
  });

  it("指定なしなら、表示される key + Sequence Header の先頭パケットだけ N=1", () => {
    // Act
    const actual = loadPayloadVector("frames_av1.bin").map((u) => nBits(u));
    // Assert: 分割された key は先頭だけ N=1、それ以外の temporal unit は N=0
    expect(actual[0].length).toBeGreaterThan(1);
    expect(actual).toEqual(
      actual.map((n, i) =>
        n.map((_, packet) => (realHeaders[i] === K && packet === 0 ? 1 : 0)),
      ),
    );
  });

  it("指定なしなら、key 以外・非表示の key・Sequence Header なしは N=0", () => {
    // Act / Assert: Sequence Header があっても表示される key でなければ N=0
    for (const body of [
      frameBody(INTER, 1),
      frameBody(INTRA_ONLY, 1),
      frameBody(SWITCH, 1),
      frameBody(KEY, 0),
      [0x80],
    ]) {
      expect(nBits(Buffer.concat([sequenceHeader, obu(FRAME, body)]))).toEqual([
        0,
      ]);
    }
    // Act / Assert: Sequence Header が帯域外の key
    expect(nBits(shownKey)).toEqual([0]);
    // Act / Assert: フレームのない (判定不能な) temporal unit も送る
    expect(nBits(sequenceHeader)).toEqual([0]);
  });

  it("N ビットの明示指定 > frameType > isKeyframe > コンストラクタ > 自動判定", () => {
    // Act / Assert: コンストラクタの指定は自動判定より優先
    expect(nBits(keyUnit, undefined, { isKeyframe: false })).toEqual([0]);
    expect(nBits(interUnit, undefined, { isKeyframe: true })).toEqual([1]);
    // Act / Assert: 呼び出しの isKeyframe はコンストラクタより優先
    expect(nBits(keyUnit, { isKeyframe: false }, { isKeyframe: true })).toEqual(
      [0],
    );
    expect(
      nBits(interUnit, { isKeyframe: true }, { isKeyframe: false }),
    ).toEqual([1]);
    // Act / Assert: frameType は isKeyframe より優先
    expect(
      nBits(
        keyUnit,
        { frameType: "delta", isKeyframe: true },
        { isKeyframe: true },
      ),
    ).toEqual([0]);
    expect(
      nBits(
        interUnit,
        { frameType: "key", isKeyframe: false },
        { isKeyframe: false },
      ),
    ).toEqual([1]);
    // Act / Assert: startsNewCodedVideoSequence はすべてに優先
    expect(
      nBits(keyUnit, { startsNewCodedVideoSequence: false, frameType: "key" }),
    ).toEqual([0]);
    expect(
      nBits(shownInter, {
        startsNewCodedVideoSequence: true,
        frameType: "delta",
      }),
    ).toEqual([1]);
    // Act / Assert: undefined は未指定として次の候補へ進む
    expect(
      nBits(keyUnit, {
        startsNewCodedVideoSequence: undefined,
        isKeyframe: undefined,
      }),
    ).toEqual([1]);
    expect(
      nBits(keyUnit, { isKeyframe: undefined }, { isKeyframe: false }),
    ).toEqual([0]);
  });
});
