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
 *   delivered. The cumulative loss never exceeds the packets really lost, the
 *   highest sequence number never goes back, and the jitter stays within the
 *   noise of the arrival times;
 * - when the sender restarts its numbers, with new or the same keys, and a
 *   report is built at any position, every report states exactly the loss known
 *   from the numbers really sent: nothing for a run without loss, not even in
 *   one interval, and no real loss before or after the restart is hidden;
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
  /** 最大番号からも互いにも近くない、まだ再開と確定していない packet */
  private far?: { first: number; last: number; received: number };
  private newKeys = false;
  private prior = { expected: 0, received: 0 };

  rekey() {
    this.newKeys = true;
  }

  /** 最大番号が前進したか、再開で動いたか、動かなかったか */
  add(seq: number): "ahead" | "moved" | "behind" {
    this.received++;
    const ahead = (seq - (this.highest & 0xffff) + 0x10000) & 0xffff;
    if (this.received === 1) {
      this.highest = seq;
      this.expected = 1;
      return "ahead";
    }
    let moved = this.newKeys;
    this.newKeys = false;
    if (moved) {
      this.expected += 1 + this.farSpan();
    } else if (ahead > 0 && ahead <= MAX_FORWARD_STEP + 1) {
      // 前進: 間の番号は損失
      this.expected += ahead;
    } else if (ahead === 0 || 0x10000 - ahead <= MAX_LATE) {
      return "behind";
    } else if (this.far && seq === ((this.far.last + 1) & 0xffff)) {
      moved = true;
      this.expected += this.farSpan() + 1;
    } else {
      const { far } = this;
      const fromFirst = far ? ((seq - far.first) << 16) >> 16 : 0;
      const fromLast = far ? ((seq - far.last) << 16) >> 16 : 0;
      if (far && Math.abs(fromLast) <= MAX_LATE) {
        if (fromFirst < 0) far.first = seq;
        if (fromLast > 0) far.last = seq;
        far.received++;
      } else {
        this.far = { first: seq, last: seq, received: 1 };
      }
      return "behind";
    }
    this.far = undefined;
    this.highest += ahead;
    return moved ? "moved" : "ahead";
  }

  /** 確定していない packet が占める番号の数 */
  private farSpan() {
    if (!this.far) return 0;
    return ((this.far.last - this.far.first) & 0xffff) + 1;
  }

  report() {
    // 確定していない packet は、期待にも受信にもまだ数えない
    const received = this.received - (this.far?.received ?? 0);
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
 * 使わない。run は、鍵が変わった直後か、届いた最大番号の次が届いたときに確定する。
 * 確定するまで、その run は期待にも受信にも数えない。
 */
class SentRuns {
  private known = { expected: 0, received: 0 };
  private prior = { expected: 0, received: 0 };
  private pending?: { first: number; last: number; received: number };
  private last = 0;

  /** 鍵が変わったら、前の run はもう続かない */
  settle() {
    if (!this.pending) return;
    const { first, last, received } = this.pending;
    this.known.expected += last - first + 1;
    this.known.received += received;
    this.last = last;
    this.pending = undefined;
  }

  deliver(seq: number, start: boolean, newKeys: boolean) {
    if (start) {
      this.settle();
      this.pending = { first: seq, last: seq, received: 1 };
      if (newKeys) this.settle();
    } else if (this.pending) {
      const confirmed = seq === this.pending.last + 1;
      this.pending.last = seq;
      this.pending.received++;
      if (confirmed) this.settle();
    } else {
      this.known.expected += seq - this.last;
      this.known.received++;
      this.last = seq;
    }
  }

  get waiting() {
    return this.pending !== undefined;
  }

  report() {
    const { expected, received } = this.known;
    const interval = expected - this.prior.expected;
    const lost = interval - (received - this.prior.received);
    this.prior = { ...this.known };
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
  return {
    get receiver() {
      return session.receiver;
    },
    rekey() {
      session = newSession();
    },
    /** 暗号化して復号する。受信側の SRTP が捨てたら undefined */
    deliver(packet: RtpPacket, lost: number) {
      const seal = ({ payload, header }: RtpPacket) =>
        session.sender.encrypt(payload, header);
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
      const wire = seal(packet);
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
    "report before a restart is confirmed": 0,
    "report before a restart is confirmed, after a real loss": 0,
    "new keys before a restart is confirmed": 0,
    "loss inside a restart that is not confirmed": 0,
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
            expect(block.packetsLost, at).toBeLessThanOrEqual(
              lost.get(block.ssrc)!,
            );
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
      let newKeys = true;
      let lostBefore = 0;

      try {
        stream.forEach((step, i) => {
          if (step.kind === "rekey") {
            // Act: 両側の SRTP の鍵を入れ替える
            if (sent.waiting) {
              coverage["new keys before a restart is confirmed"]++;
            }
            path.rekey();
            dtls.srtp = path.receiver;
            newKeys = true;
            return;
          }
          // Act: 送信し、失わない packet はすべて受信する
          const packet = path.deliver(
            createMediaRtpPacket({ sequenceNumber: step.seq }),
            0,
          );
          if (step.lost) {
            lostBefore++;
            if (sent.waiting) {
              coverage["loss inside a restart that is not confirmed"]++;
            }
          } else {
            receiver.handleRtpBySsrc(packet!, {});
            sent.deliver(step.seq, step.start, newKeys);
            newKeys = false;
          }
          if (!step.report && i !== stream.length - 1) return;

          // Act: Receiver Report を読み戻す
          const [[block]] = readReports(receiver);

          // Assert: 区間の損失率も累積の損失も、実際に失った番号と一致する
          const { fractionLost, packetsLost } = block;
          expect({ fractionLost, packetsLost }, `step ${i}`).toEqual(
            sent.report(),
          );
          if (sent.waiting) {
            coverage["report before a restart is confirmed"]++;
            if (lostBefore > 0) {
              coverage[
                "report before a restart is confirmed, after a real loss"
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
