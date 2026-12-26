// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { BitWriter, getBit } from "../../../common/src/bits";

export type Extension = { id: number; payload: Buffer };

export const ExtensionProfiles = {
  OneByte: 0xbede, // 48862
  TwoByte: 0x1000, // 4096
} as const;
export type ExtensionProfile =
  (typeof ExtensionProfiles)[keyof typeof ExtensionProfiles];

/**
 * RFC 8285 limits of the two header extension forms: the one-byte form
 * (§4.2) carries IDs 1-14 (15 is reserved) and 1-16 data octets, the
 * two-byte form (§4.3) IDs 1-255 and 0-255 data octets. ID 0 is padding in
 * both.
 */
export const HeaderExtensionLimits = {
  oneByteMaxId: 14,
  oneByteMaxLength: 16,
  twoByteMaxId: 255,
  twoByteMaxLength: 255,
} as const;

/**
 * Whether `profile` is the RFC 8285 two-byte form: `0x100` followed by the
 * 4-bit "appbits" (§4.3), so 0x1000-0x100F.
 * @see tests/rtp/packet.test.ts "two-byte header の appbits (0x1001) も two-byte として読み書きする"
 */
export function isTwoByteExtensionProfile(profile: number) {
  return (profile & 0xfff0) === ExtensionProfiles.TwoByte;
}

/** The form `profile` serializes with: one-byte, two-byte or another profile. */
function extensionForm(profile: number) {
  if (profile === ExtensionProfiles.OneByte) return "oneByte";
  if (isTwoByteExtensionProfile(profile)) return "twoByte";
  return "other";
}

const seqNumOffset = 2;
const timestampOffset = 4;
const ssrcOffset = 8;
const csrcOffset = 12;
const csrcSize = 4;
const rtpFixedHeaderSize = 12;

/**
 * True when the packet is RFC 3550 padding-only (no media octets).
 *
 * Use only on the **canonical form after {@link RtpPacket.deSerialize}**, where
 * padding octets have already been stripped from `payload`. Do not use this on
 * the pre-send wire form where padding bytes are still in `payload`
 * (e.g. immediately after `appendRfc3550Padding`).
 */
export function isPaddingOnlyRtpPacket(packet: RtpPacket): boolean {
  return packet.header.padding === true && packet.payload.length === 0;
}

function assertRtpPacketLength(
  rawPacket: Buffer,
  minLength: number,
  message = "RTP packet too short",
) {
  if (rawPacket.length < minLength) {
    throw new Error(message);
  }
}

function applyRtpPaddingSize(
  header: RtpHeader,
  rawPacket: Buffer,
  validatePadding: boolean,
) {
  if (!header.padding) {
    header.paddingSize = 0;
    return;
  }
  header.paddingSize = rawPacket[rawPacket.length - 1];
  if (!validatePadding) {
    // SRTP pre-auth only: last octet is ciphertext, not padding length.
    return;
  }
  const remaining = rawPacket.length - header.payloadOffset;
  // RFC 3550 §5.1: padding length is 1..remaining (includes the length octet).
  if (header.paddingSize < 1 || header.paddingSize > remaining) {
    throw new Error("invalid RTP padding size");
  }
}

/*
 *  0                   1                   2                   3
 *  0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * |V=2|P|X|  CC   |M|     PT      |       sequence number         |
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * |                           timestamp                           |
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 * |           synchronization source (SSRC) identifier            |
 * +=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+=+
 * |            contributing source (CSRC) identifiers             |
 * |                             ....                              |
 * +-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
 */

export type RtpHeaderDeSerializeOptions = {
  /**
   * When true (default), RFC 3550 padding length is validated:
   * 1..`packet.length - payloadOffset`.
   *
   * Pass `false` only for SRTP pre-authentication header parse
   * (`parseSrtpRtpHeader`). The last octet is still ciphertext then, so it
   * is not the RFC 3550 padding-length field. After authentication,
   * `finalizeSrtpRtpHeader` / `RtpPacket.deSerialize` validate it.
   * Normal RTP parse (including `RtpPacket.deSerialize`) must leave this
   * unset or true; P=1 with paddingSize=0 must be rejected.
   */
  validatePadding?: boolean;
};

