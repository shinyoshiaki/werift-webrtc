// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// RFC 9628 — RTP Payload Format for VP9 Video (Standards Track, March 2025)
// docs/rfc/rfc9628.txt
// (Supersedes draft-ietf-payload-vp9; implement against the RFC, not the draft.)
//
// Payload Descriptor first octet (RFC 9628):
//   I|P|L|F|B|E|V|Z
// Minimal packetizer subset (legal RFC profile):
//   I=L=F=V=Z=0, P=0 key / P=1 everything else, B=start of frame,
//   E=end of frame. Key or not comes from the caller, or from the frame's
//   uncompressed header when the caller does not say (parseVp9FrameHeader).
// Marker: last RTP packet of the frame.

import { BitWriter, getBit, paddingByte } from "../../../common/src/sansio";
import type { RtpHeader, RtpPacket } from "../rtp/rtp";
import { assertRtpCodecPayloadLength } from "./assertPayload";
import type { DePacketizerBase } from "./base";
import { PacketizerBase, type PacketizerBaseOptions } from "./base";

//          0 1 2 3 4 5 6 7
//         +-+-+-+-+-+-+-+-+
//         |I|P|L|F|B|E|V|Z| (REQUIRED)
//         +-+-+-+-+-+-+-+-+
//    I:   |M| PICTURE ID  | (REQUIRED)
//         +-+-+-+-+-+-+-+-+
//    M:   | EXTENDED PID  | (RECOMMENDED)
//         +-+-+-+-+-+-+-+-+
//    L:   | TID |U| SID |D| (Conditionally RECOMMENDED)
//         +-+-+-+-+-+-+-+-+                             -\
//    P,F: | P_DIFF      |N| (Conditionally REQUIRED)    - up to 3 times
//         +-+-+-+-+-+-+-+-+                             -/
//    V:   | SS            |
//         | ..            |
//         +-+-+-+-+-+-+-+-+

//          0 1 2 3 4 5 6 7
//         +-+-+-+-+-+-+-+-+
//         |I|P|L|F|B|E|V|Z| (REQUIRED)
//         +-+-+-+-+-+-+-+-+
//    I:   |M| PICTURE ID  | (RECOMMENDED)
//         +-+-+-+-+-+-+-+-+
//    M:   | EXTENDED PID  | (RECOMMENDED)
//         +-+-+-+-+-+-+-+-+
//    L:   | TID |U| SID |D| (Conditionally RECOMMENDED)
//         +-+-+-+-+-+-+-+-+
//         |   TL0PICIDX   | (Conditionally REQUIRED)
//         +-+-+-+-+-+-+-+-+
//    V:   | SS            |
//         | ..            |
//         +-+-+-+-+-+-+-+-+

export class Vp9RtpPayload implements DePacketizerBase {
  /**Picture ID (PID) present */
  iBit!: number;
  /**Inter-picture predicted frame */
  pBit!: number;
  /**Layer indices present */
  lBit!: number;
  /**Flexible mode */
  fBit!: number;
  /**Start of a frame */
  bBit!: number;
  /**End of a frame */
  eBit!: number;
  /**Scalability structure */
  vBit!: number;
  zBit!: number;
  m?: number;
  pictureId?: number;
  tid?: number;
  u?: number;
  sid?: number;
  /**inter_layer_predicted */
  d?: number;
  tl0PicIdx?: number;
  pDiff: number[] = [];
  n_s?: number;
  y?: number;
  g?: number;
  width: number[] = [];
  height: number[] = [];
  n_g = 0;
  pgT: number[] = [];
  pgU: number[] = [];
  pgP_Diff: number[][] = [];
  payload!: Buffer;

  static deSerialize(buf: Buffer) {
    const { p, offset } = Vp9RtpPayload.parseRtpPayload(buf);
    p.payload = buf.subarray(offset);
    return p;
  }

