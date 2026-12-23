import {
  type ExtensionProfile,
  ExtensionProfiles,
  isPaddingOnlyRtpPacket,
  isTwoByteExtensionProfile,
  RtpHeader,
  RtpPacket,
} from "../../src/rtp/rtp";
import { load } from "../utils";
import {
  createPaddingOnlyRtpPacket,
  createRtpWithInvalidPadding,
} from "./rtpTestUtils";

describe("packet", () => {
  test("basic", () => {
    const raw = Buffer.from([
      0x90, 0xe0, 0x69, 0x8f, 0xd9, 0xc2, 0x93, 0xda, 0x1c, 0x64, 0x27, 0x82,
      0x00, 0x01, 0x00, 0x01, 0xff, 0xff, 0xff, 0xff, 0x98, 0x36, 0xbe, 0x88,
      0x9e,
    ]);

    const parsed = RtpPacket.deSerialize(raw);
    expect(parsed.header.version).toBe(2);
    expect(parsed.header.padding).toBe(false);
    expect(parsed.header.extension).toBe(true);
    expect(parsed.header.csrc.length).toBe(0);
    expect(parsed.header.marker).toBe(true);
    expect(parsed.header.sequenceNumber).toBe(27023);
    expect(parsed.header.timestamp).toBe(3653407706);
    expect(parsed.header.ssrc).toBe(476325762);
    expect(parsed.header.extensionProfile).toBe(1);
    expect(parsed.header.extensionLength).toBe(4);
    expect(parsed.header.extensions).toEqual([
      { id: 0, payload: Buffer.from([0xff, 0xff, 0xff, 0xff]) },
    ]);
    expect(parsed.header.payloadOffset).toBe(20);
    expect(parsed.header.payloadType).toBe(96);

    expect(parsed.header.serializeSize).toBe(20);
    expect(parsed.serializeSize).toBe(raw.length);
    const serialized = parsed.serialize();
    expect(serialized).toEqual(raw);
  });

  test("TestRFC8285OneByteExtension", () => {
    const raw = Buffer.from([
      0x90, 0xe0, 0x69, 0x8f, 0xd9, 0xc2, 0x93, 0xda, 0x1c, 0x64, 0x27, 0x82,
      0xbe, 0xde, 0x00, 0x01, 0x50, 0xaa, 0x00, 0x00, 0x98, 0x36, 0xbe, 0x88,
      0x9e,
    ]);
    const p = RtpPacket.deSerialize(raw);
    expect(p.header.extension).toBe(true);
    expect(p.header.extensionProfile).toBe(0xbede);
    expect(p.header.extensions).toEqual([
      { id: 5, payload: Buffer.from([0xaa]) },
    ]);
  });

  test("TestRFC8285OneByteTwoExtensionOfTwoBytes", () => {
    const raw = Buffer.from([
      0x90, 0xe0, 0x69, 0x8f, 0xd9, 0xc2, 0x93, 0xda, 0x1c, 0x64, 0x27, 0x82,
      0xbe, 0xde, 0x00, 0x01, 0x10, 0xaa, 0x20, 0xbb, 0x98, 0x36, 0xbe, 0x88,
      0x9e,
    ]);

    const p = RtpPacket.deSerialize(raw);
    expect(p.header.extensionProfile).toBe(0xbede);
    expect(p.header.extensions).toEqual([
      { id: 1, payload: Buffer.from([0xaa]) },
      { id: 2, payload: Buffer.from([0xbb]) },
    ]);
  });

  test("dtmf", () => {
    const data = load("rtp_dtmf.bin");
    const p = RtpPacket.deSerialize(data);
    const h = p.header;
    expect(h.version).toBe(2);
    expect(h.marker).toBe(true);
    expect(h.payloadType).toBe(101);
    expect(h.sequenceNumber).toBe(24152);
    expect(h.timestamp).toBe(4021352124);
    expect(h.csrc).toEqual([]);
    expect(h.extensions).toEqual([]);
    expect(p.payload.length).toBe(4);
    expect(p.serialize()).toEqual(data);
  });

  test("test_no_ssrc", () => {
    const data = load("rtp.bin");
    const p = RtpPacket.deSerialize(data);
    const h = p.header;
    expect(h.version).toBe(2);
    expect(h.marker).toBe(false);
    expect(h.payloadType).toBe(0);
    expect(h.sequenceNumber).toBe(15743);
    expect(h.timestamp).toBe(3937035252);
    expect(h.csrc).toEqual([]);
    expect(h.extensions).toEqual([]);
    expect(p.payload.length).toBe(160);
    expect(p.serialize()).toEqual(data);
  });

  test("test_padding_only_with_header_extensions", () => {
    const data = load("rtp_only_padding_with_header_extensions.bin");
    const p = RtpPacket.deSerialize(data);
    const h = p.header;
    expect(h.version).toBe(2);
    expect(h.marker).toBe(false);
    expect(h.payloadType).toBe(98);
    expect(h.sequenceNumber).toBe(22138);
    expect(h.timestamp).toBe(3171065731);
    expect(h.csrc).toEqual([]);
    const payload = Buffer.alloc(3);
    payload.writeUIntBE(15846540, 0, 3);
    expect(h.extensions).toEqual([{ id: 2, payload }]);
    expect(h.padding).toBe(true);
    expect(h.paddingSize).toBe(224);
    expect(p.payload.length).toBe(0);
    expect(p.serializeSize).toBe(data.length);
    expect(p.serialize()).toEqual(data);
  });

  test("test_with_csrc", () => {
    const data = load("rtp_with_csrc.bin");
    const p = RtpPacket.deSerialize(data);
    const h = p.header;
    expect(h.version).toBe(2);
    expect(h.marker).toBe(false);
    expect(h.payloadType).toBe(0);
    expect(h.sequenceNumber).toBe(16082);
    expect(h.timestamp).toBe(144);
    expect(h.csrc).toEqual([2882400001, 3735928559]);
    expect(p.header.extensions).toEqual([]);
    expect(p.payload.length).toBe(160);
    const buf = p.serialize();
    expect(buf).toEqual(data);
  });

  test("serialize_deserialize", () => {
    const packet = new RtpPacket(
      new RtpHeader({
        csrc: [],
        csrcLength: 0,
        extension: true,
        extensionProfile: ExtensionProfiles.OneByte,
        extensions: [
          { id: 1, payload: Buffer.from([48]) },
          { id: 2, payload: Buffer.from([40, 1, 222]) },
          { id: 10, payload: Buffer.from([128]) },
        ],
        marker: false,
        padding: false,
        paddingSize: 0,
        payloadType: 109,
        sequenceNumber: 15546,
        ssrc: 2882400001,
        timestamp: 144,
        version: 2,
      }),
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
    const buf = packet.serialize();
    const parsed = RtpPacket.deSerialize(buf);
    const buf2 = parsed.serialize();
    expect(buf2).toEqual(buf);
  });
});

describe("RTP padding-only / malformed padding", () => {
  test("padding-only without extensions roundtrips as empty payload", () => {
    // Arrange: 正規形の padding-only（メディア octet なし）
    const original = createPaddingOnlyRtpPacket({ paddingSize: 16 });

    // Act: serialize してから deSerialize する
    const parsed = RtpPacket.deSerialize(original.serialize());

    // Assert: 受信後は payload が空で paddingSize が残る
    expect(parsed.payload.length).toBe(0);
    expect(parsed.header.padding).toBe(true);
    expect(parsed.header.paddingSize).toBe(16);
    expect(parsed.serializeSize).toBe(original.serialize().length);
    expect(isPaddingOnlyRtpPacket(parsed)).toBe(true);
    expect(parsed.serialize()).toEqual(original.serialize());
  });

  test("padding-only with one-byte header extension roundtrips", () => {
    // Arrange: TWCC 相当の 2 バイト拡張付き probe
    const original = createPaddingOnlyRtpPacket({
      paddingSize: 224,
      extensions: [{ id: 3, payload: Buffer.from([0x00, 0x2a]) }],
    });

    // Act
    const parsed = RtpPacket.deSerialize(original.serialize());

    // Assert
    expect(parsed.payload.length).toBe(0);
    expect(parsed.header.paddingSize).toBe(224);
    expect(parsed.header.extensions[0]?.payload).toEqual(
      Buffer.from([0x00, 0x2a]),
    );
    expect(isPaddingOnlyRtpPacket(parsed)).toBe(true);
  });

  test("RtpHeader.deSerialize can skip padding validation for SRTP ciphertext", () => {
    // Arrange: P=1・paddingSize=0。SRTP 事前解析では末尾がまだ暗号文
    const buf = createRtpWithInvalidPadding(0);

    // Act: 検証を外してヘッダだけ読む
    const header = RtpHeader.deSerialize(buf, { validatePadding: false });

    // Assert: 通常解析は拒否するが、事前解析はヘッダを返せる
    expect(header.padding).toBe(true);
    expect(header.paddingSize).toBe(0);
    expect(() => RtpHeader.deSerialize(buf)).toThrow(
      /invalid RTP padding size/,
    );
  });

  test("one-byte header extension of length 0 cannot be serialized", () => {
    // Arrange: RFC 8285 one-byte は 1 オクテット未満不可
    const packet = new RtpPacket(
      new RtpHeader({
        extension: true,
        extensionProfile: ExtensionProfiles.OneByte,
        extensions: [{ id: 1, payload: Buffer.alloc(0) }],
        payloadType: 96,
      }),
      Buffer.from([1]),
    );

    // Act / Assert
    expect(() => packet.serialize()).toThrow(/one-byte header extension/);
  });

  test("two-byte header の appbits (0x1001) も two-byte として読み書きする", () => {
    // Arrange: appbits 1 の two-byte profile で ID 200 と長さ 0 の extension を持つパケット
    const extensions = [
      { id: 200, payload: Buffer.from([1, 2, 3]) },
      { id: 3, payload: Buffer.alloc(0) },
    ];
    const packet = new RtpPacket(
      new RtpHeader({
        extension: true,
        // 受信した profile はそのまま入る (型は代表値の union なので広げて渡す)
        extensionProfile: 0x1001 as ExtensionProfile,
        extensions,
        payloadType: 96,
      }),
      Buffer.from([9]),
    );

    // Act: 書いてから読み戻す
    const bytes = packet.serialize();
    const parsed = RtpPacket.deSerialize(bytes);

    // Assert: profile と extension (ID 200、長さ 0 を含む) がそのまま戻り、長さの計算とも一致する
    expect(isTwoByteExtensionProfile(0x1001)).toBe(true);
    expect(isTwoByteExtensionProfile(0x1010)).toBe(false);
    expect(bytes.length).toBe(packet.serializeSize);
    expect(parsed.header.extensionProfile).toBe(0x1001);
    expect(parsed.header.extensions).toEqual(extensions);
    expect(parsed.payload).toEqual(Buffer.from([9]));
  });

  test("汎用 profile で拡張ブロックが空のヘッダーは長さ 0 の拡張として書き、読み戻せる", () => {
    // Arrange: 汎用 profile 0xabcd で extension ビットだけが立ち、ブロックのないパケット
    const packet = new RtpPacket(
      new RtpHeader({
        extension: true,
        extensionProfile: 0xabcd as ExtensionProfile,
        extensions: [],
        payloadType: 96,
      }),
      Buffer.from([9]),
    );

    // Act: 書いてから読み戻す
    const bytes = packet.serialize();
    const parsed = RtpPacket.deSerialize(bytes);

    // Assert: 4 octet の拡張ヘッダー (長さ 0) だけを書き、長さの計算とも一致する
    expect(bytes.length).toBe(packet.serializeSize);
    expect(bytes.length).toBe(12 + 4 + 1);
    expect(bytes.readUInt16BE(14)).toBe(0);
    // Assert: profile と payload が戻り、中身のある要素は増えない
    expect(parsed.header.extensionProfile).toBe(0xabcd);
    expect(parsed.header.extensions.every((e) => e.payload.length === 0)).toBe(
      true,
    );
    expect(parsed.payload).toEqual(Buffer.from([9]));
  });

  test.each([
    { name: "ID 15", id: 15, length: 1 },
    { name: "ID 0", id: 0, length: 1 },
    { name: "17 octet", id: 1, length: 17 },
  ])(
    "one-byte header に入らない ID や長さは書かずに例外にする ($name)",
    ({ id, length }) => {
      // Arrange: one-byte profile に入らない extension を持つパケット
      const packet = new RtpPacket(
        new RtpHeader({
          extension: true,
          extensionProfile: ExtensionProfiles.OneByte,
          extensions: [{ id, payload: Buffer.alloc(length, 1) }],
          payloadType: 96,
        }),
        Buffer.from([1]),
      );

      // Act / Assert: 別の ID や長さに化けたバイト列を返さず、例外にする
      expect(() => packet.serialize()).toThrow(
        `RTP one-byte header extension cannot carry id ${id} with ${length} octets`,
      );
    },
  );

  test.each([
    { name: "ID 256", id: 256, length: 1 },
    { name: "ID 0", id: 0, length: 1 },
    { name: "256 octet", id: 1, length: 256 },
  ])(
    "two-byte header に入らない ID や長さは書かずに例外にする ($name)",
    ({ id, length }) => {
      // Arrange: two-byte profile に入らない extension を持つパケット
      const packet = new RtpPacket(
        new RtpHeader({
          extension: true,
          extensionProfile: ExtensionProfiles.TwoByte,
          extensions: [{ id, payload: Buffer.alloc(length, 1) }],
          payloadType: 96,
        }),
        Buffer.from([1]),
      );

      // Act / Assert: 例外にする
      expect(() => packet.serialize()).toThrow(
        `RTP two-byte header extension cannot carry id ${id} with ${length} octets`,
      );
    },
  );

  test.each([
    { name: "先頭の ID 0", block: [0x01, 0xaa, 0xbb, 0x00], kept: [] },
    {
      name: "要素の後の ID 0",
      block: [0x10, 0x07, 0x01, 0xaa, 0xbb, 0x20, 0x08, 0x00],
      kept: [{ id: 1, payload: Buffer.from([7]) }],
    },
    {
      name: "ID 0 の長さがブロックを超える",
      block: [0x10, 0x07, 0x0f, 0xaa],
      kept: [{ id: 1, payload: Buffer.from([7]) }],
    },
    {
      name: "ID 15",
      block: [0x10, 0x07, 0xf0, 0xaa, 0x20, 0x08, 0x00, 0x00],
      kept: [{ id: 1, payload: Buffer.from([7]) }],
    },
  ])(
    "one-byte の ID 15 と、長さフィールドが 0 でない ID 0 の要素で拡張ブロックの解析を終え、payload はブロックの後から読む ($name)",
    ({ block, kept }) => {
      // Arrange: その要素を含む one-byte 拡張ブロックの後に payload を置いた受信バイト列
      const raw = Buffer.alloc(16);
      raw[0] = 0x90;
      raw.writeUInt16BE(ExtensionProfiles.OneByte, 12);
      raw.writeUInt16BE(block.length / 4, 14);
      const received = Buffer.concat([
        raw,
        Buffer.from(block),
        Buffer.from("payload"),
      ]);

      // Act: 読んで、そのまま書き直して読み戻す (受信パケットを serialize して転送する経路)
      const parsed = RtpPacket.deSerialize(received);
      const again = RtpPacket.deSerialize(parsed.serialize());

      // Assert: その要素より前だけが残り、payload は拡張ブロックの直後から始まる
      for (const { header, payload } of [parsed, again]) {
        expect(header.extensions).toEqual(kept);
        expect(payload.toString()).toBe("payload");
      }
    },
  );

  /** Arrange: RTP 固定ヘッダ（V=2, X=1）+ 1 word の拡張ヘッダ領域。 */
  const withExtension = (profile: number, ext: number[], total = 20) => {
    const buf = Buffer.alloc(total);
    buf[0] = 0x90;
    buf.writeUInt16BE(profile, 12);
    buf.writeUInt16BE(1, 14);
    Buffer.from(ext).copy(buf, 16);
    return buf;
  };

  test.each([
    {
      name: "P=1 で末尾 length octet が 0",
      bytes: () => createRtpWithInvalidPadding(0),
      error: /invalid RTP padding size/,
    },
    {
      name: "paddingSize 5 が残り 1 バイトを超える",
      bytes: () => createRtpWithInvalidPadding(5, 1),
      error: /invalid RTP padding size/,
    },
    {
      name: "12 バイトの固定ヘッダ未満",
      bytes: () => Buffer.from([0x80, ...Array(10).fill(0)]),
      error: /too short/,
    },
    { name: "空バッファ", bytes: () => Buffer.alloc(0), error: /too short/ },
    {
      name: "X=1 だが拡張ヘッダが無い",
      bytes: () => Buffer.from([0x90, ...Array(11).fill(0)]),
      error: /too short/,
    },
    {
      name: "宣言した拡張領域（1 word）が残り 2 バイトより長い",
      bytes: () => withExtension(ExtensionProfiles.OneByte, [], 18),
      error: /too short/,
    },
    {
      name: "one-byte 拡張の payload（4 バイト）が拡張領域を超える",
      bytes: () => withExtension(ExtensionProfiles.OneByte, [0x13]),
      error: /header extension truncated/,
    },
    {
      name: "two-byte 拡張の payload（3 バイト）が拡張領域を超える",
      bytes: () => withExtension(ExtensionProfiles.TwoByte, [0x01, 0x03]),
      error: /header extension truncated/,
    },
  ])("不正な RTP を拒否する: $name", ({ bytes, error }) => {
    // Arrange
    const buf = bytes();

    // Act / Assert: TypeError / RangeError ではなく、理由を示すエラーで失敗する
    expect(() => RtpHeader.deSerialize(buf)).toThrow(error);
    expect(() => RtpPacket.deSerialize(buf)).toThrow(error);
  });
});
