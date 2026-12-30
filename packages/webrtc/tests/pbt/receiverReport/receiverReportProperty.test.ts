import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  RtcpPacketConverter,
  type RtcpReceiverInfo,
  type RtcpRrPacket,
  RtcpSenderInfo,
  RtcpSrPacket,
  type RtpPacket,
} from "../../../src";
import {
  ProtectionProfileAes128CmHmacSha1_80,
  SrtpAuthenticationError,
  SrtpReplayError,
  SrtpSession,
} from "../../../src/imports/rtp";
import type { RTCRtpReceiver } from "../../../src/media/rtpReceiver";
import {
  createMediaRtpPacket,
  createVideoReceiver,
} from "../../media/rtpReceiverTestUtils";
import {
  ARRIVAL_NOISE_MS,
  MAX_FORWARD_STEP,
  MAX_LATE,
  randomRestartSteps,
  randomSenderReportSteps,
  randomStreamSteps,
} from "./generator";

/**
 * Properties of the Receiver Reports an `RTCRtpReceiver` builds (RFC 3550
 * §6.4.1), read back from their wire form:
 *
 * - for any packets sent on 1 to 100 streams through real SRTP sessions
 *   (`receiverReport/generator.ts`: wraps, losses up to almost the whole
 *   sequence space, late packets, duplicates, new keys and restarted sequence
 *   numbers) the reports list every stream once, at most 31 per packet, and
 *   their loss and sequence fields equal the model of the packets SRTP
 *   delivered. The cumulative loss never exceeds the packets really lost
 *   (unless a stream went back with the same keys and caught up again), the
 *   highest sequence number never goes back, and the jitter stays within the
 *   noise of the arrival times;
 * - when the sender restarts its numbers, with new or the same keys, and
 *   packets overtake each other or a report is built at any position, every
 *   report states exactly the loss known from the numbers really sent: nothing
 *   for a run without loss, and no real loss is hidden, except that new keys
 *   start the interval of the loss fraction again. Going back with the same keys never passes SRTP and changes nothing;
 * - DLSR is the time since the last Sender Report, whatever the system clock
 *   is corrected to.
 *
 * CI runs `WERIFT_RECEIVER_REPORT_SEEDS` (default 60) seeds from
 * `WERIFT_RECEIVER_REPORT_SEED` (default 1), `WERIFT_RECEIVER_REPORT_STEPS`
 * (default 800) packets each. A failing title prints the replay environment.
 */

/** Act: Receiver Report を作り、packet ごとに wire 形式から読み戻す */
function readReports(receiver: RTCRtpReceiver): RtcpReceiverInfo[][] {
  return (receiver as any)
    .buildReceiverReports()
    .map(
      (rr: RtcpRrPacket) =>
        (RtcpPacketConverter.deSerialize(rr.serialize()) as [RtcpRrPacket])[0]
          .reports,
    );
}

/** SRTP が届けた packet の番号だけから、損失と最大番号を数える参照モデル。 */
class ReportModel {
  private expected = 0;
  private received = 0;
  private highest = 0;
  /** 今の位置で届いた最小の番号 */
  private lowest = 0;
  private newKeys = false;
  private prior = { expected: 0, received: 0 };

  rekey() {
    this.newKeys = true;
    // 損失の区間は、新しい鍵からやり直す
    this.prior = { expected: this.expected, received: this.received };
  }

  /** 最大番号が前進したか、再開で動いたか、動かなかったか */
  add(seq: number): "ahead" | "moved" | "behind" {
    this.received++;
    const ahead = (seq - (this.highest & 0xffff) + 0x10000) & 0xffff;
    if (this.received === 1) {
      this.highest = this.lowest = seq;
      this.expected = 1;
      return "ahead";
    }
    const forward = ahead > 0 && ahead <= MAX_FORWARD_STEP;
    const late = ahead === 0 || 0x10000 - ahead <= MAX_LATE;
    const moved = this.newKeys || (!forward && !late);
    this.newKeys = false;
    if (moved) {
      this.expected++;
      this.highest += ahead;
      this.lowest = this.highest;
      return "moved";
    }
    if (forward) {
      // 間の番号は損失
      this.expected += ahead;
      this.highest += ahead;
      return "ahead";
    }
    const behind = this.highest - (ahead === 0 ? 0 : 0x10000 - ahead);
    if (behind < this.lowest) {
      // 位置の 1 個目より前に送られ、追い越されたもの
      this.expected += this.lowest - behind;
      this.lowest = behind;
    }
    return "behind";
  }