  static parseRtpPayload(buf: Buffer) {
    const p = new Vp9RtpPayload();
    let offset = 0;
    assertRtpCodecPayloadLength(buf, 1, "VP9", offset);

    p.iBit = getBit(buf[offset], 0); // PictureId present .
    p.pBit = getBit(buf[offset], 1); // Inter-picture predicted.
    p.lBit = getBit(buf[offset], 2); // Layer indices present.
    p.fBit = getBit(buf[offset], 3); // Flexible mode.
    p.bBit = getBit(buf[offset], 4); // Begins frame flag.
    p.eBit = getBit(buf[offset], 5); // Ends frame flag.
    p.vBit = getBit(buf[offset], 6); // Scalability structure present.
    p.zBit = getBit(buf[offset], 7); // Not used for inter-layer prediction
    offset++;

    if (p.iBit) {
      assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
      p.m = getBit(buf[offset], 0);

      if (p.m) {
        assertRtpCodecPayloadLength(buf, 2, "VP9", offset);
        const _7 = paddingByte(getBit(buf[offset], 1, 7));
        const _8 = paddingByte(buf[offset + 1]);
        p.pictureId = Number.parseInt(_7 + _8, 2);
        offset += 2;
      } else {
        p.pictureId = getBit(buf[offset], 1, 7);
        offset++;
      }
    }

    if (p.lBit) {
      assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
      p.tid = getBit(buf[offset], 0, 3);
      p.u = getBit(buf[offset], 3);
      p.sid = getBit(buf[offset], 4, 3);
      p.d = getBit(buf[offset], 7);
      offset++;
      if (p.fBit === 0) {
        assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
        p.tl0PicIdx = buf[offset];
        offset++;
      }
    }

    if (p.fBit && p.pBit) {
      for (;;) {
        assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
        p.pDiff.push(getBit(buf[offset], 0, 7));
        const n = getBit(buf[offset], 7);
        offset++;
        if (n === 0) break;
      }
    }

    // Scalability structure (SS):
    //
    //      +-+-+-+-+-+-+-+-+
    // V:   | N_S |Y|G|-|-|-|
    //      +-+-+-+-+-+-+-+-+              -|
    // Y:   |     WIDTH     | (OPTIONAL)    .
    //      +               +               .
    //      |               | (OPTIONAL)    .
    //      +-+-+-+-+-+-+-+-+               . N_S + 1 times
    //      |     HEIGHT    | (OPTIONAL)    .
    //      +               +               .
    //      |               | (OPTIONAL)    .
    //      +-+-+-+-+-+-+-+-+              -|
    // G:   |      N_G      | (OPTIONAL)
    //      +-+-+-+-+-+-+-+-+                           -|
    // N_G: |  T  |U| R |-|-| (OPTIONAL)                 .
    //      +-+-+-+-+-+-+-+-+              -|            . N_G times
    //      |    P_DIFF     | (OPTIONAL)    . R times    .
    //      +-+-+-+-+-+-+-+-+              -|           -|
    //
    if (p.vBit) {
      assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
      p.n_s = getBit(buf[offset], 0, 3);
      p.y = getBit(buf[offset], 3);
      p.g = getBit(buf[offset], 4);
      offset++;

      if (p.y) {
        for (let i = 0; i < (p.n_s ?? 0) + 1; i++) {
          assertRtpCodecPayloadLength(buf, 4, "VP9", offset);
          p.width.push(buf.readUInt16BE(offset));
          offset += 2;
          p.height.push(buf.readUInt16BE(offset));
          offset += 2;
        }
      }

      if (p.g) {
        assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
        p.n_g = buf[offset];
        offset++;
      }

      if (p.n_g > 0) {
        for (let i = 0; i < p.n_g; i++) {
          assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
          p.pgT.push(getBit(buf[offset], 0, 3));
          p.pgU.push(getBit(buf[offset], 3));
          const r = getBit(buf[offset], 4, 2);
          offset++;

          p.pgP_Diff[i] = [];
          if (r > 0) {
            for (let j = 0; j < r; j++) {
              assertRtpCodecPayloadLength(buf, 1, "VP9", offset);
              p.pgP_Diff[i].push(buf[offset]);
              offset++;
            }
          }
        }
      }
    }
    return { offset, p };
  }

