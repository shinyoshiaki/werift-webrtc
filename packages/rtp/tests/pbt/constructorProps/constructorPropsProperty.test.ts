import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { TelephoneEventRtpPayload } from "../../../src/codec/telephoneEvent";
import { RtcpHeader } from "../../../src/rtcp/header";
import { RtcpPayloadSpecificFeedback } from "../../../src/rtcp/psfb/feedback";
import { FullIntraRequest } from "../../../src/rtcp/psfb/fullIntraRequest";
import { PictureLossIndication } from "../../../src/rtcp/psfb/pictureLossIndication";
import { ReceiverEstimatedMaxBitrate } from "../../../src/rtcp/psfb/remb";
import { RtcpReceiverInfo, RtcpRrPacket } from "../../../src/rtcp/rr";
import { RtcpTransportLayerFeedback } from "../../../src/rtcp/rtpfb/feedback";
import { GenericNack } from "../../../src/rtcp/rtpfb/nack";
import {
  PacketChunk,
  PacketResult,
  RecvDelta,
  RunLengthChunk,
  StatusVectorChunk,
  TransportWideCC,
} from "../../../src/rtcp/rtpfb/twcc";
import {
  RtcpSourceDescriptionPacket,
  SourceDescriptionChunk,
  SourceDescriptionItem,
} from "../../../src/rtcp/sdes";
import { RtcpSenderInfo, RtcpSrPacket } from "../../../src/rtcp/sr";
import { Red } from "../../../src/rtp/red/packet";
import { RtpHeader } from "../../../src/rtp/rtp";
import {
  type AnyConstructor,
  objectAssignBaseline,
  randomConstructorProps,
} from "./generator";

/**
 * Constructors that copy a props object keep the old `Object.assign`
 * semantics: only declared own enumerable fields are copied (inherited and
 * non-enumerable fields are ignored, and an own enumerable `undefined` is
 * assigned). Each seed builds random prop objects with own / inherited and
 * enumerable / non-enumerable fields and compares every declared field with
 * `Object.assign` (including the post-assign defaults of NACK / TWCC / run
 * length chunks).
 *
 * CI runs `WERIFT_RTP_CONSTRUCTOR_PROPS_SEEDS` (default 20) seeds of
 * `WERIFT_RTP_CONSTRUCTOR_PROPS_STEPS` (default 25) constructors from
 * `WERIFT_RTP_CONSTRUCTOR_PROPS_SEED` (default 1).
 */