  report() {
    const { received } = this;
    const interval = this.expected - this.prior.expected;
    const lost = interval - (received - this.prior.received);
    this.prior = { expected: this.expected, received };
    const cumulative = Math.max(0, this.expected - received);
    return {
      cumulative,
      lostInInterval: lost,
      fields: {
        fractionLost: lost > 0 ? Math.floor((lost * 256) / interval) : 0,
        packetsLost: Math.min(cumulative, 2 ** 23 - 1),
        highestSequence: this.highest,
      },
    };
  }
}

/**
 * 送信側が実際に送った番号から数える損失の正解。受信側の判定 (距離のしきい値) は
 * 使わず、どの packet がどの run かを知っている。run ごとに、届いた最小から最大
 * までの番号のうち、まだ届いていないものが損失。
 */
class SentRuns {
  private readonly runs: { low: number; high: number; received: number }[] = [];
  private prior = { expected: 0, received: 0 };

  deliver(seq: number, first: boolean) {
    if (first) {
      this.runs.push({ low: seq, high: seq, received: 1 });
      return;
    }
    const run = this.runs.at(-1)!;
    run.low = Math.min(run.low, seq);
    run.high = Math.max(run.high, seq);
    run.received++;
  }

  /** 鍵が入れ替わると、損失の区間をやり直す。累積は続く */
  rekey() {
    this.prior = this.total();
  }

  private total() {
    let expected = 0;
    let received = 0;
    for (const run of this.runs) {
      expected += run.high - run.low + 1;
      received += run.received;
    }
    return { expected, received };
  }

  report() {
    const { expected, received } = this.total();
    const interval = expected - this.prior.expected;
    const lost = interval - (received - this.prior.received);
    this.prior = { expected, received };
    return {
      fractionLost: lost > 0 ? Math.floor((lost * 256) / interval) : 0,
      packetsLost: expected - received,
    };
  }
}

/** Arrange: 送信側と受信側の SRTP。鍵は `rekey()` で入れ替わる */
function createSrtpPath(rng: SeededRandom) {
  const bytes = (n: number) =>
    Buffer.from(Array.from({ length: n }, () => rng.int(0, 256)));
  const newSession = () => {
    const local = [bytes(16), bytes(14)] as const;
    const keys = {
      localMasterKey: local[0],
      localMasterSalt: local[1],
      remoteMasterKey: local[0],
      remoteMasterSalt: local[1],
    };
    const profile = ProtectionProfileAes128CmHmacSha1_80;
    return {
      sender: new SrtpSession({ keys, profile }),
      receiver: new SrtpSession({ keys, profile }),
    };
  };
  let session = newSession();
  const seal = ({ payload, header }: RtpPacket) =>
    session.sender.encrypt(payload, header);
  /** 受信側の SRTP が捨てたら undefined */
  const open = (wire: Buffer) => {
    try {
      return session.receiver.decryptPacket(wire);
    } catch (error) {
      // 長い欠落の後は、受信側が推定する ROC が送信側と違うことがある
      if (
        error instanceof SrtpReplayError ||
        error instanceof SrtpAuthenticationError
      ) {
        return undefined;
      }
      throw error;
    }
  };
  return {
    seal,
    open,
    get receiver() {
      return session.receiver;
    },
    rekey() {
      session = newSession();
    },
    /** 暗号化して復号する。受信側の SRTP が捨てたら undefined */
    deliver(packet: RtpPacket, lost: number) {
      // 長い欠落の間も送信側は送っているので、その ROC を進める
      const { ssrc, sequenceNumber } = packet.header;
      for (let back = lost; back > MAX_FORWARD_STEP; ) {
        back -= MAX_FORWARD_STEP - 1;
        seal(
          createMediaRtpPacket({
            ssrc,
            sequenceNumber: (sequenceNumber - back) & 0xffff,
          }),
        );
      }
      return open(seal(packet));
    },
  };
}

