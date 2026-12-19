// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// RFC 3640 — RTP Payload Format for Transport of MPEG-4 Elementary Streams
// AAC high bit-rate mode (mode=AAC-hbr), §3.3.6:
//   AU-header = AU-size (13 bit) + AU-Index/delta (3 bit) = 16 bits per AU
//
// AU-size (RFC 3640 §3.2.1.1 — authoritative over any conflicting task notes):
//   "Indicates the size in octets of the associated Access Unit"
//   NOT (octets − 1). Max AU size in aac-hbr is 8191 octets (2^13 − 1).
//
// CTS/DTS: not used by default aac-hbr SDP (sizeLength=13, indexLength=3).
// Optional CTS/DTS fields can be parsed when AacHbrDepacketizerOptions are set
// (generic / extended AU-header layouts). Presence is also reported when the
// AU-headers-length cannot be explained by pure 16-bit hbr headers alone.
//
// Fragmentation (§3.2.3.1): every fragment carries an AU Header Section whose
// AU-size is the size of the complete AU; the data section holds that
// fragment's slice. Marker is set on the last fragment only. Packets holding
// different AUs must have different timestamps, so multi-AU splits advance
// the timestamp by `auDurationInSamples` (default 1024 for AAC-LC).
// Registry name: MPEG4-GENERIC (SDP encoding name).

import type { RtpHeader, RtpPacket } from "../rtp/rtp";
import type { DePacketizerBase } from "./base";
import { PacketizerBase, type PacketizerBaseOptions } from "./base";

/** SDP encoding name for RFC 3640 mpeg4-generic. */
export const MPEG4_GENERIC_ENCODING_NAME = "MPEG4-GENERIC";

/** AAC-hbr default AU-header layout (RFC 3640 §3.3.6). */
export const AAC_HBR_SIZE_LENGTH = 13;
export const AAC_HBR_INDEX_LENGTH = 3;
export const AAC_HBR_INDEX_DELTA_LENGTH = 3;
export const AAC_HBR_AU_HEADER_BITS =
  AAC_HBR_SIZE_LENGTH + AAC_HBR_INDEX_LENGTH; // 16

/** Fragment accumulator prefix: 4-byte expected AU size (BE) + data. */
const FRAG_SIZE_PREFIX = 4;

/**
 * Options for extended AU-header parsing beyond default aac-hbr (size+index).
 * Default aac-hbr does not include CTS/DTS; pass these when SDP signals them
 * (e.g. generic mode with CTSDeltaLength / DTSDeltaLength).
 */
export type AacHbrDepacketizerOptions = {
  /**
   * When true, each AU-header after size+index includes CTS-flag (1 bit) and
   * optionally CTS-delta / DTS-flag / DTS-delta when flags are set (RFC 3640 §3.2.1.1).
   */
  ctsDtsPresent?: boolean;
  /** Bit length of CTS-delta when CTS-flag=1 (default 14). */
  ctsDeltaLength?: number;
  /** Bit length of DTS-delta when DTS-flag=1 (default 14). */
  dtsDeltaLength?: number;
};

export type AuHeader = {
  /**
   * Access Unit size in octets (RFC 3640 AU-size).
   * This is the byte count itself, not (bytes − 1).
   */
  size: number;
  /** AU-Index (first) or AU-Index-delta (subsequent). */
  index: number;
  /** True when CTS-flag was present and set (extended parse only). */
  hasCts?: boolean;
  ctsDelta?: number;
  /** True when DTS-flag was present and set (extended parse only). */
  hasDts?: boolean;
  dtsDelta?: number;
};

/**
 * AAC-hbr RTP payload (RFC 3640 §3.3.6).
 * deSerialize validates AU-headers-length and AU sizes before concatenation.
 */
export class AacHbrRtpPayload implements DePacketizerBase {
  payload!: Buffer;
  fragment?: Buffer;
  auHeaders: AuHeader[] = [];
  isContinuationFragment = false;
  /**
   * True when AU-headers-length is not explained by pure aac-hbr 16-bit headers
   * alone (optional CTS/DTS or other fields may be present). See RFC 3640 §3.2.1.
   */
  optionalAuHeaderFieldsDetected = false;

