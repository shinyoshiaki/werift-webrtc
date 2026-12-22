import { setTimeout } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  GenericNack,
  MediaStreamTrack,
  RtcpTransportLayerFeedback,
  type RtpHeader,
  RtpReceivePacketType,
  unwrapRtx,
} from "../../src";
import { RTCRtpSender } from "../../src/media/rtpSender";
import {
  createAudioCodec,
  createConnectedRtpSender,
  createRtxCodec,
  sentRtpHeaders,
} from "../fixture";
import {
  MEET_VIDEO_RTX_SSRC,
  MEET_VIDEO_SSRC,
  meetExtmapIds,
} from "../issue/googleMeetInterop.fixture";
import {
  answerMeetShapedOffer,
  connectAudioVideo,
  ext,
  URI,
} from "../issue/googleMeetInterop.helpers";
import { waitUntil } from "../utils";
import {
  connectUpstream,
  packetWith as packet,
  redAudioCodecs,
  redPayload,
  type UpstreamLine,
} from "./headerExtensionForwarding.helpers";

/**
 * Forwarding between two connections that negotiated different header
 * extension IDs (SFU). The upstream uses the Meet-shaped IDs: mid 4,
 * transport-cc 3, abs-send-time 2, video-orientation 13.
 */

/** 下流の交渉: MID と video-orientation の ID を上流と入れ替え、TWCC を上流の abs-send-time の ID に置く。 */
const downstreamVideo = [
  ext(URI.videoOrientation, 4),
  ext(URI.transportWideCC, 2),
  ext(URI.sdesMid, 13),
];
const downstream = {
  codecs: [createAudioCodec()],
  muxId: "7",
  headerExtensions: downstreamVideo,
};
const upstream = Object.entries(meetExtmapIds.video).map(([uri, id]) => ({
  id,
  uri,
}));

/** 上流の全拡張: abs-send-time 2、TWCC 3、MID 4 ("1")、video-orientation 13、上流でも未交渉の 9。 */
const upstreamElements = () => [
  { id: 2, payload: Buffer.from([1, 2, 3]) },
  { id: 3, payload: Buffer.from([0x99, 0x99]) },
  { id: 4, payload: Buffer.from("1") },
  { id: 9, payload: Buffer.from([9]) },
  { id: 13, payload: Buffer.from([5]) },
];
/** 受信側から届いた Generic NACK を sender に渡す。 */
const nack = (sender: RTCRtpSender, lost: number[]) =>
  sender.handleRtcpPacket(
    new RtcpTransportLayerFeedback({
      feedback: new GenericNack({
        lost,
        senderSsrc: 1,
        mediaSourceSsrc: sender.ssrc,
      }),
    }),
  );
const elementsOf = (header: RtpHeader) =>
  Object.fromEntries(header.extensions.map((e) => [e.id, e.payload]));