describe(
  "constructor props own enumerable semantics",
  propertyOptions(),
  () => {
    const { cases, steps, replay, title, seedSelected } = propertySeeds(
      "WERIFT_RTP_CONSTRUCTOR_PROPS",
      { seeds: 20, steps: 25 },
    );
    const stats: Record<string, number> = {};

    type Entry = {
      name: string;
      Ctor: AnyConstructor;
      make: (props: Record<string, unknown>) => unknown;
      before?: (instance: Record<string, unknown>) => void;
      after?: (instance: Record<string, unknown>) => void;
    };
    const constructors: Entry[] = [
      {
        name: "RtpHeader",
        Ctor: RtpHeader,
        make: (props) => new RtpHeader(props as never),
      },
      {
        name: "TelephoneEventRtpPayload",
        Ctor: TelephoneEventRtpPayload,
        make: (props) => new TelephoneEventRtpPayload(props as never),
      },
      {
        name: "RtcpHeader",
        Ctor: RtcpHeader,
        make: (props) => new RtcpHeader(props as never),
      },
      {
        name: "RtcpPayloadSpecificFeedback",
        Ctor: RtcpPayloadSpecificFeedback,
        make: (props) => new RtcpPayloadSpecificFeedback(props as never),
      },
      {
        name: "RtcpTransportLayerFeedback",
        Ctor: RtcpTransportLayerFeedback,
        make: (props) => new RtcpTransportLayerFeedback(props as never),
      },
      {
        name: "FullIntraRequest",
        Ctor: FullIntraRequest,
        make: (props) => new FullIntraRequest(props as never),
      },
      {
        name: "PictureLossIndication",
        Ctor: PictureLossIndication,
        make: (props) => new PictureLossIndication(props as never),
      },
      {
        name: "ReceiverEstimatedMaxBitrate",
        Ctor: ReceiverEstimatedMaxBitrate,
        make: (props) => new ReceiverEstimatedMaxBitrate(props as never),
      },
      {
        name: "RtcpRrPacket",
        Ctor: RtcpRrPacket,
        make: (props) => new RtcpRrPacket(props as never),
      },
      {
        name: "RtcpReceiverInfo",
        Ctor: RtcpReceiverInfo,
        make: (props) => new RtcpReceiverInfo(props as never),
      },
      {
        name: "GenericNack",
        Ctor: GenericNack,
        make: (props) => new GenericNack(props as never),
        before: (baseline) => {
          baseline.header = undefined;
        },
        after: (baseline) => {
          if (!baseline.header) {
            baseline.header = new RtcpHeader({
              type: RtcpTransportLayerFeedback.type,
              count: baseline.count as number,
              version: 2,
            });
          }
        },
      },
      {
        name: "TransportWideCC",
        Ctor: TransportWideCC,
        make: (props) => new TransportWideCC(props as never),
        before: (baseline) => {
          baseline.header = undefined;
        },
        after: (baseline) => {
          if (!baseline.header) {
            baseline.header = new RtcpHeader({
              type: 205,
              count: baseline.count as number,
              version: 2,
            });
          }
        },
      },
      {
        name: "RunLengthChunk",
        Ctor: RunLengthChunk,
        make: (props) => new RunLengthChunk(props as never),
        after: (baseline) => {
          baseline.type = PacketChunk.TypeTCCRunLengthChunk;
        },
      },
      {
        name: "StatusVectorChunk",
        Ctor: StatusVectorChunk,
        make: (props) => new StatusVectorChunk(props as never),
      },
      {
        name: "RecvDelta",
        Ctor: RecvDelta,
        make: (props) => new RecvDelta(props as never),
      },
      {
        name: "PacketResult",
        Ctor: PacketResult,
        make: (props) => new PacketResult(props as never),
      },
      {
        name: "RtcpSourceDescriptionPacket",
        Ctor: RtcpSourceDescriptionPacket,
        make: (props) => new RtcpSourceDescriptionPacket(props as never),
      },
      {
        name: "SourceDescriptionChunk",
        Ctor: SourceDescriptionChunk,
        make: (props) => new SourceDescriptionChunk(props as never),
      },
      {
        name: "SourceDescriptionItem",
        Ctor: SourceDescriptionItem,
        make: (props) => new SourceDescriptionItem(props as never),
      },
      {
        name: "RtcpSrPacket",
        Ctor: RtcpSrPacket,
        make: (props) => new RtcpSrPacket(props as never),
      },
      {
        name: "RtcpSenderInfo",
        Ctor: RtcpSenderInfo,
        make: (props) => new RtcpSenderInfo(props as never),
      },
    ];

    test.each(cases)(
      title(
        "each constructor matches Object.assign for own / inherited / enumerable / non-enumerable props",
      ),
      ({ seed }) => {
        // Arrange: seed ごとにコンストラクタとプロパティの組み合わせを選ぶ
        const random = seededRandom(seed);
        for (let step = 0; step < steps; step++) {
          const entry = constructors[(step + seed) % constructors.length];
          const declaredKeys = Object.keys(new entry.Ctor({} as never));
          const props = randomConstructorProps(random, declaredKeys, stats);

          // Act: 新しいコンストラクタと旧 Object.assign 相当でインスタンスを作る
          const actual = entry.make(props) as unknown as Record<
            string,
            unknown
          >;
          const expected = objectAssignBaseline(
            entry.Ctor,
            props,
            entry.after,
            entry.before,
          );

          // Assert: 宣言フィールドはすべて旧 Object.assign と同じ値になる
          for (const key of declaredKeys) {
            expect(
              actual[key],
              `${entry.name}.${key} ${replay(seed)} step ${step}`,
            ).toEqual(expected[key]);
          }
        }
      },
    );

    test.skipIf(seedSelected)(
      "the generator exercised all property modes",
      () => {
        // Assert: own / inherited / enumerable / non-enumerable の各モードが生成された
        expect(stats.ownEnumerable ?? 0).toBeGreaterThan(0);
        expect(stats.ownNonEnumerable ?? 0).toBeGreaterThan(0);
        expect(stats.inheritedEnumerable ?? 0).toBeGreaterThan(0);
        expect(stats.inheritedNonEnumerable ?? 0).toBeGreaterThan(0);
        expect(stats.absent ?? 0).toBeGreaterThan(0);
      },
    );

    test("Red.deSerialize accepts a Buffer | ArrayBuffer variable", () => {
      // Arrange: 従来の公開シグネチャどおり union 型の変数
      const red = new Red();
      red.blocks.push({ block: Buffer.from([1, 2]), blockPT: 97 });
      const input: Buffer | ArrayBuffer = red.serialize();

      // Act: union のままデシリアライズする
      const parsed = Red.deSerialize(input);

      // Assert: 内容が復元される
      expect(parsed.blocks[0]?.block).toEqual(Buffer.from([1, 2]));
    });
  },
);
