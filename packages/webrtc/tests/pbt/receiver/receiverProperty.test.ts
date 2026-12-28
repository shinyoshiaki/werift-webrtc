import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  defaultPeerConfig,
  type PeerConfig,
  RtcpPacketConverter,
  type RtcpTransportLayerFeedback,
  type TransportWideCC,
} from "../../../src";
import { ReceiverTWCC } from "../../../src/media/receiver/receiverTwcc";
import { microTime } from "../../../src/utils";
import {
  collectReceivedRtp,
  createMediaRtpPacket,
  createPaddingOnlyRtpPacket,
  createVideoReceiver,
} from "../../media/rtpReceiverTestUtils";
import {
  type ReceivedStep,
  randomMediaPaddingStream,
  randomTimedTwccArrivals,
  randomTwccArrivals,
  type TimedTwccArrival,
  TWCC_REFERENCE_WRAP_US,
} from "./generator";

/**
 * RTP receiver property test: claims about probe-padding compaction on
 * `onReceiveRtp` and about `ReceiverTWCC` feedback (reported packets and their
 * receive times) for any input a seed draws
 * (`receiver/generator.ts`).
 *
 * CI runs `WERIFT_RECEIVER_SEEDS` (default 24) seeds per property from
 * `WERIFT_RECEIVER_SEED` (default 1); `WERIFT_RECEIVER_STEPS` (default 300) is
 * the number of sequence numbers per seed. A failing title prints the replay
 * environment.
 */
const { seeds, steps, replay, seedSelected } = propertySeeds(
  "WERIFT_RECEIVER",
  {
    seeds: 24,
    steps: 300,
  },
);
const cases = seeds.map((seed) => ({ seed }));
const title = (claim: string) =>
  `${claim}: seed $seed (replay: ${replay("$seed")})`;

const compactPadding: PeerConfig = {
  ...defaultPeerConfig,
  filterProbePaddingOnReceiveRtp: true,
};

/** Act: receive `stream` with padding compaction enabled. */
function receiveCompacted(stream: ReceivedStep[]) {
  const { receiver, track } = createVideoReceiver({
    peerConfig: compactPadding,
  });
  const received = collectReceivedRtp(track);
  for (const step of stream) {
    const sequenceNumber = step.ext & 0xffff;
    receiver.handleRtpBySsrc(
      step.kind === "media"
        ? createMediaRtpPacket({ sequenceNumber })
        : createPaddingOnlyRtpPacket({ sequenceNumber }),
      {},
    );
  }
  return received;
}

/** Signed distance from `a` to `b` in 16-bit sequence space. */
const seqDelta = (a: number, b: number) =>
  ((((b - a) & 0xffff) + 0x8000) & 0xffff) - 0x8000;

const TICK_US = 250;
const MIN_DELTA_US = -0x8000 * TICK_US;
const MAX_DELTA_US = 0x7fff * TICK_US;

/** Read a serialized TWCC feedback back from the wire. */
function decodeTwcc(packet: { serialize(): Buffer }) {
  const [rtpfb] = RtcpPacketConverter.deSerialize(packet.serialize()) as [
    RtcpTransportLayerFeedback,
  ];
  return rtpfb.feedback as TransportWideCC;
}

/**
 * Act: receive `arrivals` at their times and return every feedback with the
 * receive times known when it was sent (the last one of a duplicated packet).
 */
function receiveTimedTwcc(arrivals: TimedTwccArrival[]) {
  const receivedAt = new Map<number, number>();
  let highest = arrivals[0]!.ext;
  // ReceiverTWCC は sendRtcp の失敗を握りつぶすので、ここでは保存だけして後で直列化する
  const sent: {
    packet: { serialize(): Buffer };
    highest: number;
    receivedAt: Map<number, number>;
  }[] = [];
  const sendRtcp = async (packets: { serialize(): Buffer }[]) => {
    for (const packet of packets) {
      sent.push({ packet, highest, receivedAt: new Map(receivedAt) });
    }
  };
  // microTime() が seed の決めた時刻を返すように、単調時計だけを差し替える
  const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(0n);
  try {
    const originUs = microTime();
    const rx = new ReceiverTWCC({ sendRtcp } as never, 1, 2);
    rx.twccRunning = false;
    for (const { ext, atUs, flush } of arrivals) {
      clock.mockReturnValue((BigInt(atUs) - originUs) * 1000n);
      receivedAt.set(ext, atUs);
      highest = Math.max(highest, ext);
      rx.handleTWCC(ext & 0xffff);
      if (flush) (rx as any).sendTWCC();
    }
    (rx as any).sendTWCC();
  } finally {
    clock.mockRestore();
  }
  return sent.map(({ packet, ...known }) => ({
    twcc: decodeTwcc(packet),
    ...known,
  }));
}

