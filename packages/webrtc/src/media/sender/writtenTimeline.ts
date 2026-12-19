// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { uint32Add } from "../../imports/commonSansIo";

/**
 * Output RTP timestamps of the media a track wrote into the sender (sent or
 * still queued), so a `timestampStep` switch counts from the last written
 * packet (tests/media/rtpSender.test.ts "notifySourceChanged の timestampStep は、境界で捨てた送信キュー待ちのパケットも含めて最後に書き込んだパケットから数える"; tests/media/rtpSender.test.ts "切り替え直後の 1 パケット目が送信前に落ちても、2 件目は書き手の時計どおりの位置で送られ、次の切り替えはそこから step だけ進む"; tests/media/rtpSender.test.ts "送信しない方向の間に捨てた書き込みも、notifySourceChanged の timestampStep の基準に含める").
 * Cases: tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts "written timeline property".
 */
export class WrittenRtpTimeline {
  /** Input timestamp of the last packet written since the last switch. */
  private lastInput?: number;
  /** Output = input + offset, learnt from the first packet sent. */
  private offset?: number;
  /** Until the first send after a switch (tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts "切り替え直後の 1 件目が送信前に落ちたら、実際に最初に送ったパケットで offset を確定する"). */
  private provisionalOffset?: number;
  private pending?: { from: number; step: number };

  /** A media packet of the current source was accepted for sending. */
  written(inputTimestamp: number) {
    if (
      this.pending &&
      this.offset === undefined &&
      this.provisionalOffset === undefined
    ) {
      this.provisionalOffset = uint32Add(
        uint32Add(this.pending.from, this.pending.step),
        -inputTimestamp,
      );
    }
    this.lastInput = inputTimestamp;
  }

  /**
   * The switch to apply to the first packet sent after it, counted so that
   * the first packet written after it (maybe dropped) gets `from + step`.
   */
  rewriteFor(
    inputTimestamp: number,
  ): { from: number; step: number } | undefined {
    if (
      !this.pending ||
      this.offset !== undefined ||
      this.provisionalOffset === undefined
    ) {
      return undefined;
    }
    const output = uint32Add(this.provisionalOffset, inputTimestamp);
    return {
      from: this.pending.from,
      step: uint32Add(output, -this.pending.from),
    };
  }

  /** A media packet of the current source was sent with `outputTimestamp`. */
  sent(inputTimestamp: number, outputTimestamp: number) {
    if (this.offset === undefined) {
      this.offset = uint32Add(outputTimestamp, -inputTimestamp);
      this.provisionalOffset = undefined;
      this.pending = undefined;
    }
  }

  /** Output timestamp of the last written packet (tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts "書き込みのない切り替えが続けば、前の切り替えの基準を引き継ぐ"). */
  lastOutput(): number | undefined {
    if (this.lastInput === undefined) {
      return this.pending?.from;
    }
    const offset = this.offset ?? this.provisionalOffset;
    return offset === undefined ? undefined : uint32Add(this.lastInput, offset);
  }

  /** A switch whose new source starts `step` after `from`. */
  switchFrom(from: number, step: number) {
    this.lastInput = undefined;
    this.offset = undefined;
    this.provisionalOffset = undefined;
    this.pending = { from, step };
  }

  /** A switch counted from the last sent packet (tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts "reset の後は次の送信まで基準が分からない"). */
  reset() {
    this.lastInput = undefined;
    this.offset = undefined;
    this.provisionalOffset = undefined;
    this.pending = undefined;
  }
}