describe("the receiver report (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_RECEIVER_REPORT",
    { seeds: 60, steps: 800 },
  );
  const coverage = {
    "sequence number cycle": 0,
    "partial loss": 0,
    "no loss": 0,
    "cumulative loss over the 24-bit field": 0,
    "2^23 packets lost between two reports": 0,
    "more than half the sequence space lost at once": 0,
    "more than 31 streams": 0,
    "DLSR after a system clock correction": 0,
    "jitter checked": 0,
    "packets SRTP rejected": 0,
    "restart behind with new keys": 0,
    "restart ahead with new keys": 0,
    "restart with the same keys": 0,
    "loss after a restart": 0,
    "first packet of a restart overtaken with new keys": 0,
    "first packet of a restart overtaken with the same keys": 0,
    "numbers skipped with new keys that continue": 0,
    "restart behind with the same keys": 0,
    "jump ahead by exactly half the numbers": 0,
  };

  test.each(cases)(
    title(
      "the reports list every stream and match the model of the packets SRTP delivered",
    ),
    ({ seed }) => {
      // Arrange: 実際の SRTP を通し、単調時計は packet の到着時刻に合わせる
      const rng = seededRandom(seed);
      const stream = randomStreamSteps(rng, steps);
      const path = createSrtpPath(rng);
      const { receiver, dtls } = createVideoReceiver();
      dtls.srtp = path.receiver;
      let nowMs = 0;
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => nowMs);
      const models = new Map<number, ReportModel>();
      const lost = new Map<number, number>();
      const highest = new Map<number, number>();
      const behind = new Map<number, number>();
      let rekeyed = new Set<number>();
      // 同じ鍵の再開のうち、受信側がまだ再開と確定していないもの
      const unseenRestart = new Set<number>();
      // SRTP が再開直後を捨て、後の packet が普通の前進に見えた stream。
      // timestamp の跳びが jitter に入るのは避けられない
      const hiddenRestart = new Set<number>();
      // 同じ鍵で後ろへ戻り、番号が追いついて replay window に入った stream。
      // window の中でまだ届いていない番号は、届くまで損失に見える
      const caughtUp = new Set<number>();

      try {
        stream.forEach((step, i) => {
          if (step.kind === "rekey") {
            // Act: 両側の SRTP の鍵を入れ替える
            path.rekey();
            dtls.srtp = path.receiver;
            rekeyed = new Set(models.keys());
            for (const model of models.values()) model.rekey();
            return;
          }
          // Act: 送信し、SRTP を通った packet だけを受信する
          const { ssrc, seq } = step;
          nowMs = step.atMs;
          if (step.restart) unseenRestart.add(ssrc);
          const packet = path.deliver(
            createMediaRtpPacket({
              ssrc,
              sequenceNumber: seq,
              timestamp: step.timestamp,
            }),
            step.lost,
          );
          lost.set(ssrc, (lost.get(ssrc) ?? 0) + step.lost + (packet ? 0 : 1));
          if (step.lost > 0x8000) {
            coverage["more than half the sequence space lost at once"]++;
          }
          if (packet) {
            receiver.handleRtpBySsrc(packet, {});
            const model = models.get(ssrc) ?? new ReportModel();
            models.set(ssrc, model);
            const moved = model.add(seq);
            if (unseenRestart.has(ssrc) && moved !== "behind") {
              unseenRestart.delete(ssrc);
              if (moved === "ahead") hiddenRestart.add(ssrc);
            } else if (unseenRestart.has(ssrc)) {
              caughtUp.add(ssrc);
            }
            if (rekeyed.delete(ssrc)) {
              const ahead = (seq - behind.get(ssrc)!) & 0xffff;
              if (ahead > 0x8000) coverage["restart behind with new keys"]++;
              else coverage["restart ahead with new keys"]++;
            } else if (moved === "moved") {
              coverage["restart with the same keys"]++;
            }
            behind.set(ssrc, seq);
          } else {
            coverage["packets SRTP rejected"]++;
          }
          if ((!step.report && i !== stream.length - 1) || !models.size) return;

          // Act: Receiver Report を読み戻す
          const packets = readReports(receiver);

          // Assert: 1 packet は 31 個以下で、すべての stream を 1 回ずつ報告する
          expect(packets.every((p) => p.length <= 31)).toBe(true);
          const blocks = packets.flat().sort((a, b) => a.ssrc - b.ssrc);
          // Assert: 読み戻した値がモデルと一致する
          const expected = [...models]
            .sort(([a], [b]) => a - b)
            .map(([ssrc, model]) => ({ ssrc, ...model.report() }));
          expect(
            blocks.map(
              ({ ssrc, fractionLost, packetsLost, highestSequence }) => ({
                ssrc,
                fractionLost,
                packetsLost,
                highestSequence,
              }),
            ),
            `step ${i}`,
          ).toEqual(expected.map(({ ssrc, fields }) => ({ ssrc, ...fields })));

          for (const block of blocks) {
            const at = `step ${i} ssrc ${block.ssrc}`;
            // Assert: 損失は実際に失った数を超えない (再開で跳んだ番号を含まない)
            if (!caughtUp.has(block.ssrc)) {
              expect(block.packetsLost, at).toBeLessThanOrEqual(
                lost.get(block.ssrc)!,
              );
            }
            // Assert: 最大番号は後退しない
            expect(block.highestSequence, at).toBeGreaterThanOrEqual(
              highest.get(block.ssrc) ?? 0,
            );
            highest.set(block.ssrc, block.highestSequence);
            // Assert: jitter は到着の揺らぎの範囲に収まる (丸めの 1 tick を含む)
            if (hiddenRestart.has(block.ssrc)) continue;
            expect(block.jitter, at).toBeLessThanOrEqual(
              ARRIVAL_NOISE_MS * 90 + 1,
            );
            coverage["jitter checked"]++;
          }

          if (models.size > 31) coverage["more than 31 streams"]++;
          for (const { cumulative, lostInInterval, fields } of expected) {
            const { fractionLost, highestSequence } = fields;
            if (highestSequence > 0xffff) coverage["sequence number cycle"]++;
            if (fractionLost > 0 && fractionLost < 255) {
              coverage["partial loss"]++;
            }
            if (cumulative === 0) coverage["no loss"]++;
            if (cumulative >= 2 ** 23) {
              coverage["cumulative loss over the 24-bit field"]++;
            }
            if (lostInInterval >= 2 ** 23) {
              coverage["2^23 packets lost between two reports"]++;
            }
          }
        });
      } finally {
        receiver.stop();
        clock.mockRestore();
      }
    },
  );

  test.each(cases)(
    title("a restart neither adds loss to any report nor hides a real one"),
    ({ seed }) => {
      // Arrange: 実際の SRTP を通す 1 本の stream
      const rng = seededRandom(seed);
      const stream = randomRestartSteps(rng, Math.min(steps, 300));
      const path = createSrtpPath(rng);
      const { receiver, dtls } = createVideoReceiver();
      dtls.srtp = path.receiver;
      const sent = new SentRuns();
      let lastSent = 0;

      try {
        stream.forEach((step, i) => {
          if (step.kind === "rekey") {
            // Act: 両側の SRTP の鍵を入れ替える
            path.rekey();
            dtls.srtp = path.receiver;
            sent.rekey();
            return;
          }
          const { restart, arrivals } = step;
          const skipped = step.sent[0] - lastSent - 1;
          if (restart === "newKeys" && i > 0 && skipped > 0 && skipped < 20) {
            coverage["numbers skipped with new keys that continue"]++;
          }
          if (restart === "ahead" && skipped === 0x7fff) {
            coverage["jump ahead by exactly half the numbers"]++;
          }
          if (restart !== "behind") lastSent = step.sent.at(-1)!;
          // Act: 送った順に暗号化し、届いた順に復号する
          const wires = new Map(
            step.sent.map((sequenceNumber) => [
              sequenceNumber,
              path.seal(createMediaRtpPacket({ sequenceNumber })),
            ]),
          );
          arrivals.forEach(({ seq, report }, n) => {
            const packet = path.open(wires.get(seq)!);
            const at = `step ${i} packet ${n}`;
            // Assert: 同じ鍵で後ろへ戻った packet だけを SRTP が捨てる
            expect(packet === undefined, at).toBe(restart === "behind");
            if (packet) {
              receiver.handleRtpBySsrc(packet, {});
              sent.deliver(seq, n === 0);
            } else {
              coverage["restart behind with the same keys"]++;
            }
            if (!report && (i < stream.length - 1 || n < arrivals.length - 1)) {
              return;
            }

            // Act: Receiver Report を読み戻す
            const [[block]] = readReports(receiver);

            // Assert: 区間の損失率も累積の損失も、実際に失った番号と一致する
            const { fractionLost, packetsLost, highestSequence } = block;
            expect({ fractionLost, packetsLost }, at).toEqual(sent.report());
            // Assert: 捨てられた packet は最大番号も動かさない
            if (restart === "behind") {
              expect(highestSequence & 0xffff, at).toBe(lastSent);
            }
            if (fractionLost > 0 && i > 0) coverage["loss after a restart"]++;
          });
          if (i > 0 && arrivals.some(({ seq }) => seq < arrivals[0].seq)) {
            if (restart === "newKeys") {
              coverage["first packet of a restart overtaken with new keys"]++;
            } else if (restart === "ahead") {
              coverage[
                "first packet of a restart overtaken with the same keys"
              ]++;
            }
          }
        });
      } finally {
        receiver.stop();
      }
    },
  );

  test.each(cases)(
    title("DLSR is the time since the last Sender Report"),
    ({ seed }) => {
      // Arrange: 単調時計とシステム時刻を別々に動かす
      const rng = seededRandom(seed);
      const streams = rng.int(1, 5);
      let nowMs = 1_000;
      let correctionMs = 0;
      const clocks = [
        vi.spyOn(performance, "now").mockImplementation(() => nowMs),
        vi
          .spyOn(Date, "now")
          .mockImplementation(() => 1.7e12 + nowMs + correctionMs),
      ];
      const { receiver } = createVideoReceiver();
      const lastReport = new Map<
        number,
        { atMs: number; correctionMs: number }
      >();
      try {
        for (let ssrc = 1; ssrc <= streams; ssrc++) {
          receiver.handleRtpBySsrc(createMediaRtpPacket({ ssrc }), {});
        }
        for (const step of randomSenderReportSteps(rng, 40, streams)) {
          // Act: SR の受信、経過、時刻の補正、報告のどれかを行う
          if (step.kind === "wait") nowMs += step.ms;
          else if (step.kind === "correct") correctionMs += step.ms;
          else if (step.kind === "sr") {
            receiver.handleRtcpPacket(
              new RtcpSrPacket({
                ssrc: step.ssrc,
                senderInfo: new RtcpSenderInfo({
                  ntpTimestamp: (2208988800n << 32n) | 0x10000n,
                  rtpTimestamp: 0,
                  packetCount: 0,
                  octetCount: 0,
                }),
              }),
            );
            lastReport.set(step.ssrc, { atMs: nowMs, correctionMs });
          } else {
            for (const { ssrc, dlsr } of readReports(receiver).flat()) {
              // Assert: 1/65536 秒単位の経過時間。SR を受けていなければ 0
              const sr = lastReport.get(ssrc);
              const elapsed = sr ? ((nowMs - sr.atMs) / 1000) * 65536 : 0;
              expect(Math.abs(dlsr - elapsed)).toBeLessThanOrEqual(1);
              if (sr && sr.correctionMs !== correctionMs) {
                coverage["DLSR after a system clock correction"]++;
              }
            }
          }
        }
      } finally {
        receiver.stop();
        for (const clock of clocks) clock.mockRestore();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered every boundary the properties are about",
    () => {
      // Assert: 境界の場面がすべて出た
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