  /**
   * @param buf RTP payload
   * @param fragment prior fragment accumulator (length-prefixed internal form)
   * @param options extended AU-header layout (CTS/DTS); default = aac-hbr only
   */
  static deSerialize(
    buf: Buffer,
    fragment?: Buffer,
    options: AacHbrDepacketizerOptions = {},
  ): AacHbrRtpPayload {
    const result = new AacHbrRtpPayload();

    if (buf.length < 2) {
      throw new Error(
        `AAC AU Header Section too short: expected at least 2 bytes, got ${buf.length}`,
      );
    }

    // AU-headers-length is in bits (RFC 3640 §3.2.1)
    const auHeadersLengthBits = buf.readUInt16BE(0);
    if (auHeadersLengthBits < 16) {
      throw new Error(
        `AAC AU-headers-length too small: ${auHeadersLengthBits} bits (minimum 16 for hbr)`,
      );
    }
    if (!options.ctsDtsPresent && auHeadersLengthBits % 16 !== 0) {
      throw new Error(
        `AAC AU-headers-length must be a multiple of 16, got ${auHeadersLengthBits}`,
      );
    }

    const auHeadersLengthBytes = Math.ceil(auHeadersLengthBits / 8);
    const headerSectionEnd = 2 + auHeadersLengthBytes;
    if (headerSectionEnd > buf.length) {
      throw new Error(
        `AAC AU Header Section exceeds buffer: need ${headerSectionEnd}, have ${buf.length}`,
      );
    }

    const headerBytes = buf.subarray(2, headerSectionEnd);
    const { headers, optionalFieldsDetected } = parseAuHeaders(
      headerBytes,
      auHeadersLengthBits,
      options,
    );
    result.auHeaders = headers;
    result.optionalAuHeaderFieldsDetected = optionalFieldsDetected;

    const dataSection = buf.subarray(headerSectionEnd);
    let totalSize = 0;
    for (const h of headers) {
      totalSize += h.size;
    }

    // Continuation of a fragmented AU: the header repeats the full AU-size.
    // A packet that is itself a complete AU (or the start of a different AU)
    // means the pending fragment's tail was lost, so drop the stale fragment
    // and parse this packet on its own (RFC 3640 §3.2.1.1).
    const pendingExpected =
      fragment && fragment.length >= FRAG_SIZE_PREFIX
        ? fragment.readUInt32BE(0)
        : undefined;
    const isContinuation =
      pendingExpected !== undefined &&
      headers.length === 1 &&
      headers[0].size === pendingExpected &&
      dataSection.length > 0 &&
      fragment!.length - FRAG_SIZE_PREFIX + dataSection.length <=
        pendingExpected;
    if (isContinuation) {
      result.isContinuationFragment = true;
      const acc = Buffer.concat([
        fragment!.subarray(FRAG_SIZE_PREFIX),
        dataSection,
      ]);
      if (acc.length === pendingExpected) {
        result.payload = acc;
      } else {
        result.fragment = packFragment(pendingExpected, acc);
      }
      return result;
    }

    // First fragment of a single AU: AU-size is full size, data is partial
    // RFC 3640 §3.2.1.1
    if (headers.length === 1 && dataSection.length < headers[0].size) {
      if (dataSection.length === 0) {
        throw new Error("AAC fragmented AU with empty data section");
      }
      result.fragment = packFragment(headers[0].size, dataSection);
      return result;
    }

    if (totalSize > dataSection.length) {
      throw new Error(
        `AAC AU sizes exceed data section: headers sum ${totalSize}, data ${dataSection.length}`,
      );
    }
    if (totalSize < dataSection.length) {
      throw new Error(
        `AAC data section has surplus bytes: headers sum ${totalSize}, data ${dataSection.length}`,
      );
    }

    if (headers.length === 1) {
      result.payload = Buffer.from(dataSection.subarray(0, headers[0].size));
    } else {
      const parts: Buffer[] = [];
      let offset = 0;
      for (const h of headers) {
        parts.push(dataSection.subarray(offset, offset + h.size));
        offset += h.size;
      }
      result.payload = Buffer.concat(parts);
    }

    return result;
  }

  static isDetectedFinalPacketInSequence(header: RtpHeader) {
    return header.marker;
  }

  get isKeyframe() {
    return true;
  }
}

function packFragment(expectedSize: number, data: Buffer): Buffer {
  const prefix = Buffer.alloc(FRAG_SIZE_PREFIX);
  prefix.writeUInt32BE(expectedSize, 0);
  return Buffer.concat([prefix, data]);
}

