import { RtcpHeader } from "../../src/rtcp/header";
import { FullIntraRequest } from "../../src/rtcp/psfb/fullIntraRequest";
import { PictureLossIndication } from "../../src/rtcp/psfb/pictureLossIndication";
import { ReceiverEstimatedMaxBitrate } from "../../src/rtcp/psfb/remb";
import { RtcpReceiverInfo, RtcpRrPacket } from "../../src/rtcp/rr";
import { GenericNack } from "../../src/rtcp/rtpfb/nack";
import {
  RtcpSourceDescriptionPacket,
  SourceDescriptionChunk,
  SourceDescriptionItem,
} from "../../src/rtcp/sdes";
import { RtcpSenderInfo, RtcpSrPacket } from "../../src/rtcp/sr";
import { assignLikeFormerConstructor } from "../utils";

const senderInfo = new RtcpSenderInfo({
  ntpTimestamp: 1n,
  rtpTimestamp: 2,
  packetCount: 3,
  octetCount: 4,
});

describe("RTCP constructors", () => {
  test.each([
    {
      name: "RtcpHeader",
      field: "count",
      create: (props: object) => new RtcpHeader(props),
      empty: () => new RtcpHeader(),
      props: { padding: true, count: 1, type: 200, length: 6 },
    },
    {
      name: "RtcpRrPacket",
      field: "ssrc",
      create: (props: object) => new RtcpRrPacket(props),
      empty: () => new RtcpRrPacket(),
      props: { ssrc: 1, reports: [new RtcpReceiverInfo({ ssrc: 2 })] },
    },
    {
      name: "RtcpReceiverInfo",
      field: "ssrc",
      create: (props: object) => new RtcpReceiverInfo(props),
      empty: () => new RtcpReceiverInfo(),
      props: {
        ssrc: 1,
        fractionLost: 2,
        packetsLost: 3,
        highestSequence: 4,
        jitter: 5,
        lsr: 6,
        dlsr: 7,
      },
    },
    {
      name: "RtcpSrPacket",
      field: "reports",
      create: (props: object) => new RtcpSrPacket({ senderInfo, ...props }),
      empty: () => new RtcpSrPacket({ senderInfo }),
      props: { ssrc: 1, reports: [] },
    },
    {
      name: "RtcpSenderInfo",
      field: "rtpTimestamp",
      create: (props: object) => new RtcpSenderInfo(props),
      empty: () => new RtcpSenderInfo(),
      props: { ntpTimestamp: 5n, rtpTimestamp: 6 },
    },
    {
      name: "RtcpSourceDescriptionPacket",
      field: "chunks",
      create: (props: object) => new RtcpSourceDescriptionPacket(props),
      empty: () => new RtcpSourceDescriptionPacket({}),
      props: { chunks: [new SourceDescriptionChunk({ source: 1 })] },
    },
    {
      name: "SourceDescriptionChunk",
      field: "items",
      create: (props: object) => new SourceDescriptionChunk(props),
      empty: () => new SourceDescriptionChunk(),
      props: {
        source: 1,
        items: [new SourceDescriptionItem({ type: 1, text: "cname" })],
      },
    },
    {
      name: "SourceDescriptionItem",
      field: "text",
      create: (props: object) => new SourceDescriptionItem(props),
      empty: () => new SourceDescriptionItem({}),
      props: { type: 1, text: "cname" },
    },
    {
      name: "FullIntraRequest",
      field: "fir",
      create: (props: object) => new FullIntraRequest(props),
      empty: () => new FullIntraRequest(),
      props: {
        senderSsrc: 1,
        mediaSsrc: 2,
        fir: [{ ssrc: 2, sequenceNumber: 3 }],
      },
    },
    {
      name: "PictureLossIndication",
      field: "length",
      create: (props: object) => new PictureLossIndication(props),
      empty: () => new PictureLossIndication(),
      props: { senderSsrc: 1, mediaSsrc: 2 },
    },
    {
      name: "ReceiverEstimatedMaxBitrate",
      field: "ssrcNum",
      create: (props: object) => new ReceiverEstimatedMaxBitrate(props),
      empty: () => new ReceiverEstimatedMaxBitrate(),
      props: {
        senderSsrc: 1,
        mediaSsrc: 0,
        brExp: 2,
        brMantissa: 3,
        bitrate: 12n,
        ssrcNum: 1,
        ssrcFeedbacks: [4],
      },
    },
    {
      name: "GenericNack",
      field: "lost",
      create: (props: object) => new GenericNack(props),
      empty: () => new GenericNack(),
      props: { senderSsrc: 1, mediaSourceSsrc: 2, lost: [3, 4] },
    },
  ])(
    "$name copies declared fields like Object.assign",
    ({ create, empty, props, field }) => {
      // Act: props あり / なし / 宣言済みフィールドに undefined を明示した props で生成する
      const withProps = create(props);
      const withoutProps = create({});
      const withUndefined = create({ [field]: undefined });

      // Assert: 変更前の Object.assign と同じフィールドになる (省略時は既定値、undefined の明示は上書き)
      expect(withProps).toStrictEqual(
        assignLikeFormerConstructor(empty, props),
      );
      expect(withoutProps).toStrictEqual(empty());
      expect(withUndefined).toStrictEqual(
        assignLikeFormerConstructor(empty, { [field]: undefined }),
      );
      expect(Object.hasOwn(withUndefined, field)).toBe(true);
    },
  );

  test("undeclared properties are no longer copied", () => {
    // Act: 宣言されていないプロパティを含む props で生成する
    const header = new RtcpHeader({ type: 200, extra: 1 } as object);

    // Assert: 宣言済みフィールドだけが入る (Object.assign はすべてコピーしていた)
    expect(header.type).toBe(200);
    expect(Object.hasOwn(header, "extra")).toBe(false);
  });

  test("RtcpHeader keeps defaults for omitted fields", () => {
    // Act: 一部のフィールドだけを指定する
    const header = new RtcpHeader({ type: 201 });

    // Assert: 指定しなかったフィールドは既定値のまま
    expect(header).toMatchObject({
      version: 2,
      padding: false,
      count: 0,
      type: 201,
      length: 0,
    });
  });
});