export class RtpHeader {
  version = 2;
  padding = false;
  paddingSize = 0;
  extension = false;
  marker = false;
  payloadOffset = 0;
  payloadType = 0;
  /**16bit, 初期値はランダムである必要があります*/
  sequenceNumber = 0;
  /**32bit microsec (milli/1000), 初期値はランダムである必要があります*/
  timestamp = 0;
  ssrc = 0;
  csrcLength = 0;
  csrc: number[] = [];
  extensionProfile: ExtensionProfile = ExtensionProfiles.OneByte;
  /**deserialize only */
  extensionLength?: number;
  extensions: Extension[] = [];
  constructor(props: Partial<RtpHeader> | undefined = undefined) {
    if (props === undefined) return;

    const keys = Object.keys(props);
    // Declared fields only (scriptc --lib cannot lower Object.assign);
    // `Object.keys` keeps Object.assign's own enumerable handling (including explicit `undefined`).
    if (keys.includes("version")) this.version = props.version!;
    if (keys.includes("padding")) this.padding = props.padding!;
    if (keys.includes("paddingSize")) this.paddingSize = props.paddingSize!;
    if (keys.includes("extension")) this.extension = props.extension!;
    if (keys.includes("marker")) this.marker = props.marker!;
    if (keys.includes("payloadOffset"))
      this.payloadOffset = props.payloadOffset!;
    if (keys.includes("payloadType")) this.payloadType = props.payloadType!;
    if (keys.includes("sequenceNumber")) {
      this.sequenceNumber = props.sequenceNumber!;
    }
    if (keys.includes("timestamp")) this.timestamp = props.timestamp!;
    if (keys.includes("ssrc")) this.ssrc = props.ssrc!;
    if (keys.includes("csrcLength")) this.csrcLength = props.csrcLength!;
    if (keys.includes("csrc")) this.csrc = props.csrc!;
    if (keys.includes("extensionProfile")) {
      this.extensionProfile = props.extensionProfile!;
    }
    if (keys.includes("extensionLength")) {
      this.extensionLength = props.extensionLength;
    }
    if (keys.includes("extensions")) this.extensions = props.extensions!;
  }

  static deSerialize(
    rawPacket: Buffer,
    options: RtpHeaderDeSerializeOptions = {},
  ) {
    assertRtpPacketLength(rawPacket, rtpFixedHeaderSize);
    const h = new RtpHeader();
    const v_p_x_cc = rawPacket[0];
    h.version = getBit(v_p_x_cc, 0, 2);
    h.padding = getBit(v_p_x_cc, 2) > 0;
    h.extension = getBit(v_p_x_cc, 3) > 0;
    h.csrcLength = getBit(v_p_x_cc, 4, 4);
    assertRtpPacketLength(
      rawPacket,
      rtpFixedHeaderSize + h.csrcLength * csrcSize,
    );
    const csrc: number[] = [];
    for (let i = 0; i < h.csrcLength; i++) {
      csrc.push(rawPacket.readUInt32BE(csrcOffset + i * csrcSize));
    }
    h.csrc = csrc;
    let currOffset = csrcOffset + h.csrcLength * csrcSize;

    const m_pt = rawPacket[1];
    h.marker = getBit(m_pt, 0) > 0;
    h.payloadType = getBit(m_pt, 1, 7);

    h.sequenceNumber = rawPacket.readUInt16BE(seqNumOffset);
    h.timestamp = rawPacket.readUInt32BE(timestampOffset);
    h.ssrc = rawPacket.readUInt32BE(ssrcOffset);

    const extensions: Extension[] = [];
    if (h.extension) {
      assertRtpPacketLength(rawPacket, currOffset + 4);
      h.extensionProfile = rawPacket.readUInt16BE(
        currOffset,
      ) as ExtensionProfile;
      currOffset += 2;
      const extensionLength = rawPacket.readUInt16BE(currOffset) * 4;
      h.extensionLength = extensionLength;
      currOffset += 2;
      assertRtpPacketLength(rawPacket, currOffset + extensionLength);

      switch (extensionForm(h.extensionProfile)) {
        // RFC 8285 RTP One Byte Header Extension
        case "oneByte":
          {
            const end = currOffset + extensionLength;
            while (currOffset < end) {
              if (rawPacket[currOffset] === 0x00) {
                currOffset++;
                continue;
              }

              const extId = rawPacket[currOffset] >> 4;
              const len =
                (rawPacket[currOffset] & (rawPacket[currOffset] ^ 0xf0)) + 1; // and not &^
              currOffset++;
              // RFC 8285 §4.2: ID 15 (reserved) and ID 0 with a non-zero
              // length field end the block; neither element is kept, and the
              // payload still starts after the whole block.
              // Test: tests/rtp/packet.test.ts "one-byte の ID 15 と、長さフィールドが 0 でない ID 0 の要素で拡張ブロックの解析を終え、payload はブロックの後から読む ($name)"
              if (extId === 0xf || extId === 0) {
                currOffset = end;
                break;
              }
              if (currOffset + len > end) {
                throw new Error("RTP header extension truncated");
              }
              const extension: Extension = {
                id: extId,
                payload: rawPacket.subarray(currOffset, currOffset + len),
              };
              extensions.push(extension);
              currOffset += len;
            }
          }
          break;
        // RFC 8285 RTP Two Byte Header Extension
        case "twoByte":
          {
            const end = currOffset + extensionLength;
            while (currOffset < end) {
              if (rawPacket[currOffset] === 0x00) {
                currOffset++;
                continue;
              }
              if (currOffset + 2 > end) {
                throw new Error("RTP header extension truncated");
              }
              const extId = rawPacket[currOffset];
              currOffset++;
              const len = rawPacket[currOffset];
              currOffset++;

              if (currOffset + len > end) {
                throw new Error("RTP header extension truncated");
              }
              const extension: Extension = {
                id: extId,
                payload: rawPacket.subarray(currOffset, currOffset + len),
              };
              extensions.push(extension);
              currOffset += len;
            }
          }
          break;
        default:
          {
            const extension: Extension = {
              id: 0,
              payload: rawPacket.subarray(
                currOffset,
                currOffset + extensionLength,
              ),
            };
            extensions.push(extension);
            currOffset += extension.payload.length;
          }
          break;
      }
    }
    h.extensions = extensions;
    h.payloadOffset = currOffset;
    if (h.payloadOffset > rawPacket.length) {
      throw new Error("RTP packet too short");
    }
    applyRtpPaddingSize(h, rawPacket, options.validatePadding !== false);

    return h;
  }

