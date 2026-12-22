import { setTimeout } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import {
  type ExtensionProfile,
  GenericNack,
  RtcpTransportLayerFeedback,
  RtpHeader,
  RtpPacket,
  RtpReceivePacketType,
} from "../../src";
import { RTCRtpSender } from "../../src/media/rtpSender";
import {
  createAudioCodec,
  createConnectedRtpSender,
  createDtlsTransport,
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

const packet = (
  sequenceNumber: number,
  extensions: { id: number; payload: Buffer }[],
  extensionProfile = 0xbede,
) =>
  new RtpPacket(
    new RtpHeader({
      sequenceNumber,
      timestamp: sequenceNumber * 960,
      extension: true,
      extensionProfile: extensionProfile as ExtensionProfile,
      extensions,
    }),
    Buffer.from("payload"),
  );
/** 上流の全拡張: abs-send-time 2、TWCC 3、MID 4 ("1")、video-orientation 13、上流でも未交渉の 9。 */
const upstreamElements = () => [
  { id: 2, payload: Buffer.from([1, 2, 3]) },
  { id: 3, payload: Buffer.from([0x99, 0x99]) },
  { id: 4, payload: Buffer.from("1") },
  { id: 9, payload: Buffer.from([9]) },
  { id: 13, payload: Buffer.from([5]) },
];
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
    sender.handleRtcpPacket(
      new RtcpTransportLayerFeedback({
        feedback: new GenericNack({
          lost: sentRtpHeaders(sendRtp).map((h) => h.sequenceNumber),
          senderSsrc: 1,
          mediaSourceSsrc: sender.ssrc,
        }),
      }),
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
});
