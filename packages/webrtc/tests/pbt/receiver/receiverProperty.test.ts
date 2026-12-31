import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { defaultPeerConfig, type PeerConfig } from "../../../src";
import { ReceiverTWCC } from "../../../src/media/receiver/receiverTwcc";
import { microTime } from "../../../src/utils";
import {
  collectReceivedRtp,
  createMediaRtpPacket,
  createPaddingOnlyRtpPacket,
  createVideoReceiver,
} from "../../media/rtpReceiverTestUtils";
import { decodeTwccFeedback } from "../../media/twccTestUtils";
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
const MAX_DELTA_US = 0x7fff * TICK_US;
/** Late arrivals correct a loss only within this many reported numbers. */
const CORRECTION_WINDOW = 256;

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
    /** Which feedback trigger sent it. */
    sentAt: number;
  }[] = [];
  let trigger = 0;
  const sendRtcp = async (packets: { serialize(): Buffer }[]) => {
    for (const packet of packets) {
      sent.push({
        packet,
        highest,
        receivedAt: new Map(receivedAt),
        sentAt: trigger,
      });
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
      trigger++;
      if (flush) (rx as any).sendTWCC();
      trigger++;
    }
    (rx as any).sendTWCC();
  } finally {
    clock.mockRestore();
  }
  return sent.map(({ packet, ...known }) => ({
    twcc: decodeTwccFeedback(packet),
    ...known,
  }));
}

