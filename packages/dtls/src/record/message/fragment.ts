// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/* eslint-disable @typescript-eslint/ban-ts-comment */

import type { HandshakeType } from "../../handshake/const";
import { dumpBuffer } from "../../helper";
import { binaryData } from "../../imports/commonSansIo";

const { decode, encode, types } = binaryData;

export class FragmentedHandshake {
  public msg_type: number;
  public length: number;
  public message_seq: number;
  public fragment_offset: number;
  public fragment_length: number;
  public fragment: Buffer;

  static readonly spec = {
    msg_type: types.uint8,
    length: types.uint24be,
    message_seq: types.uint16be,
    fragment_offset: types.uint24be,
    fragment_length: types.uint24be,
    fragment: types.buffer((context) => context.current.fragment_length),
  };

  constructor(
    msg_type: number,
    length: number,
    message_seq: number,
    fragment_offset: number,
    fragment_length: number,
    fragment: Buffer,
  ) {
    this.msg_type = msg_type;
    this.length = length;
    this.message_seq = message_seq;
    this.fragment_offset = fragment_offset;
    this.fragment_length = fragment_length;
    this.fragment = fragment;
  }

  /** Number fields and the hex-dumped fragment, for debug logs (unset fields are omitted). */
  get summary() {
    const summary: { [key: string]: number | string } = {};
    if (typeof this.msg_type === "number") summary.msg_type = this.msg_type;
    if (typeof this.length === "number") summary.length = this.length;
    if (typeof this.message_seq === "number") {
      summary.message_seq = this.message_seq;
    }
    if (typeof this.fragment_offset === "number") {
      summary.fragment_offset = this.fragment_offset;
    }
    if (typeof this.fragment_length === "number") {
      summary.fragment_length = this.fragment_length;
    }
    if (Buffer.isBuffer(this.fragment)) {
      summary.fragment = dumpBuffer(this.fragment);
    }
    return summary;
  }

  static createEmpty() {
    return new FragmentedHandshake(
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
  }

  static deSerialize(buf: Buffer) {
    return new FragmentedHandshake(
      //@ts-expect-error
      ...Object.values(decode(buf, FragmentedHandshake.spec)),
    );
  }

  serialize() {
    return encode(this, FragmentedHandshake.spec);
  }

  chunk(maxFragmentLength?: number): FragmentedHandshake[] {
    let start = 0;
    const totalLength = this.fragment.length;

    if (totalLength === 0)
      return [
        new FragmentedHandshake(
          this.msg_type,
          totalLength,
          this.message_seq,
          start,
          0,
          this.fragment,
        ),
      ];

    const fragments: FragmentedHandshake[] = [];
    if (!maxFragmentLength) {
      maxFragmentLength = 1280 - (20 + 8) - (1 + 3 + 2 + 3 + 3);
    }
    // loop through the message and fragment it
    while (start < totalLength) {
      // calculate maximum length, limited by MTU - IP/UDP headers - handshake overhead
      const fragmentLength = Math.min(maxFragmentLength, totalLength - start);
      // slice and dice
      const data = Buffer.from(
        this.fragment.slice(start, start + fragmentLength),
      );
      if (data.length <= 0) {
        // this shouldn't happen, but we don't want to introduce an infinite loop
        throw new Error(
          `Zero or less bytes processed while fragmenting handshake message.`,
        );
      }
      // create the message
      fragments.push(
        new FragmentedHandshake(
          this.msg_type,
          totalLength,
          this.message_seq,
          start,
          data.length,
          data,
        ),
      );
      // step forward by the actual fragment length
      start += data.length;
    }

    return fragments;
  }

  static assemble(messages: FragmentedHandshake[]): FragmentedHandshake {
    // cannot reassemble empty arrays
    if (!messages?.length) {
      throw new Error("cannot reassemble handshake from empty array");
    }

    // sort by fragment start
    messages = messages.sort((a, b) => a.fragment_offset - b.fragment_offset);
    // combine into a single buffer
    const combined = Buffer.alloc(messages[0].length);
    for (const msg of messages) {
      msg.fragment.copy(combined, msg.fragment_offset);
    }

    // and return the complete message
    return new FragmentedHandshake(
      messages[0].msg_type,
      messages[0].length,
      messages[0].message_seq,
      0,
      combined.length,
      combined,
    );
  }

  static findAllFragments(
    fragments: FragmentedHandshake[],
    type: HandshakeType,
  ): FragmentedHandshake[] {
    const reference = fragments.find((v) => v.msg_type === type);
    if (!reference) return [];

    // ignore empty arrays
    if (!fragments?.length) return [];

    // return all fragments with matching msg_type, message_seq and total length
    return fragments.filter((f) => {
      return (
        f.msg_type === reference.msg_type &&
        f.message_seq === reference.message_seq &&
        f.length === reference.length
      );
    });
  }
}