describe("rtp receiver property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "compact (順着): media の seq は padding を飛ばした分だけ詰まり、実ロスの欠番は残る",
    ),
    ({ seed }) => {
      // Arrange: 順着の media / padding 列（padding は burst、media は実ロスあり、wrap をまたぐ）
      const stream = randomMediaPaddingStream(seededRandom(seed), steps, {
        reorder: false,
      });

      // Act
      const received = receiveCompacted(stream);

      // Assert: padding は届けず、media は全件 media として届く
      const media = stream.filter((s) => s.kind === "media");
      expect(received.map((r) => r.type)).toEqual(media.map(() => "media"));
      // Assert: 出力 seq = 元の seq − それより前に届いた padding の数（mod 2^16）
      let paddingBefore = 0;
      const expected: number[] = [];
      for (const step of stream) {
        if (step.kind === "padding") paddingBefore++;
        else expected.push((step.ext - paddingBefore) & 0xffff);
      }
      expect(received.map((r) => r.seq)).toEqual(expected);
    },
  );

  test.each(cases)(
    title(
      "compact (並べ替え・重複): media の seq は同じ packet なら同じ値、異なる packet は元の順を保って一意",
    ),
    ({ seed }) => {
      // Arrange: 局所的な並べ替えと重複で、padding が後続 media より遅れて届く列
      const stream = randomMediaPaddingStream(seededRandom(seed), steps, {
        reorder: true,
      });

      // Act
      const received = receiveCompacted(stream);

      // Assert: padding は届けず、届いた media は入力の media と 1 対 1
      const media = stream.filter((s) => s.kind === "media");
      expect(received).toHaveLength(media.length);
      expect(received.every((r) => r.type === "media")).toBe(true);
      // Assert: 同じ元 seq の重複は同じ出力 seq に写る
      const outByExt = new Map<number, number>();
      media.forEach((step, i) => {
        const out = received[i]!.seq;
        expect(outByExt.get(step.ext) ?? out).toBe(out);
        outByExt.set(step.ext, out);
      });
      // Assert: 元 seq の順に並べると出力 seq も狭義単調増加（遅延 padding で重複・逆転しない）
      const byExt = [...outByExt].sort(([a], [b]) => a - b);
      for (let i = 1; i < byExt.length; i++) {
        expect(seqDelta(byExt[i - 1]![1], byExt[i]![1])).toBeGreaterThan(0);
      }
    },
  );

  test.each(cases)(
    title(
      "twcc feedback: 受信した TSN は受信として 1 回だけ報告され、欠番は未受信としてだけ報告される（報告窓を埋める長い欠落は飛ばしても報告が再開する）",
    ),
    ({ seed }) => {
      // Arrange: 順着の TSN（短い / 長い / 報告窓ほどの欠番、wrap をまたぐ）と、ランダムな feedback 送信点
      const arrivals = randomTwccArrivals(seededRandom(seed), steps);
      const sendRtcp = vi.fn(async (_packets: unknown[]) => {});
      const rx = new ReceiverTWCC({ sendRtcp } as never, 1, 2);
      rx.twccRunning = false;

      // Act: 受信し、送信点と最後に feedback を出させる
      for (const { ext, flush } of arrivals) {
        rx.handleTWCC(ext & 0xffff);
        if (flush) (rx as any).sendTWCC();
      }
      (rx as any).sendTWCC();

      // Assert: wire 形式から読み戻した報告を拡張番号ごとに集計する
      const receivedCount = new Map<number, number>();
      const reportedLost = new Set<number>();
      let near = arrivals[0]!.ext;
      for (const [packets] of sendRtcp.mock.calls) {
        for (const packet of packets as { serialize(): Buffer }[]) {
          const [rtpfb] = RtcpPacketConverter.deSerialize(
            packet.serialize(),
          ) as [RtcpTransportLayerFeedback];
          for (const r of (rtpfb.feedback as TransportWideCC).packetResults) {
            // 受信側と同じく、ちょうど半周の差は前方とみなす
            const delta = seqDelta(near, r.sequenceNumber);
            const ext = near + (delta === -0x8000 ? 0x8000 : delta);
            near = ext;
            if (r.received)
              receivedCount.set(ext, (receivedCount.get(ext) ?? 0) + 1);
            else reportedLost.add(ext);
          }
        }
      }
      // Assert: 受信した TSN はちょうど 1 回、受信として報告される
      const arrived = new Set(arrivals.map((a) => a.ext));
      expect([...receivedCount.keys()].sort((a, b) => a - b)).toEqual([
        ...arrived,
      ]);
      expect([...receivedCount.values()].every((n) => n === 1)).toBe(true);
      // Assert: 最初と最後の間の欠番は未受信として報告され、受信した TSN は未受信にならない。
      //         例外は 1 つの報告窓（32767 件）以上続く欠落で、未受信として報告しなくてよい
      const first = arrivals[0]!.ext;
      const last = arrivals.at(-1)!.ext;
      const skippable = new Set<number>();
      for (let i = 1; i < arrivals.length; i++) {
        const prev = arrivals[i - 1]!.ext;
        if (arrivals[i]!.ext - prev - 1 < 0x7fff) continue;
        for (let ext = prev + 1; ext < arrivals[i]!.ext; ext++) {
          skippable.add(ext);
        }
      }
      for (let ext = first; ext <= last; ext++) {
        if (arrived.has(ext)) expect(reportedLost.has(ext)).toBe(false);
        else if (!skippable.has(ext)) expect(reportedLost.has(ext)).toBe(true);
      }
      expect([...reportedLost].every((e) => e > first && e < last)).toBe(true);
    },
  );

  const timing = { subTick: 0, negative: 0, clamped: 0, recovered: 0, wrap: 0 };
  test.each(cases)(
    title(
      "twcc feedback: 復元した受信時刻の誤差は 125µs 以下で、int16 の範囲を超える差は上下限で打ち切られ、残りは次の delta で取り戻す",
    ),
    ({ seed }) => {
      // Arrange: 250µs 未満から 8.19 秒超までの間隔で、欠番・並べ替え・重複のある TSN
      const arrivals = randomTimedTwccArrivals(seededRandom(seed), steps);

      // Act: 受信し、送られた feedback を wire 形式から読み戻す
      const feedbacks = receiveTimedTwcc(arrivals);

      // Assert: 送信側と同じく基準時刻に delta を足し、packet ごとに受信時刻と比べる
      expect(feedbacks.length).toBeGreaterThan(0);
      for (const { twcc, highest, receivedAt } of feedbacks) {
        const received = twcc.packetResults.filter((r) => r.received);
        expect(twcc.recvDeltas).toHaveLength(received.length);
        const actual = received.map((r) => {
          const ext = highest + seqDelta(highest, r.sequenceNumber);
          expect(receivedAt.has(ext), `unknown TSN ${ext}`).toBe(true);
          return receivedAt.get(ext)!;
        });

        // Assert: 基準時刻は最初の packet の時刻を 64ms 単位で切り捨てた 24 bit 値
        const base = Math.floor(actual[0]! / 64_000) * 64_000;
        expect(twcc.referenceTime).toBe(
          (base % TWCC_REFERENCE_WRAP_US) / 64_000,
        );

        let reconstructed = base;
        let previousClamped = false;
        twcc.recvDeltas.forEach(({ delta }, i) => {
          // Assert: delta は、復元済みの時刻から見た差 (int16 の範囲に収めた値) に最も近い tick
          const wanted = actual[i]! - reconstructed;
          const limited = Math.min(
            MAX_DELTA_US,
            Math.max(MIN_DELTA_US, wanted),
          );
          expect(
            Math.abs(delta - limited),
            `packet ${i}: wanted ${wanted}, delta ${delta}`,
          ).toBeLessThanOrEqual(TICK_US / 2);
          reconstructed += delta;

          const clamped = Math.abs(actual[i]! - reconstructed) > TICK_US / 2;
          if (i > 0 && Math.abs(actual[i]! - actual[i - 1]!) < TICK_US) {
            timing.subTick++;
          }
          if (delta < 0) timing.negative++;
          if (clamped) timing.clamped++;
          if (previousClamped && !clamped) timing.recovered++;
          previousClamped = clamped;
        });
      }
      const wraps = (us: number) => Math.floor(us / TWCC_REFERENCE_WRAP_US);
      if (wraps(arrivals[0]!.atUs) !== wraps(arrivals.at(-1)!.atUs)) {
        timing.wrap++;
      }
    },
  );

  test.skipIf(seedSelected)(
    "twcc feedback の受信時刻: 250µs 未満の間隔、負の delta、打ち切りとその後の回復、基準時刻の折り返しが seed に含まれる",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(timing)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