  static isDetectedFinalPacketInSequence(header: RtpHeader) {
    return header.marker;
  }

  get isKeyframe() {
    return !!(!this.pBit && this.bBit && (!this.sid || !this.lBit));
  }

  get isPartitionHead() {
    return this.bBit && (!this.lBit || !this.d);
  }
}

/**
 * Kind of a VP9 frame, from its uncompressed header.
 * - `"key"`: key frame. Decoding can start here.
 * - `"intra-only"`: uses no reference frame itself, but does not reset the
 *   decoder: later frames may still refer to pictures before it.
 * - `"inter"`: predicted from reference frames.
 * - `"show-existing"`: `show_existing_frame=1`, displays an already decoded
 *   frame again.
 */
export type Vp9FrameType = "key" | "intra-only" | "inter" | "show-existing";

export type Vp9FrameHeader = {
  profile: 0 | 1 | 2 | 3;
  frameType: Vp9FrameType;
};

/** frame_sync_code of the VP9 uncompressed header. */
const VP9_SYNC_CODE = 0x498342;

/** Read up to 24 bits MSB first; undefined when the frame is too short. */
function readFrameBits(
  frame: Uint8Array,
  bitOffset: number,
  length: number,
): number | undefined {
  if (bitOffset + length > frame.length * 8) {
    return undefined;
  }
  let value = 0;
  for (let i = bitOffset; i < bitOffset + length; i++) {
    value = value * 2 + getBit(frame[i >> 3], i & 7);
  }
  return value;
}

/**
 * Read profile and frame type from a raw VP9 frame (no RTP payload
 * descriptor). Returns undefined when they cannot be determined (too short,
 * broken or encrypted data); never throws.
 *
 * Only the uncompressed header of the first frame is read, also when `frame`
 * is a superframe.
 *
 * The frame type is not the P bit of the RTP payload descriptor.
 * {@link Vp9Packetizer} sends P=0 for `"key"` and P=1 for all others,
 * `"intra-only"` included: receivers take P=0 for a position where decoding
 * can start.
 *
 * SVC: the header does not tell inter-layer prediction (same picture) from
 * inter-picture prediction, so an upper spatial layer of a key picture passed
 * on its own is reported as `"inter"`.
 */
export function parseVp9FrameHeader(
  frame: Uint8Array,
): Vp9FrameHeader | undefined {
  // frame_marker
  if (readFrameBits(frame, 0, 2) !== 0b10) {
    return undefined;
  }
  // profile_low_bit comes before profile_high_bit
  const profile = (getBit(frame[0], 3) * 2 + getBit(frame[0], 2)) as
    | 0
    | 1
    | 2
    | 3;
  let offset = 4;
  if (profile === 3) {
    // reserved_zero
    if (getBit(frame[0], offset) !== 0) {
      return undefined;
    }
    offset++;
  }

  // show_existing_frame, followed by frame_to_show_map_idx (3 bits) or by
  // frame_type, show_frame and error_resilient_mode (1 bit each)
  const flags = readFrameBits(frame, offset, 4);
  if (flags === undefined) {
    return undefined;
  }
  offset += 4;
  if ((flags & 0b1000) !== 0) {
    return { profile, frameType: "show-existing" };
  }
  const isKey = (flags & 0b0100) === 0;
  const showFrame = (flags & 0b0010) !== 0;
  const errorResilientMode = (flags & 0b0001) !== 0;

  if (!isKey) {
    if (showFrame) {
      // intra_only is not sent and inferred to be 0
      return { profile, frameType: "inter" };
    }
    const intraOnly = readFrameBits(frame, offset, 1);
    if (intraOnly === undefined) {
      return undefined;
    }
    offset++;
    if (intraOnly === 0) {
      return { profile, frameType: "inter" };
    }
    if (!errorResilientMode) {
      offset += 2; // reset_frame_context
    }
  }

  if (readFrameBits(frame, offset, 24) !== VP9_SYNC_CODE) {
    return undefined;
  }
  return { profile, frameType: isKey ? "key" : "intra-only" };
}