  get serializeSize() {
    const { csrc, extensionProfile, extensions } = this;

    let size = 12 + csrc.length * csrcSize;

    if (extensions.length > 0 || this.extension === true) {
      let extSize = 4;
      switch (extensionForm(extensionProfile)) {
        case "oneByte":
          for (const extension of extensions) {
            extSize += 1 + extension.payload.length;
          }
          break;
        case "twoByte":
          for (const extension of extensions) {
            extSize += 2 + extension.payload.length;
          }
          break;
        default:
          // RFC 3550 §5.3.1: a generic profile may carry an empty block.
          extSize += extensions[0]?.payload.length ?? 0;
      }
      size += Math.floor((extSize + 3) / 4) * 4;
    }

    return size;
  }

  serialize(size: number) {
    const buf = Buffer.alloc(size);
    let offset = 0;

    const v_p_x_cc = new BitWriter(8);
    v_p_x_cc.set(2, 0, this.version);
    if (this.padding) v_p_x_cc.set(1, 2, 1);
    if (this.extensions.length > 0) this.extension = true;
    if (this.extension) v_p_x_cc.set(1, 3, 1);
    v_p_x_cc.set(4, 4, this.csrc.length);
    buf.writeUInt8(v_p_x_cc.value, offset++);

    const m_pt = new BitWriter(8);
    if (this.marker) m_pt.set(1, 0, 1);
    m_pt.set(7, 1, this.payloadType);
    buf.writeUInt8(m_pt.value, offset++);

    buf.writeUInt16BE(this.sequenceNumber, seqNumOffset);
    offset += 2;
    buf.writeUInt32BE(this.timestamp, timestampOffset);
    offset += 4;
    buf.writeUInt32BE(this.ssrc, ssrcOffset);
    offset += 4;

    for (const csrc of this.csrc) {
      buf.writeUInt32BE(csrc, offset);
      offset += 4;
    }

    if (this.extension) {
      const extHeaderPos = offset;
      buf.writeUInt16BE(this.extensionProfile, offset);
      offset += 4;
      const startExtensionsPos = offset;

      switch (extensionForm(this.extensionProfile)) {
        case "oneByte":
          for (const extension of this.extensions) {
            if (extension.payload.length < 1) {
              throw new Error(
                "RTP one-byte header extension length must be at least 1 octet",
              );
            }
            // Test: tests/rtp/packet.test.ts "one-byte header に入らない ID や長さは書かずに例外にする ($name)"
            if (
              extension.id < 1 ||
              extension.id > HeaderExtensionLimits.oneByteMaxId ||
              extension.payload.length > HeaderExtensionLimits.oneByteMaxLength
            ) {
              throw new Error(
                `RTP one-byte header extension cannot carry id ${extension.id} with ${extension.payload.length} octets (RFC 8285: id 1-14, 1-16 octets); use the two-byte form`,
              );
            }
            buf.writeUInt8(
              (extension.id << 4) | (extension.payload.length - 1),
              offset++,
            );
            extension.payload.copy(buf, offset);
            offset += extension.payload.length;
          }
          break;
        case "twoByte": // 1バイトで収まらなくなった歴史的経緯
          for (const extension of this.extensions) {
            if (
              extension.id < 1 ||
              extension.id > HeaderExtensionLimits.twoByteMaxId ||
              extension.payload.length > HeaderExtensionLimits.twoByteMaxLength
            ) {
              throw new Error(
                `RTP two-byte header extension cannot carry id ${extension.id} with ${extension.payload.length} octets (RFC 8285: id 1-255, 0-255 octets)`,
              );
            }
            buf.writeUInt8(extension.id, offset++);
            buf.writeUInt8(extension.payload.length, offset++);
            extension.payload.copy(buf, offset);
            offset += extension.payload.length;
          }
          break;
        default: {
          // Test: tests/rtp/packet.test.ts "汎用 profile で拡張ブロックが空のヘッダーは長さ 0 の拡張として書き、読み戻せる"
          const block = this.extensions[0]?.payload ?? Buffer.alloc(0);
          if (block.length % 4 != 0) {
            throw new Error();
          }
          block.copy(buf, offset);
          offset += block.length;
        }
      }

      const extSize = offset - startExtensionsPos;
      const roundedExtSize = Math.trunc((extSize + 3) / 4) * 4;

      buf.writeUInt16BE(Math.trunc(roundedExtSize / 4), extHeaderPos + 2);
      // padding 4 bytes boundaries
      for (let i = 0; i < roundedExtSize - extSize; i++) {
        buf.writeUInt8(0, offset);
        offset++;
      }
    }
    this.payloadOffset = offset;
    return buf;
  }
}