describe("media/header extension forwarding", () => {
  test("受信 track を replaceTrack すると、上流の拡張を下流の ID に付け替え、MID は下流の値で届く (RTX で復元したパケットも同じ)", async () => {
    // Arrange: Meet 形状の上流から受けた video track を、ID の割り当てが違う下流の実接続へ渡す
    const meet = await answerMeetShapedOffer();
    const { pc1, pc2, transceivers, received } = await connectAudioVideo(
      { headerExtensions: { video: downstreamVideo } },
      { headerExtensions: { video: downstreamVideo } },
    );
    try {
      const track = meet.pc.getTransceivers()[1]!.receiver.track;
      await transceivers.video.sender.replaceTrack(track);
      const video = () => received.filter((r) => r.kind === "video");

      // Act: 上流の ID で拡張を付けた media と、RTX の再送を流す
      meet.inject({
        ssrc: MEET_VIDEO_SSRC,
        payloadType: 96,
        sequenceNumber: 20,
        extensions: upstreamElements(),
      });
      meet.inject({
        ssrc: MEET_VIDEO_RTX_SSRC,
        payloadType: 97,
        sequenceNumber: 700,
        extensions: upstreamElements(),
        payload: Buffer.from([0, 21, 1, 2]),
      });
      await waitUntil(() => video().length >= 2, "video was not forwarded");

      // Assert: 上流は両方のパケットを拡張つきで受け取り、2 つ目は RTX からの復元
      expect(meet.received.map((r) => r.info?.type)).toEqual([
        RtpReceivePacketType.media,
        RtpReceivePacketType.retransmission,
      ]);
      for (const { header, extensions } of video()) {
        // Assert: 下流の受信側は URI どおりに読め、MID は下流の m-line のもの
        expect(extensions?.[URI.videoOrientation]).toEqual(
          meet.received[0]!.extensions?.[URI.videoOrientation],
        );
        expect(extensions?.[URI.sdesMid]).toBe(transceivers.video.mid);
        // Assert: ワイヤ上には下流が交渉した ID だけが載る
        expect(header.extensions.map((e) => e.id)).toEqual([2, 4, 13]);
        expect(elementsOf(header)[4]).toEqual(Buffer.from([5]));
        expect(elementsOf(header)[2]).not.toEqual(Buffer.from([0x99, 0x99]));
      }
    } finally {
      await Promise.all([meet.pc.close(), pc1.close(), pc2.close()]);
    }
  });

  test("onReceiveRtp の info.headerExtensions は受信した接続の ID と URI の対応で、交渉が変わっても配信済みの対応は変わらない", async () => {
    // Arrange: Meet 形状の offer に answer した接続
    const { pc, received, inject } = await answerMeetShapedOffer();
    inject({ ssrc: MEET_VIDEO_SSRC, payloadType: 96, sequenceNumber: 1 });
    const delivered = received[0]!.info!.headerExtensions!;
    const before = structuredClone(delivered);

    // Act: 対応に新しい URI が加わった後、次のパケットを受ける
    const transceiver = pc.getTransceivers()[1]!;
    pc["router"].registerRtpReceiverBySsrc(transceiver, {
      codecs: transceiver.codecs,
      encodings: [],
      headerExtensions: [ext(URI.dependencyDescriptor, 10)],
    });
    inject({ ssrc: MEET_VIDEO_SSRC, payloadType: 96, sequenceNumber: 2 });

    // Assert: 1 つ目は当時の対応のまま、2 つ目は新しい URI を含む
    expect(delivered).toEqual(before);
    expect(delivered).toContainEqual({ id: 13, uri: URI.videoOrientation });
    expect(received[1]!.info!.headerExtensions).toEqual(
      expect.arrayContaining([
        ...before,
        { id: 10, uri: URI.dependencyDescriptor },
      ]),
    );
    await pc.close();
  });

  test("sendRtp に sourceHeaderExtensions を渡すと上流の ID として読み、省略すると下流の ID として読む。どちらも MID は下流の値", async () => {
    // Arrange: 下流の sender
    const { sender, sendRtp } = createConnectedRtpSender();
    sender.prepareSend(downstream);

    // Act: 同じパケットを、上流の対応ありとなしで送る
    await sender.sendRtp(packet(1, upstreamElements()), {
      sourceHeaderExtensions: upstream,
    });
    await sender.sendRtp(packet(2, upstreamElements()));

    // Assert: 対応ありは video-orientation (上流 13) を下流の 4 に付け替える
    const [mapped, unmapped] = sentRtpHeaders(sendRtp).map(elementsOf);
    expect(Object.keys(mapped!)).toEqual(["2", "4", "13"]);
    expect(mapped![4]).toEqual(Buffer.from([5]));
    // Assert: 対応なしは ID 4 をそのまま下流の video-orientation とみなす
    expect(Object.keys(unmapped!)).toEqual(["2", "4", "13"]);
    expect(unmapped![4]).toEqual(Buffer.from("1"));
    // Assert: ID 13 は下流の MID なので、どちらもパケットの値では上書きされない
    expect([mapped![13], unmapped![13]]).toEqual([
      Buffer.from("7"),
      Buffer.from("7"),
    ]);
    sender.stop();
  });

  test("DTLS 接続前に pendingRtp に入れたパケットも、渡した対応で付け替えて送る", async () => {
    // Arrange: 接続前の sender に、上流の対応つきでパケットを入れる
    const { sender: connected, dtls, sendRtp } = createConnectedRtpSender();
    connected.stop();
    dtls.state = "new";
    const sender = new RTCRtpSender("audio", { pendingRtp: true });
    sender.setDtlsTransport(dtls);
    sender.prepareSend(downstream);
    const sent = sender.sendRtp(packet(1, upstreamElements()), {
      sourceHeaderExtensions: upstream,
    });
    expect(sendRtp).not.toHaveBeenCalled();

    // Act: DTLS が接続する
    dtls["setState"]("connected");
    await sent;

    // Assert: 待っていたパケットが下流の ID で送られる
    const [header] = sentRtpHeaders(sendRtp);
    expect(elementsOf(header!)[4]).toEqual(Buffer.from([5]));
    expect(elementsOf(header!)[13]).toEqual(Buffer.from("7"));
    sender.stop();
  });

  test("passthrough は未交渉の要素を元の ID で残し、下流が使う ID と重なるものだけ落とす。交渉済みの要素は standard と同じ", async () => {
    // Arrange: 上流の 2 と 9 が未交渉の独自データで、2 は下流の TWCC と重なる
    const source = [{ id: 13, uri: URI.videoOrientation }];
    const elements = () => [
      { id: 2, payload: Buffer.from([2]) },
      { id: 9, payload: Buffer.from([9]) },
      { id: 13, payload: Buffer.from([5]) },
    ];
    const run = async (mode: "standard" | "passthrough") => {
      const { sender, sendRtp } = createConnectedRtpSender({
        rtpHeaderExtensionMode: mode,
      });
      sender.prepareSend(downstream);
      await sender.sendRtp(packet(1, elements()), {
        sourceHeaderExtensions: source,
      });
      sender.stop();
      return {
        sent: elementsOf(sentRtpHeaders(sendRtp)[0]!),
        dropped: sender.getDroppedHeaderExtensionStats(),
      };
    };

    // Act: 両モードで送る
    const standard = await run("standard");
    const passthrough = await run("passthrough");

    // Assert: 独自データの 9 は passthrough だけが残す
    expect(Object.keys(standard.sent)).toEqual(["2", "4", "13"]);
    expect(Object.keys(passthrough.sent)).toEqual(["2", "4", "9", "13"]);
    expect(passthrough.sent[9]).toEqual(Buffer.from([9]));
    // Assert: 交渉済みの video-orientation と MID は両モードで同じ
    for (const { sent } of [standard, passthrough]) {
      expect(sent[4]).toEqual(Buffer.from([5]));
      expect(sent[13]).toEqual(Buffer.from("7"));
      expect(sent[2]).toHaveLength(2);
    }
    // Assert: 落とした理由はモードごとに違う
    expect(standard.dropped).toMatchObject({
      notNegotiated: 2,
      idCollision: 0,
    });
    expect(passthrough.dropped).toMatchObject({
      notNegotiated: 0,
      idCollision: 1,
    });
  });

  test("落とした拡張は理由ごとに数え、再送では数えない", async () => {
    // Arrange: one-byte だけの下流 (allow-mixed 未交渉)
    const { sender, sendRtp } = createConnectedRtpSender();
    sender.prepareSend(downstream);
    sender.setHeaderExtensionAllowMixed(false);
    const none = sender.getDroppedHeaderExtensionStats();

    // Act: 置き換えられる拡張だけ、未交渉、17 octet と 256 octet、汎用 profile の順に送り、全部を NACK する
    const options = { sourceHeaderExtensions: upstream };
    await sender.sendRtp(packet(1, upstreamElements().slice(0, 3)), options);
    const replacedOnly = sender.getDroppedHeaderExtensionStats();
    await sender.sendRtp(packet(2, upstreamElements()), options);
    for (const [seq, length] of [
      [3, 17],
      [4, 256],
    ] as const) {
      await sender.sendRtp(
        packet(seq, [{ id: 13, payload: Buffer.alloc(length) }], 0x1000),
        options,
      );
    }
    await sender.sendRtp(
      packet(5, [{ id: 0, payload: Buffer.alloc(4) }], 0xabcd),
      options,
    );
    const first = sender.getDroppedHeaderExtensionStats();
    nack(
      sender,
      sentRtpHeaders(sendRtp).map((h) => h.sequenceNumber),
    );
    await waitUntil(
      () => sendRtp.mock.calls.length >= 10,
      "the packets were not retransmitted",
    );
    await setTimeout(1);

    // Assert: 上流の MID / TWCC / abs-send-time は下流の値に置き換わるだけなので数えない
    expect(none).toEqual({
      notNegotiated: 0,
      idCollision: 0,
      unsupportedForm: 0,
      genericProfile: 0,
    });
    expect(replacedOnly).toEqual(none);
    // Assert: 理由ごとに 1 回ずつ数え、再送しても増えない
    expect(first).toEqual({
      notNegotiated: 1,
      idCollision: 0,
      unsupportedForm: 2,
      genericProfile: 1,
    });
    expect(sender.getDroppedHeaderExtensionStats()).toEqual(first);
    sender.stop();
  });

  test.each([
    { name: "RTX", withRtx: true },
    { name: "同じ SSRC", withRtx: false },
  ])(
    "passthrough で送った後に standard へ変えても、NACK の再送は初回の拡張を保ち、落とした数は増えない ($name)",
    async ({ withRtx }) => {
      // Arrange: 未交渉の要素 9、17 octet の要素、汎用 profile のブロックを passthrough で送る
      const { sender, sendRtp } = createConnectedRtpSender({
        rtpHeaderExtensionMode: "passthrough",
      });
      sender.prepareSend({
        ...downstream,
        codecs: withRtx
          ? [createAudioCodec(), createRtxCodec()]
          : [createAudioCodec()],
      });
      sender.setHeaderExtensionAllowMixed(false);
      await sender.sendRtp(packet(1, [{ id: 9, payload: Buffer.from([9]) }]));
      await sender.sendRtp(
        packet(2, [{ id: 9, payload: Buffer.alloc(17, 9) }], 0x1000),
      );
      await sender.sendRtp(
        packet(3, [{ id: 0, payload: Buffer.alloc(4, 7) }], 0xabcd),
      );
      // TWCC (ID 2) は送るたびに新しい連番になるので、値は比べない
      const shape = (header: RtpHeader) => ({
        profile: header.extensionProfile,
        extensions: header.extensions.map(({ id, payload }) => ({
          id,
          payload: id === 2 ? payload.length : payload.toString("hex"),
        })),
      });
      const first = sentRtpHeaders(sendRtp);
      const firstShapes = first.map(shape);
      const dropped = sender.getDroppedHeaderExtensionStats();

      // Act: standard に変えてから 3 つとも NACK する
      sender.rtpHeaderExtensionMode = "standard";
      nack(
        sender,
        first.map((h) => h.sequenceNumber),
      );
      await waitUntil(
        () => sendRtp.mock.calls.length >= 6,
        "the packets were not retransmitted",
      );

      // Assert: 再送は初回と同じ profile と要素で、落とした数は変わらない
      const resent = sentRtpHeaders(sendRtp).slice(3);
      expect(resent.map(shape)).toEqual(firstShapes);
      expect(resent.every((h) => (h.ssrc === sender.ssrc) !== withRtx)).toBe(
        true,
      );
      expect(sender.getDroppedHeaderExtensionStats()).toEqual(dropped);
      sender.stop();
    },
  );

  test("RTX から復元したパケットを対応なしの sendRtp で中継しても、repaired RID は media の SSRC で送らない", async () => {
    // Arrange: 両接続で repaired RID が ID 5。RTX パケットから復元したパケットは拡張を引き継いでいる
    const { sender, sendRtp } = createConnectedRtpSender();
    sender.prepareSend({
      ...downstream,
      headerExtensions: [...downstreamVideo, ext(URI.repairedRtpStreamId, 5)],
    });
    const rtxPacket = packet(1, [
      { id: 4, payload: Buffer.from([5]) },
      { id: 5, payload: Buffer.from("hi") },
    ]);
    rtxPacket.payload = Buffer.from([0, 21, 1, 2]);
    const restored = unwrapRtx(rtxPacket, 96, MEET_VIDEO_SSRC);
    expect(restored.header.extensions.map((e) => e.id)).toEqual([4, 5]);

    // Act: 対応を渡さずに中継する
    await sender.sendRtp(restored);

    // Assert: 交渉済みの video-orientation は残り、repaired RID だけがない
    const [header] = sentRtpHeaders(sendRtp);
    expect(header!.ssrc).toBe(sender.ssrc);
    expect(header!.extensions.map((e) => e.id)).toEqual([2, 4, 13]);
    sender.stop();
  });

  test("audio RED で受けた track を replaceTrack しても、主 block のパケットは拡張を保って下流の ID で届く", async () => {
    // Arrange: RED と Opus を交渉した上流の audio を、audio-level の ID が違う下流へ渡す
    const upstreamPc = await connectUpstream(
      [{ kind: "audio", extmap: [{ id: 1, uri: URI.audioLevelIndication }] }],
      {
        bundle: true,
        uris: [URI.audioLevelIndication],
        codecs: { audio: redAudioCodecs() },
      },
    );
    const [red, opus] = upstreamPc.pc.getTransceivers()[0]!.codecs;
    expect([red!.name, opus!.name]).toEqual(["red", "opus"]);
    const { sender, sendRtp } = createConnectedRtpSender();
    sender.prepareSend({
      ...downstream,
      headerExtensions: [ext(URI.audioLevelIndication, 5)],
    });
    await sender.replaceTrack(upstreamPc.trackOf(0));

    // Act: seq 2 の RED が、届かなかった seq 1 を冗長 block に持つ
    const level = Buffer.from([0x8a]);
    const redPacket = packet(2, [{ id: 1, payload: level }]);
    redPacket.payload = redPayload(opus!.payloadType, [
      Buffer.from("opus-1"),
      Buffer.from("opus-2"),
    ]);
    upstreamPc.inject(0, redPacket);
    await waitUntil(
      () => sendRtp.mock.calls.length >= 2,
      "the RED blocks were not forwarded",
    );

    // Assert: 音量は主 block (seq 2) のもので、冗長 block から復元した seq 1 には付かない
    expect(sentRtpHeaders(sendRtp).map(elementsOf)).toEqual([{}, { 5: level }]);
    sender.stop();
    await upstreamPc.close();
  });

  describe("BUNDLE を使わない上流", () => {
    /** audio と video が同じ ID 1 を別の URI に使う上流。BUNDLE ではないので正当な SDP。 */
    const separateLines: UpstreamLine[] = [
      { kind: "audio", extmap: [{ id: 1, uri: URI.audioLevelIndication }] },
      { kind: "video", extmap: [{ id: 1, uri: URI.videoOrientation }] },
    ];
    const uris = [URI.audioLevelIndication, URI.videoOrientation];
    /** 下流は両方の URI を交渉している (取り違えると別の URI の ID で届く)。 */
    const negotiated = {
      ...downstream,
      headerExtensions: [
        ext(URI.audioLevelIndication, 5),
        ext(URI.videoOrientation, 6),
        ext(URI.sdesMid, 13),
      ],
    };
    const level = Buffer.from([0x8a]);

    test.each(["replaceTrack", "sendRtp", "writeRtp"] as const)(
      "BUNDLE を使わない上流で audio と video が同じ ID を別の URI に使っても、%s の転送は受けた m-line の URI どおりに届く",
      async (path) => {
        // Arrange: 上流の audio を、選んだ方法で下流の sender へ中継する
        const upstreamPc = await connectUpstream(separateLines, {
          bundle: false,
          uris,
        });
        const { sender, sendRtp } = createConnectedRtpSender();
        sender.prepareSend(negotiated);
        const source = upstreamPc.trackOf(0);
        const local = new MediaStreamTrack({ kind: "audio" });
        if (path === "replaceTrack") await sender.replaceTrack(source);
        if (path === "writeRtp") await sender.replaceTrack(local);
        source.onReceiveRtp.subscribe((rtp, _extensions, info) => {
          const options = { sourceHeaderExtensions: info?.headerExtensions };
          if (path === "sendRtp") void sender.sendRtp(rtp, options);
          if (path === "writeRtp") local.writeRtp(rtp, options);
        });

        // Act: audio の m-line に ID 1 の audio-level を 5 パケット流す
        for (let i = 1; i <= 5; i++) {
          upstreamPc.inject(0, packet(i, [{ id: 1, payload: level }]));
        }
        await waitUntil(
          () => sendRtp.mock.calls.length >= 5,
          "audio was not forwarded",
        );

        // Assert: 5 つとも audio-level の ID 5 で届き、video-orientation の ID 6 には化けない
        for (const header of sentRtpHeaders(sendRtp)) {
          expect(elementsOf(header)).toEqual({
            5: level,
            13: Buffer.from("7"),
          });
        }
        expect(sender.getDroppedHeaderExtensionStats().notNegotiated).toBe(0);
        sender.stop();
        await upstreamPc.close();
      },
    );

    test("onReceiveRtp の extensions と info.headerExtensions は、受けた m-line の対応で読む", async () => {
      // Arrange
      const upstreamPc = await connectUpstream(separateLines, {
        bundle: false,
        uris,
      });

      // Act: 両方の m-line に ID 1 の要素を流す
      upstreamPc.inject(0, packet(1, [{ id: 1, payload: level }]));
      upstreamPc.inject(1, packet(1, [{ id: 1, payload: Buffer.from([1]) }]));

      // Assert: それぞれの URI だけで読め、対応も m-line ごとに違う
      expect(
        upstreamPc.received.map(({ extensions, info }) => ({
          uris: Object.keys(extensions!),
          list: info!.headerExtensions,
        })),
      ).toEqual(
        separateLines.map(({ extmap }) => ({
          uris: [extmap[0]!.uri],
          list: extmap,
        })),
      );
      await upstreamPc.close();
    });
  });

  test("BUNDLE の m-line が使わなくなった ID を別の m-line が別の URI に使うと、対応にない要素を含むパケットも新しい URI で読む", async () => {
    // Arrange: video が ID 1 を video-orientation に使い、次の offer で外す
    const orientation = { id: 1, uri: URI.videoOrientation };
    const mid = { id: 4, uri: URI.sdesMid };
    const upstreamPc = await connectUpstream(
      [
        { kind: "audio", extmap: [mid] },
        { kind: "video", extmap: [mid, orientation] },
      ],
      {
        bundle: true,
        uris: [URI.sdesMid, URI.videoOrientation, URI.audioLevelIndication],
      },
    );
    await upstreamPc.negotiate([[mid], [mid]]);

    // Act: その ID 1 を audio の audio-level に使い、どの経路にもない要素 (ID 9) と一緒に流す
    await upstreamPc.negotiate([
      [mid, { id: 1, uri: URI.audioLevelIndication }],
      [mid],
    ]);
    upstreamPc.inject(
      0,
      packet(1, [
        { id: 1, payload: Buffer.from([0x8a]) },
        { id: 9, payload: Buffer.from([9]) },
      ]),
    );

    // Assert: video に残る古い対応ではなく、audio-level として読む
    const [{ extensions, info }] = upstreamPc.received;
    expect(extensions?.[URI.audioLevelIndication]).toBeDefined();
    expect(extensions?.[URI.videoOrientation]).toBeUndefined();
    expect(info!.headerExtensions).toContainEqual({
      id: 1,
      uri: URI.audioLevelIndication,
    });
    await upstreamPc.close();
  });
});
