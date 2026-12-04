import { uint32Add } from "../../imports/common";

/**
 * Output RTP timestamps of the media packets a track **wrote** into the
 * sender (sent, or still queued for pacing / DTLS), as opposed to
 * `RtpContinuity`, which only knows the packets actually sent.
 *
 * A source switch drops the queued packets of the old source. When the writer
 * chose `timestampStep` as the real time between its last written packet and
 * the new source's first one (`MediaStreamTrack.notifySourceChanged` with
 * `timestampStep`, e.g. the file players' wallclock timeline), counting the
 * step from the last *sent* packet would put the new source behind real time
 * by the dropped duration, once per switch. This keeps the output timestamp
 * the last written packet would have had, so the step is counted from it.
 *
 * The offset of the current source is learnt from the first packet actually
 * sent (or set by a switch counted from here); until then {@link lastOutput}
 * is unknown and the caller falls back to the last sent packet.
 */
export class WrittenRtpTimeline {
  /** Input timestamp of the last packet written since the last switch. */
  private lastInput?: number;
  /** Output = input + offset for the current source; undefined = unknown. */
  private offset?: number;
  /** A switch counted from here, applied to the next written packet. */
  private pending?: { from: number; step: number };

  /** A media packet of the current source was accepted for sending. */
  written(inputTimestamp: number) {
    if (this.pending) {
      this.offset = uint32Add(
        uint32Add(this.pending.from, this.pending.step),
        -inputTimestamp,
      );
      this.pending = undefined;
    }
    this.lastInput = inputTimestamp;
  }

  /** A media packet of the current source was sent with `outputTimestamp`. */
  sent(inputTimestamp: number, outputTimestamp: number) {
    if (this.offset === undefined && this.pending === undefined) {
      this.offset = uint32Add(outputTimestamp, -inputTimestamp);
    }
  }

  /**
   * Output timestamp of the last written packet (or, when nothing was written
   * since the previous switch, the one that switch counted from).
   */
  lastOutput(): number | undefined {
    if (this.lastInput !== undefined && this.offset !== undefined) {
      return uint32Add(this.lastInput, this.offset);
    }
    if (this.lastInput === undefined) {
      return this.pending?.from;
    }
    return undefined;
  }

  /** A switch whose new source starts `step` after `from` (see {@link lastOutput}). */
  switchFrom(from: number, step: number) {
    this.lastInput = undefined;
    this.offset = undefined;
    this.pending = { from, step };
  }

  /** A switch counted from the last sent packet: relearn from the next send. */
  reset() {
    this.lastInput = undefined;
    this.offset = undefined;
    this.pending = undefined;
  }
}