export class RtpPacket {
  public header: RtpHeader;
  public payload: Buffer;

  constructor(header: RtpHeader, payload: Buffer) {
    this.header = header;
    this.payload = payload;
  }

  get serializeSize() {
    const paddingBytes = this.header.padding ? this.header.paddingSize : 0;
    return this.header.serializeSize + this.payload.length + paddingBytes;
  }

  clone() {
    const header = new RtpHeader();
    header.version = this.header.version;
    header.padding = this.header.padding;
    header.paddingSize = this.header.paddingSize;
    header.extension = this.header.extension;
    header.marker = this.header.marker;
    header.payloadOffset = this.header.payloadOffset;
    header.payloadType = this.header.payloadType;
    header.sequenceNumber = this.header.sequenceNumber;
    header.timestamp = this.header.timestamp;
    header.ssrc = this.header.ssrc;
    header.csrcLength = this.header.csrcLength;
    // The header is independent; the arrays and payload are shared.
    header.csrc = this.header.csrc;
    header.extensionProfile = this.header.extensionProfile;
    header.extensionLength = this.header.extensionLength;
    header.extensions = this.header.extensions;
    return new RtpPacket(header, this.payload);
  }

  serialize() {
    if (this.header.padding) {
      if (this.header.paddingSize < 1 || this.header.paddingSize > 255) {
        throw new Error("invalid RTP padding size");
      }
    }
    const buf = this.header.serialize(this.serializeSize);
    const { payloadOffset } = this.header;
    this.payload.copy(buf, payloadOffset);
    if (this.header.padding) {
      const paddingOffset = payloadOffset + this.payload.length;
      buf.writeUInt8(
        this.header.paddingSize,
        paddingOffset + this.header.paddingSize - 1,
      );
    }

    return buf;
  }

  static deSerialize(buf: Buffer) {
    const header = RtpHeader.deSerialize(buf);
    return new RtpPacket(
      header,
      buf.subarray(header.payloadOffset, buf.length - header.paddingSize),
    );
  }

  clear() {
    this.payload = null as any;
  }
}