export type Vp9PacketizerOptions = PacketizerBaseOptions & {
  /**
   * Default for frames packetized without `frameType` / `isKeyframe`.
   * true: always P=0 (key). false: always P=1 (delta).
   * Omitted: P=0 only for frames whose header says key frame
   * (see {@link parseVp9FrameHeader}), P=1 for all others.
   */
  isKeyframe?: boolean;
};

/**
 * P bit of one frame (RFC 9628). Precedence: `frameType`, `isKeyframe`,
 * {@link Vp9PacketizerOptions.isKeyframe}, then the frame header.
 * An explicit value wins even when it contradicts the frame header.
 */
export type Vp9PacketizeOptions = {
  /** true → P=0 (key), false → P=1 (delta). undefined counts as omitted. */
  isKeyframe?: boolean;
  /** Same as isKeyframe true / false: "key" | "delta". Wins over isKeyframe. */
  frameType?: "key" | "delta";
};

/**
 * Packetize one VP9 frame with the minimal 1-byte descriptor (RFC 9628).
 * Picture ID / layer / SS extensions are not sent (legal optional subset).
 *
 * Without an explicit `frameType` / `isKeyframe` the P bit is taken from the
 * header of the frame. That is meant for single-layer streams: when spatial
 * layers are passed one by one, set it explicitly, because the header cannot
 * tell inter-layer from inter-picture prediction.
 */
export class Vp9Packetizer extends PacketizerBase<Vp9PacketizeOptions, Buffer> {
  /** undefined: decide from the frame header. */
  private readonly defaultIsKeyframe: boolean | undefined;

  constructor(options: Vp9PacketizerOptions = {}) {
    super(options);
    this.defaultIsKeyframe = options.isKeyframe;
  }

  packetize(
    data: Buffer,
    rtpTimestamp: number,
    options: Vp9PacketizeOptions = {},
  ): RtpPacket[] {
    if (data.length === 0) {
      return [];
    }
    const chunkSize = this.maxPayloadSize - 1;
    if (chunkSize <= 0) {
      throw new Error(
        `Vp9Packetizer: maxPayloadSize ${this.maxPayloadSize} too small for VP9 descriptor`,
      );
    }

    let isKeyframe = options.isKeyframe ?? this.defaultIsKeyframe;
    if (options.frameType === "key") isKeyframe = true;
    else if (options.frameType === "delta") isKeyframe = false;
    if (isKeyframe === undefined) {
      isKeyframe = parseVp9FrameHeader(data)?.frameType === "key";
    }

    // P=0 for key, P=1 for everything else (RFC 9628)
    const pBit = isKeyframe ? 0 : 1;

    const packets: RtpPacket[] = [];
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      const chunk = data.subarray(
        offset,
        Math.min(data.length, offset + chunkSize),
      );
      const isStart = offset === 0;
      const isEnd = offset + chunk.length >= data.length;
      // I|P|L|F|B|E|V|Z — only P, B, E set in the minimal form
      const descriptor = new BitWriter(8)
        .set(1, 0, 0) // I
        .set(1, 1, pBit) // P
        .set(1, 2, 0) // L
        .set(1, 3, 0) // F
        .set(1, 4, isStart ? 1 : 0) // B
        .set(1, 5, isEnd ? 1 : 0) // E
        .set(1, 6, 0) // V
        .set(1, 7, 0).buffer; // Z
      packets.push(
        this.buildPacket(
          Buffer.concat([descriptor, chunk]),
          rtpTimestamp,
          isEnd,
        ),
      );
    }
    return packets;
  }
}