function parseAuHeaders(
  headerBytes: Buffer,
  lengthBits: number,
  options: AacHbrDepacketizerOptions,
): { headers: AuHeader[]; optionalFieldsDetected: boolean } {
  const headers: AuHeader[] = [];
  let bitPos = 0;
  let isFirst = true;
  let optionalFieldsDetected = false;

  if (options.ctsDtsPresent) {
    // Extended AU-header: size + index + CTS-flag [+ CTS-delta] + DTS-flag [+ DTS-delta]
    while (bitPos + AAC_HBR_AU_HEADER_BITS + 2 <= lengthBits) {
      const size = readBits(headerBytes, bitPos, AAC_HBR_SIZE_LENGTH);
      bitPos += AAC_HBR_SIZE_LENGTH;
      const indexLen = isFirst
        ? AAC_HBR_INDEX_LENGTH
        : AAC_HBR_INDEX_DELTA_LENGTH;
      const index = readBits(headerBytes, bitPos, indexLen);
      bitPos += indexLen;

      const header: AuHeader = { size, index };

      const ctsFlag = readBits(headerBytes, bitPos, 1);
      bitPos += 1;
      header.hasCts = ctsFlag === 1;
      if (ctsFlag === 1) {
        const ctsLen = options.ctsDeltaLength ?? 14;
        if (bitPos + ctsLen > lengthBits) {
          throw new Error("AAC AU-header CTS-delta exceeds AU-headers-length");
        }
        header.ctsDelta = readBits(headerBytes, bitPos, ctsLen);
        bitPos += ctsLen;
      }

      if (bitPos >= lengthBits) {
        throw new Error("AAC AU-header missing DTS-flag after CTS fields");
      }
      const dtsFlag = readBits(headerBytes, bitPos, 1);
      bitPos += 1;
      header.hasDts = dtsFlag === 1;
      if (dtsFlag === 1) {
        const dtsLen = options.dtsDeltaLength ?? 14;
        if (bitPos + dtsLen > lengthBits) {
          throw new Error("AAC AU-header DTS-delta exceeds AU-headers-length");
        }
        header.dtsDelta = readBits(headerBytes, bitPos, dtsLen);
        bitPos += dtsLen;
      }

      headers.push(header);
      isFirst = false;
      optionalFieldsDetected = true;
    }
    // AU-headers-length is an exact bit count; only the trailing padding
    // (outside the length) may be unused.
    if (bitPos !== lengthBits) {
      throw new Error(
        `AAC AU-headers-length ${lengthBits} does not match parsed AU-headers (${bitPos} bits)`,
      );
    }
  } else {
    // Default aac-hbr: fixed 16-bit AU-headers (RFC 3640 §3.3.6)
    while (bitPos + AAC_HBR_AU_HEADER_BITS <= lengthBits) {
      const size = readBits(headerBytes, bitPos, AAC_HBR_SIZE_LENGTH);
      bitPos += AAC_HBR_SIZE_LENGTH;
      const index = readBits(
        headerBytes,
        bitPos,
        isFirst ? AAC_HBR_INDEX_LENGTH : AAC_HBR_INDEX_DELTA_LENGTH,
      );
      bitPos += isFirst ? AAC_HBR_INDEX_LENGTH : AAC_HBR_INDEX_DELTA_LENGTH;
      headers.push({ size, index });
      isFirst = false;
    }
    // Remaining non-padding bits imply optional fields not consumed by hbr layout
    // (padding is at most 7 zero bits at end of AU Header Section — §3.2.1)
    const remaining = lengthBits - bitPos;
    if (remaining > 7) {
      optionalFieldsDetected = true;
    } else if (remaining > 0) {
      // Verify padding bits are zero when present
      const pad = readBits(headerBytes, bitPos, remaining);
      if (pad !== 0) {
        optionalFieldsDetected = true;
      }
    }
  }

  if (headers.length === 0) {
    throw new Error("AAC AU Header Section contained no AU-headers");
  }
  return { headers, optionalFieldsDetected };
}

/** Read `length` bits from `buf` starting at bit offset `bitPos` (MSB first). */
function readBits(buf: Buffer, bitPos: number, length: number): number {
  let value = 0;
  for (let i = 0; i < length; i++) {
    const absBit = bitPos + i;
    const byteIndex = absBit >> 3;
    const bitInByte = 7 - (absBit & 7);
    if (byteIndex >= buf.length) {
      throw new Error("AAC AU-header bit read past end of buffer");
    }
    const bit = (buf[byteIndex] >> bitInByte) & 1;
    value = (value << 1) | bit;
  }
  return value;
}

/** Write `length` bits of `value` into `buf` starting at bit offset `bitPos`. */
function writeBits(
  buf: Buffer,
  bitPos: number,
  length: number,
  value: number,
): void {
  for (let i = 0; i < length; i++) {
    const absBit = bitPos + i;
    const byteIndex = absBit >> 3;
    const bitInByte = 7 - (absBit & 7);
    const bit = (value >> (length - 1 - i)) & 1;
    if (bit) {
      buf[byteIndex] |= 1 << bitInByte;
    }
  }
}

export type AacHbrPacketizerOptions = PacketizerBaseOptions & {
  /**
   * RTP clock ticks per AU (default 1024 = AAC-LC frame). Used to give AUs that
   * land in different packets distinct timestamps (RFC 3640 §3.1).
   */
  auDurationInSamples?: number;
};

/**
 * AAC-hbr packetizer (RFC 3640 §3.3.6).
 * AU-size fields store the Access Unit size in octets (not size−1).
 */
