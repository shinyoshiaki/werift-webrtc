import {
  appendRfc3550Padding,
  buildSendHeaderExtensions,
  createRtxPaddingPacket,
  ExtensionProfiles,
  fitsOneByteExtensionForm,
  fitsTwoByteExtensionForm,
  hasTwccReceiveTiming,
  isPaddingOnlyRtpPacket,
  mapForwardedHeaderExtensions,
  PacketResult,
  PacketStatus,
  RedEncoder,
  RTP_EXTENSION_URI,
  RtpContinuity,
  RtpHeader,
  RtpPacket,
  selectSendExtensionProfile,
  sendStreamNeedsTwoByteForm,
  serializeTransportWideCC,
  stampHopByHopExtensions,
  TransportWideSeqUnwrapper,
  TWCC_REFERENCE_TIME_MOD,
  TWCC_REFERENCE_TIME_UNIT_MS,
  TwccReferenceTimeUnwrapper,
} from "../../src";

// 送信側の RTP 部品（webrtc の RTCRtpSender から移したもの）の基本の約束を確かめる。
// 送信経路での組み合わせは packages/webrtc の tests/pbt/sender と tests/pbt/twcc で確かめている。
describe("rtp send path helpers", () => {
  test("RtpContinuity: ソース切替の後の最初のパケットは直前の出力の続き（seq + 1、timestamp + step）になる", () => {
    // Arrange: 入力 seq 100 / ts 1000 を送ったあと、別ソースへの切替を予約する
    const continuity = new RtpContinuity();
    const first = new RtpHeader({ sequenceNumber: 100, timestamp: 1000 });
    continuity.assign(first, 100, 1000);
    continuity.schedule(3000);

    // Act: 新しいソースの入力 seq 7 / ts 50 を送る
    const next = new RtpHeader({ sequenceNumber: 7, timestamp: 50 });
    const rewritten = continuity.assign(next, 7, 50);

    // Assert: 出力は 101 / 4000 に続き、切替が起きたことを返す
    expect(rewritten).toBe(true);
    expect([next.sequenceNumber, next.timestamp]).toEqual([101, 4000]);
    expect(continuity.sequenceNumber).toBe(101);
  });

  test("RedEncoder.serializedLengthWith: push した後の build と同じ長さを返し、encoder を変えない", () => {
    // Arrange: 冗長ブロックを 1 つ持つ encoder
    const encoder = new RedEncoder(1);
    encoder.push({ block: Buffer.alloc(30, 1), timestamp: 0, blockPT: 111 });
    const before = encoder.build().serialize().length;
    const next = { block: Buffer.alloc(40, 2), timestamp: 960, blockPT: 111 };

    // Act: 見積もってから実際に push して build する
    const estimated = encoder.serializedLengthWith(next);
    const unchanged = encoder.build().serialize().length;
    encoder.push(next);

    // Assert: 見積もりは実際の長さと一致し、見積もり自体は encoder を変えない
    expect(unchanged).toBe(before);
    expect(estimated).toBe(encoder.build().serialize().length);
  });

  test("buildSendHeaderExtensions / stampHopByHopExtensions: 転送元の TWCC 値は引き継がず、送信時に新しい TSN を書く", () => {
    // Arrange: MID と TWCC を交渉し、転送元パケットは古い TWCC 値を持つ
    const negotiated = [
      { id: 1, uri: RTP_EXTENSION_URI.sdesMid },
      { id: 3, uri: RTP_EXTENSION_URI.transportWideCC },
    ];
    const original = [{ id: 3, payload: serializeTransportWideCC(9999) }];
    const header = new RtpHeader({ extension: true });

    // Act: 送信用の拡張を組み立て、送信直前に hop-by-hop の値を書く
    header.extensions = buildSendHeaderExtensions(original, negotiated, {
      mid: "0",
    });
    const wideSeq = stampHopByHopExtensions(header, negotiated, {
      twccOn: true,
      allocateTransportWideSequence: () => ({ wire: 5, extended: 65541 }),
      ntpTimestamp: 0n,
    });

    // Assert: id 順に MID と TWCC が並び、TWCC は割り当てた 16-bit 値で、拡張番号を返す
    expect(header.extensions.map((e) => e.id)).toEqual([1, 3]);
    expect(header.extensions[1]!.payload.readUInt16BE(0)).toBe(5);
    expect(wideSeq).toBe(65541);
  });

  test("buildSendHeaderExtensions: 送信側の MID / RID は転送パケットの同じ ID の値で上書きされない", () => {
    // Arrange: MID 1 と RID 4 を交渉し、同じ ID に別の値を持つ転送パケット
    const negotiated = [
      { id: 1, uri: RTP_EXTENSION_URI.sdesMid },
      { id: 4, uri: RTP_EXTENSION_URI.sdesRTPStreamID },
    ];
    const original = [
      { id: 1, payload: Buffer.from("0") },
      { id: 4, payload: Buffer.from("low") },
    ];

    // Act: sender が MID だけを持つ場合と、RID も持つ場合で組み立てる
    const values = [{ mid: "7" }, { mid: "7", rtpStreamId: "high" }].map(
      (ids) =>
        buildSendHeaderExtensions(original, negotiated, ids).map((e) =>
          e.payload.toString(),
        ),
    );

    // Assert: sender が持つ値を必ず使い、持たない RID はパケットの値を残す
    expect(values).toEqual([
      ["7", "low"],
      ["7", "high"],
    ]);
  });

  test("mapForwardedHeaderExtensions: 上流の ID を URI で下流の ID に付け替え、上流の MID / RID / TWCC / abs-send-time は引き継がない", () => {
    // Arrange: 同じ URI の ID が上流と下流で入れ替わっている。上流の 9 は下流で未交渉、10 は上流でも未交渉
    const uri = RTP_EXTENSION_URI;
    const source = [
      { id: 1, uri: uri.audioLevelIndication },
      { id: 2, uri: uri.sdesMid },
      { id: 3, uri: uri.absSendTime },
      { id: 4, uri: uri.transportWideCC },
      { id: 5, uri: uri.sdesRTPStreamID },
      { id: 6, uri: uri.repairedRtpStreamId },
      { id: 9, uri: uri.videoOrientation },
      { id: 11, uri: uri.videoOrientation },
    ];
    const negotiated = [
      { id: 1, uri: uri.sdesMid },
      { id: 2, uri: uri.audioLevelIndication },
      { id: 9, uri: uri.dependencyDescriptor },
    ];
    const payload = (id: number) => Buffer.from([id]);
    const original = [1, 2, 3, 4, 5, 6, 9, 10, 11].map((id) => ({
      id,
      payload: payload(id),
    }));

    // Act: 未交渉の要素を落とす場合と残す場合で付け替える
    const dropped = mapForwardedHeaderExtensions(
      original,
      negotiated,
      source,
      false,
    );
    const kept = mapForwardedHeaderExtensions(
      original,
      negotiated,
      source,
      true,
    );

    // Assert: audio-level だけが下流の ID 2 になり、未交渉の 9 / 10 / 11 は落とす
    expect(dropped).toEqual({
      extensions: [{ id: 2, payload: payload(1) }],
      notNegotiated: 3,
      idCollision: 0,
    });
    // Assert: 残す場合は元の ID のまま。下流が別の URI に使う 9 だけ落とす
    expect(kept).toEqual({
      extensions: [
        { id: 2, payload: payload(1) },
        { id: 10, payload: payload(10) },
        { id: 11, payload: payload(11) },
      ],
      notNegotiated: 0,
      idCollision: 1,
    });
  });

  test("mapForwardedHeaderExtensions: 対応を渡さなくても repaired RID は引き継がず、MID / RID は残す", () => {
    // Arrange: MID / RID / repaired RID を交渉した下流に、RTX から復元したパケットの要素を渡す
    const negotiated = [
      { id: 1, uri: RTP_EXTENSION_URI.sdesMid },
      { id: 2, uri: RTP_EXTENSION_URI.sdesRTPStreamID },
      { id: 3, uri: RTP_EXTENSION_URI.repairedRtpStreamId },
    ];
    const original = [1, 2, 3].map((id) => ({ id, payload: Buffer.from("a") }));

    for (const keepUnnegotiated of [false, true]) {
      // Act
      const mapped = mapForwardedHeaderExtensions(
        original,
        negotiated,
        undefined,
        keepUnnegotiated,
      );

      // Assert: repaired RID だけが除かれ、落とした数には入らない
      expect(mapped).toEqual({
        extensions: original.slice(0, 2),
        notNegotiated: 0,
        idCollision: 0,
      });
    }
  });

  test("mapForwardedHeaderExtensions: 上流の対応がなければ ID を下流の ID として読み、TWCC / abs-send-time だけを除く", () => {
    // Arrange: MID 1 / TWCC 3 / audio-level 5 を交渉した下流
    const uri = RTP_EXTENSION_URI;
    const negotiated = [
      { id: 1, uri: uri.sdesMid },
      { id: 3, uri: uri.transportWideCC },
      { id: 5, uri: uri.audioLevelIndication },
    ];
    const original = [1, 3, 5, 8].map((id) => ({
      id,
      payload: Buffer.from([id]),
    }));

    // Act: 未交渉の要素を落とす場合と残す場合で読む
    const [dropped, kept] = [false, true].map((keep) =>
      mapForwardedHeaderExtensions(original, negotiated, undefined, keep),
    );

    // Assert: 交渉した ID は残り、未交渉の 8 だけが設定で変わる
    expect(dropped!.extensions.map((e) => e.id)).toEqual([1, 5]);
    expect(dropped!.notNegotiated).toBe(1);
    expect(kept!.extensions.map((e) => e.id)).toEqual([1, 5, 8]);
    expect(kept!.notNegotiated + kept!.idCollision).toBe(0);
  });

  test("selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)", () => {
    // Arrange: 交渉した extension の組と、そのストリームの MID / RID
    const { OneByte, TwoByte } = ExtensionProfiles;
    const mid = (id: number) => ({ id, uri: RTP_EXTENSION_URI.sdesMid });
    const level = (id: number) => ({
      id,
      uri: RTP_EXTENSION_URI.audioLevelIndication,
    });
    const rid = { id: 4, uri: RTP_EXTENSION_URI.sdesRTPStreamID };
    const small = [{ id: 1, payload: Buffer.from("0") }];

    // Act: ストリームが two-byte かを決める
    const streams = {
      allWithin14: sendStreamNeedsTwoByteForm([mid(1), level(14)], {
        mid: "0",
      }),
      id15NotOnThisPacket: sendStreamNeedsTwoByteForm([mid(1), level(15)], {
        mid: "0",
      }),
      ridOf17Octets: sendStreamNeedsTwoByteForm([mid(1), rid], {
        mid: "0",
        rtpStreamId: "r".repeat(17),
      }),
      midOf16Octets: sendStreamNeedsTwoByteForm([mid(1)], {
        mid: "m".repeat(16),
      }),
    };

    // Assert: ID 15 以上 (このパケットに載らなくても) か 17 octet 以上の SDES を交渉したストリームだけが two-byte
    expect(streams).toEqual({
      allWithin14: false,
      id15NotOnThisPacket: true,
      ridOf17Octets: true,
      midOf16Octets: false,
    });
    // Assert: パケットの profile はストリームの形に揃え、入らない要素があればそのパケットは two-byte
    expect(selectSendExtensionProfile(OneByte, small, false)).toBe(OneByte);
    expect(selectSendExtensionProfile(TwoByte, small, false)).toBe(OneByte);
    expect(selectSendExtensionProfile(OneByte, small, true)).toBe(TwoByte);
    // Assert: two-byte の appbits は one-byte に収まる要素でも落とさず、two-byte のまま保つ
    expect(selectSendExtensionProfile(0x1003, [], false)).toBe(0x1003);
    expect(selectSendExtensionProfile(0x1003, small, true)).toBe(0x1003);
    // Assert: 収まらない要素のパケットは two-byte を選べる。RTCRtpSender は
    // extmap-allow-mixed 未交渉なら収まらない転送要素を省き、この選択で混在させない
    expect(
      selectSendExtensionProfile(
        OneByte,
        [{ id: 2, payload: Buffer.alloc(17) }],
        false,
      ),
    ).toBe(TwoByte);
    expect(
      selectSendExtensionProfile(
        0x1003,
        [{ id: 2, payload: Buffer.alloc(17) }],
        false,
      ),
    ).toBe(0x1003);
    expect(
      selectSendExtensionProfile(
        OneByte,
        [{ id: 2, payload: Buffer.alloc(0) }],
        false,
      ),
    ).toBe(TwoByte);
    // Assert: RFC 8285 以外の profile (RFC 3550 の汎用拡張) は変えない
    expect(selectSendExtensionProfile(0x0001, small, true)).toBe(0x0001);
  });

  test("fitsOneByteExtensionForm / fitsTwoByteExtensionForm は RFC 8285 の ID と長さの境界で判定する", () => {
    // Arrange: ID と長さの境界の要素
    const element = (id: number, length: number) => ({
      id,
      payload: Buffer.alloc(length),
    });
    const cases = [
      element(0, 1),
      element(1, 0),
      element(1, 1),
      element(14, 16),
      element(14, 17),
      element(15, 1),
      element(255, 255),
      element(255, 256),
      element(256, 1),
    ];

    // Act: 各要素が one-byte / two-byte に入るかを判定する
    const fits = cases.map((e) => [
      fitsOneByteExtensionForm(e),
      fitsTwoByteExtensionForm(e),
    ]);

    // Assert: one-byte は ID 1-14・1-16 octet、two-byte は ID 1-255・0-255 octet
    expect(fits).toEqual([
      [false, false],
      [false, true],
      [true, true],
      [true, true],
      [false, true],
      [false, true],
      [false, true],
      [false, false],
      [false, false],
    ]);
  });

  test("createRtxPaddingPacket / appendRfc3550Padding: RTX の padding-only パケットになり、末尾に padding 長が入る", () => {
    // Arrange / Act: 200 byte の padding-only パケットと、空 payload への padding
    const packet = createRtxPaddingPacket({
      paddingSize: 200,
      timestamp: 1234,
      payloadType: 97,
      ssrc: 0x1234,
    });
    const padded = appendRfc3550Padding(Buffer.alloc(0), 200);

    // Assert: padding-only と判定され、RTX の PT / SSRC を持ち、padding の最終 octet が長さ
    expect(isPaddingOnlyRtpPacket(packet)).toBe(true);
    expect([packet.header.payloadType, packet.header.ssrc]).toEqual([
      97, 0x1234,
    ]);
    expect(padded).toHaveLength(200);
    expect(padded[199]).toBe(200);
    expect(() => appendRfc3550Padding(Buffer.alloc(0), 256)).toThrow();
    expect(RtpPacket.deSerialize(packet.serialize()).header.padding).toBe(true);
  });

  test("TwccReferenceTimeUnwrapper: 24-bit の周回をまたいでも時刻は連続して進む", () => {
    // Arrange: 周回直前の reference_time
    const unwrapper = new TwccReferenceTimeUnwrapper();
    const beforeWrap = unwrapper.unwrapBaseMs(TWCC_REFERENCE_TIME_MOD - 1);

    // Act: 周回後の 0
    const afterWrap = unwrapper.unwrapBaseMs(0);

    // Assert: 64 ms だけ進む（約 12 日戻らない）
    expect(afterWrap - beforeWrap).toBe(TWCC_REFERENCE_TIME_UNIT_MS);
  });

  test("hasTwccReceiveTiming: ReceivedWithoutDelta は受信だが時刻サンプルにしない", () => {
    // Arrange: delta なしの受信と、時刻 0 の small delta
    const withoutDelta = new PacketResult({
      received: true,
      status: PacketStatus.TypeTCCPacketReceivedWithoutDelta,
      receivedAtMs: 0,
    });
    const smallDelta = new PacketResult({
      received: true,
      status: PacketStatus.TypeTCCPacketReceivedSmallDelta,
      receivedAtMs: 0,
    });

    // Act / Assert: 時刻 0 でも small delta はサンプル、delta なしはサンプルではない
    expect(hasTwccReceiveTiming(withoutDelta)).toBe(false);
    expect(hasTwccReceiveTiming(smallDelta)).toBe(true);
  });

  test("TransportWideSeqUnwrapper: 送信時の拡張番号はそのまま保ち、基準は前にしか進まない", () => {
    // Arrange
    const unwrapper = new TransportWideSeqUnwrapper();

    // Act: 周回をまたいで順序外に記録する
    const values = [65535, 65537, 65536].map((s) => unwrapper.advanceSent(s));

    // Assert: 値は入力どおりで、最新は最大の 65537
    expect(values).toEqual([65535, 65537, 65536]);
    expect(unwrapper.last).toBe(65537);
  });
});