describe("rtp receiver property", propertyOptions(), () => {
  let repeatedNumbers = 0;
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
      const pendingNumbers = new Set<number>();
      for (const { ext, flush } of arrivals) {
        if (pendingNumbers.has(ext & 0xffff)) repeatedNumbers++;
        pendingNumbers.add(ext & 0xffff);
        if (flush || pendingNumbers.size > 10) pendingNumbers.clear();
      }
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
          for (const r of decodeTwccFeedback(packet).packetResults) {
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
      expect([...receivedCount.keys()].sort((a, b) => a - b)).toEqual(
        arrivals.map((a) => a.ext),
      );
      expect([...receivedCount.values()].every((n) => n === 1)).toBe(true);
      // Assert: 最初と最後の間の欠番は未受信として報告され、受信した TSN は未受信にならない。
      //         例外は 1 つの報告窓（32767 件）以上続く欠落で、未受信として報告しなくてよい
      const first = arrivals[0]!.ext;
      const last = arrivals.at(-1)!.ext;
      // 番号は 100 万を超えることがあり、1 件ずつ expect すると時間切れになる
      const wrong = arrivals.filter((a) => reportedLost.has(a.ext));
      const unreported: number[] = [];
      for (let i = 1; i < arrivals.length; i++) {
        const prev = arrivals[i - 1]!.ext;
        if (arrivals[i]!.ext - prev - 1 >= 0x7fff) continue;
        for (let ext = prev + 1; ext < arrivals[i]!.ext; ext++) {
          if (!reportedLost.has(ext)) unreported.push(ext);
        }
      }
      expect(wrong.slice(0, 10), "received, reported lost").toEqual([]);
      expect(unreported.slice(0, 10), "lost, not reported").toEqual([]);
      expect([...reportedLost].every((e) => e > first && e < last)).toBe(true);
    },
  );

  test.skipIf(seedSelected)(
    "twcc feedback: 送信前に同じ 16 bit の番号が 2 回届く場面が seed に含まれる",
    () => {
      // Assert: 番号の重なりが実際に出た
      expect(repeatedNumbers).toBeGreaterThan(0);
    },
  );

  const timing = {
    subTick: 0,
    negative: 0,
    split: 0,
    wrap: 0,
    correction: 0,
    "correction of several numbers": 0,
  };
  test.each(cases)(
    title(
      "twcc feedback: 復元した受信時刻の誤差は常に 125µs 以下で、int16 の delta で表せない間隔では feedback を分け、遅着は未受信と報告した番号だけを 1 回訂正する",
    ),
    ({ seed }) => {
      // Arrange: 250µs 未満から 8.19 秒超までの間隔で、欠番・並べ替え・重複のある TSN
      const arrivals = randomTimedTwccArrivals(seededRandom(seed), steps);

      // Act: 受信し、送られた feedback を wire 形式から読み戻す
      const feedbacks = receiveTimedTwcc(arrivals);

      // Assert: 送信側と同じく基準時刻に delta を足し、packet ごとに受信時刻と比べる
      expect(feedbacks.length).toBeGreaterThan(0);
      let previous:
        | { sentAt: number; lastAt: number; next: number; correction: boolean }
        | undefined;
      /** 報告済みの番号と、最後に報告した状態 */
      const reported = new Map<number, boolean>();
      let firstReported: number | undefined;
      let frontier: number | undefined;
      for (const { twcc, highest, receivedAt, sentAt } of feedbacks) {
        const received = twcc.packetResults.filter((r) => r.received);
        expect(twcc.recvDeltas).toHaveLength(received.length);
        const actual = received.map((r) => {
          const ext = highest + seqDelta(highest, r.sequenceNumber);
          expect(receivedAt.has(ext), `unknown TSN ${ext}`).toBe(true);
          return receivedAt.get(ext)!;
        });

        // Assert: 通常の報告は前回の続きから始まり、訂正は窓の中の未受信だった番号だけを受信に変える
        const base16 = twcc.baseSequenceNumber;
        const firstExt = highest + seqDelta(highest, base16);
        const next = firstExt + twcc.packetStatusCount;
        const correction = frontier !== undefined && firstExt < frontier;
        firstReported ??= firstExt;
        if (correction) {
          expect(next).toBeLessThan(frontier!);
          expect(firstExt).toBeGreaterThanOrEqual(
            frontier! - CORRECTION_WINDOW,
          );
          expect(received).toHaveLength(twcc.packetStatusCount);
          for (let ext = firstExt; ext < next; ext++) {
            expect(reported.get(ext), `corrected TSN ${ext}`).toBe(false);
          }
          timing.correction++;
          if (received.length > 1) timing["correction of several numbers"]++;
        } else {
          expect(firstExt).toBe(frontier ?? firstExt);
          frontier = next;
        }
        twcc.packetResults.forEach((r, i) => {
          reported.set(firstExt + i, r.received);
        });

        // Assert: 基準時刻は最初の packet の時刻を 64ms 単位で切り捨てた 24 bit 値
        const base = Math.floor(actual[0]! / 64_000) * 64_000;
        expect(twcc.referenceTime).toBe(
          (base % TWCC_REFERENCE_WRAP_US) / 64_000,
        );

        // Assert: どの packet も、復元した時刻は実際の受信時刻から半 tick 以内
        let reconstructed = base;
        twcc.recvDeltas.forEach(({ delta }, i) => {
          reconstructed += delta;
          expect(
            Math.abs(actual[i]! - reconstructed),
            `packet ${i}: received ${actual[i]}, reconstructed ${reconstructed}`,
          ).toBeLessThanOrEqual(TICK_US / 2);
          if (i > 0 && Math.abs(actual[i]! - actual[i - 1]!) < TICK_US) {
            timing.subTick++;
          }
          if (delta < 0) timing.negative++;
        });

        // Assert: 同時に送った feedback のうち、同じ種類で番号が続くものを分けるのは、次の受信時刻に delta が届かないときだけ
        if (
          previous?.sentAt === sentAt &&
          previous.correction === correction &&
          previous.next === firstExt
        ) {
          const gap = Math.abs(actual[0]! - previous.lastAt);
          expect(gap).toBeGreaterThan(MAX_DELTA_US - TICK_US);
          timing.split++;
        }
        previous = { sentAt, lastAt: actual.at(-1)!, next, correction };
      }
      // Assert: 報告を始めた番号以降で届いた packet は、遅着も含めてすべて受信として終わる
      const arrived = new Set(arrivals.map((a) => a.ext));
      for (const [ext, isReceived] of reported) {
        expect(isReceived, `final status of TSN ${ext}`).toBe(arrived.has(ext));
      }
      for (const ext of arrived) {
        if (ext >= firstReported!) expect(reported.has(ext)).toBe(true);
      }
      const wraps = (us: number) => Math.floor(us / TWCC_REFERENCE_WRAP_US);
      if (wraps(arrivals[0]!.atUs) !== wraps(arrivals.at(-1)!.atUs)) {
        timing.wrap++;
      }
    },
  );

  test.skipIf(seedSelected)(
    "twcc feedback の受信時刻: 250µs 未満の間隔、負の delta、feedback の分割、基準時刻の折り返し、遅着の訂正が seed に含まれる",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(timing)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