export class AacHbrPacketizer extends PacketizerBase<unknown, Buffer> {
  private readonly auDurationInSamples: number;

  constructor(options: AacHbrPacketizerOptions = {}) {
    super(options);
    const d = options.auDurationInSamples ?? 1024;
    if (!Number.isInteger(d) || d <= 0) {
      throw new Error(
        `AacHbrPacketizer: auDurationInSamples must be a positive integer, got ${d}`,
      );
    }
    this.auDurationInSamples = d;
  }

  packetize(
    data: Buffer,
    rtpTimestamp: number,
    _options?: unknown,
  ): RtpPacket[] {
    return this.packetizeAccessUnits([data], rtpTimestamp);
  }

  /**
   * Packetize consecutive AUs. AUs are aggregated greedily into packets; an AU
   * that cannot fit in a single packet is fragmented. Each packet's timestamp
   * is that of its first AU (rtpTimestamp + n × auDurationInSamples).
   */
  packetizeAccessUnits(aus: Buffer[], rtpTimestamp: number): RtpPacket[] {
    const packets: RtpPacket[] = [];
    let group: Buffer[] = [];
    let groupStart = 0;
    const flush = () => {
      if (group.length > 0) {
        packets.push(
          this.buildPacket(
            buildAuPayload(group),
            this.tsOf(rtpTimestamp, groupStart),
            true,
          ),
        );
        group = [];
      }
    };
    const groupSize = (list: Buffer[]) =>
      2 +
      Math.ceil((list.length * AAC_HBR_AU_HEADER_BITS) / 8) +
      list.reduce((n, a) => n + a.length, 0);

    aus.forEach((au, i) => {
      if (au.length === 0) {
        throw new Error("AAC AU must not be empty");
      }
      if (groupSize([au]) > this.maxPayloadSize) {
        flush();
        packets.push(...this.fragmentAu(au, this.tsOf(rtpTimestamp, i)));
        return;
      }
      if (group.length > 0 && groupSize([...group, au]) > this.maxPayloadSize) {
        flush();
      }
      if (group.length === 0) {
        groupStart = i;
      }
      group.push(au);
    });
    flush();
    return packets;
  }

  private tsOf(base: number, auIndex: number): number {
    return ((base >>> 0) + auIndex * this.auDurationInSamples) >>> 0;
  }

  private fragmentAu(au: Buffer, timestamp: number): RtpPacket[] {
    // Every fragment repeats the AU Header Section (2 length + 2 AU-header)
    const maxData = this.maxPayloadSize - 4;
    if (maxData <= 0) {
      throw new Error("invalid AAC RTP maxPayloadSize for fragmentation");
    }
    const packets: RtpPacket[] = [];
    for (let offset = 0; offset < au.length; offset += maxData) {
      const chunk = au.subarray(offset, Math.min(au.length, offset + maxData));
      packets.push(
        this.buildPacket(
          buildAuPayload([au], chunk),
          timestamp,
          offset + chunk.length >= au.length,
        ),
      );
    }
    return packets;
  }
}

/**
 * Build RTP payload with AU Header Section for one or more AUs.
 * AU-size = full AU length in octets (RFC 3640 §3.2.1.1).
 * If `dataOverride` is set (fragmentation), that buffer is the data section.
 */
function buildAuPayload(fullAus: Buffer[], dataOverride?: Buffer): Buffer {
  const headerBits = fullAus.length * AAC_HBR_AU_HEADER_BITS;
  const headerBytes = Math.ceil(headerBits / 8);
  const headers = Buffer.alloc(headerBytes);

  let bitPos = 0;
  fullAus.forEach((au, i) => {
    if (au.length > 8191) {
      throw new Error(
        `AAC AU size ${au.length} exceeds AAC-hbr maximum 8191 octets (RFC 3640 §3.3.6)`,
      );
    }
    // AU-size = size in octets (not size-1)
    writeBits(headers, bitPos, AAC_HBR_SIZE_LENGTH, au.length);
    bitPos += AAC_HBR_SIZE_LENGTH;
    writeBits(
      headers,
      bitPos,
      i === 0 ? AAC_HBR_INDEX_LENGTH : AAC_HBR_INDEX_DELTA_LENGTH,
      0,
    );
    bitPos += i === 0 ? AAC_HBR_INDEX_LENGTH : AAC_HBR_INDEX_DELTA_LENGTH;
  });

  const lengthField = Buffer.alloc(2);
  lengthField.writeUInt16BE(headerBits, 0);

  const data =
    dataOverride ??
    (fullAus.length === 1 ? fullAus[0] : Buffer.concat(fullAus));

  return Buffer.concat([lengthField, headers, data]);
}
