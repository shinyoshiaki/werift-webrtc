import type { SeededRandom } from "../../../../pbt/src";
import { SRTP_REPLAY_WINDOW_SIZE } from "../../../src/imports/rtp";

/** What the network brings; `ext` is the sender's extended sequence number. */
export type NackArrival = {
  /** On the media SSRC, or on the RTX SSRC paired with it (`ssrc-group:FID`). */
  kind: "media" | "rtx";
  ext: number;
  /** The media jumps here; the numbers before were never sent. */
  jump?: boolean;
};

/**
 * Arrivals of one stream whose sender sent every number up to the newest one:
 * media with losses (up to 1,100 in a row), late or repeated media around the
 * edge of the SRTP replay window, and RTX of any number sent, also before the
 * first media packet, ahead of the media and older than the window. The
 * numbers may start just below the 16-bit wrap. Left out because 16 bits cannot
 * tell them from numbers ahead: RTX of a number almost one cycle old, and RTX
 * from before a jump once the numbers wrap after it. A third of the seeds jump
 * ahead by half the number space or more once, with the same keys.
 */
export function randomNackArrivals(
  rng: SeededRandom,
  length: number,
): NackArrival[] {
  const window = SRTP_REPLAY_WINDOW_SIZE;
  const jumpAt = rng.chance(0.33) ? rng.int(1, length) : -1;
  // 32,768 以上先への跳びを SRTP が通すのは、番号の最初の 1 周だけ
  const first =
    jumpAt >= 0
      ? rng.int(0, 5_000)
      : rng.chance(0.5)
        ? 0x10000 - rng.int(1, 2_000)
        : rng.int(0, 0x10000);
  const burstRate = rng.pick([0, 0.02, 0.1]);
  const lossRate = rng.pick([0, 0.1, 0.3]);
  const arrivals: NackArrival[] = [];
  /** 今の位置で最初に送った番号と、次に送る番号 */
  let start = first;
  let next = first;
  /** 届いた媒体の最大番号 */
  let highest = first - 1;
  let jumped = false;
  /** 送った番号に収める */
  const sent = (ext: number) => Math.min(next - 1, Math.max(start, ext));
  const edge = () => window + rng.int(-3, 4);

  while (arrivals.length < length) {
    if (arrivals.length === jumpAt) {
      jumped = true;
      start = next = highest + rng.pick([0x8000, rng.int(0x8001, 0xa000)]);
      highest = next++;
      arrivals.push({ kind: "media", ext: highest, jump: true });
      continue;
    }
    if (next > start && rng.chance(0.15)) {
      // 遅れた媒体と重複。窓の境界と直近
      const back = rng.chance(0.5) ? edge() : rng.int(0, 40);
      const ext = sent(highest - back);
      // まだ何も届いていなければ、これが最初の媒体になる
      highest = Math.max(highest, ext);
      arrivals.push({ kind: "media", ext });
      continue;
    }
    if (next > start && rng.chance(0.3)) {
      const ext = rng.pick([
        // 媒体より先、欠落の修復、窓の境界より古い番号、先すぎる番号
        () => highest + rng.int(1, 5),
        () => next - rng.int(1, 40),
        () => highest - edge(),
        () => highest + edge(),
        // 一周近く古い番号は、先の番号と区別できない
        () => rng.int(Math.max(start, next - 0xb000), next),
      ])();
      arrivals.push({ kind: "rtx", ext: sent(ext) });
      continue;
    }
    // 一周が近づくと、跳ぶ前の番号と先の番号の再送を区別できない
    const nearWrap = next > 0x10000 - 3_000;
    if (jumped && !nearWrap && rng.chance(0.03)) {
      // 跳ぶ前の番号の再送
      arrivals.push({ kind: "rtx", ext: first + rng.int(0, 50) });
      continue;
    }
    // 送信。欠落した番号は後から遅れて届くことも、再送されることもある
    const wrapping = jumped && nearWrap && next < 0x10000 + 1_100;
    if (!wrapping && rng.chance(burstRate)) next += rng.int(100, 1_100);
    const ext = next++;
    // 長い欠落の直後は、送った番号が媒体の最大よりずっと先になる
    if (rng.chance(Math.max(lossRate, burstRate * 3))) continue;
    highest = ext;
    arrivals.push({ kind: "media", ext });
  }
  return arrivals;
}
