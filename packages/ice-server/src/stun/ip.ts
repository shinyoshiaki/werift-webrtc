// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { isIPv4, isIPv6 } from "../../../common/src/sansio";

/**
 * Convert an IPv4 / IPv6 text address to the STUN wire binary form.
 * IPv4 → 4 bytes, IPv6 → 16 bytes (every text form; a zone ID is dropped).
 */
export function ipAddressToBuffer(address: string): Buffer {
  if (isIPv4(address)) return Buffer.from(ipv4Bytes(address));
  const text = withoutZone(address);
  if (!isIPv6(text)) throw new Error(`Invalid ip address: ${address}`);

  const gap = text.indexOf("::");
  const head = ipv6Words(gap === -1 ? text : text.slice(0, gap));
  const tail = ipv6Words(gap === -1 ? "" : text.slice(gap + 2));

  const result = Buffer.alloc(16);
  for (let i = 0; i < head.length; i++) result.writeUInt16BE(head[i], i * 2);
  const tailStart = 16 - tail.length * 2;
  for (let i = 0; i < tail.length; i++) {
    result.writeUInt16BE(tail[i], tailStart + i * 2);
  }
  return result;
}

/**
 * The part before the zone ID. To be cut off before `isIPv6`, which like
 * Node.js refuses zones such as `rmnet_data0`: the name of an interface may
 * hold any character.
 */
function withoutZone(address: string): string {
  const zone = address.indexOf("%");
  return zone === -1 ? address : address.slice(0, zone);
}

function ipv4Bytes(address: string): number[] {
  return address.split(".").map((part) => Number.parseInt(part, 10));
}

/** The 16-bit words of a colon-separated part, with an IPv4 tail as two. */
function ipv6Words(text: string): number[] {
  const words: number[] = [];
  if (text === "") return words;
  for (const part of text.split(":")) {
    if (part.includes(".")) {
      const bytes = ipv4Bytes(part);
      words.push(bytes[0] * 256 + bytes[1], bytes[2] * 256 + bytes[3]);
    } else {
      words.push(Number.parseInt(part, 16));
    }
  }
  return words;
}

/**
 * Convert STUN address bytes (4 or 16) back to a text IP address, in the form
 * Node.js reports addresses in, because both are compared as text: RFC 5952
 * (the longest run of zeros is compressed, the first one of equal runs, never
 * a single zero), with the IPv4 part of `::ffff:0:0/96` and `::/96` dotted.
 */
export function bufferToIpAddress(buf: Buffer): string {
  if (buf.length === 4) {
    return `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
  }

  if (buf.length !== 16) {
    throw new Error(`Invalid ip address buffer length: ${buf.length}`);
  }

  let runStart = 0;
  let runLength = 0;
  let start = 0;
  for (let i = 0; i < 8; i++) {
    if (buf.readUInt16BE(i * 2) !== 0) {
      start = i + 1;
    } else if (i + 1 - start > runLength) {
      runStart = start;
      runLength = i + 1 - start;
    }
  }

  if (
    runStart === 0 &&
    (runLength === 6 || (runLength === 5 && buf.readUInt16BE(10) === 0xffff))
  ) {
    const prefix = runLength === 6 ? "::" : "::ffff:";
    return `${prefix}${buf[12]}.${buf[13]}.${buf[14]}.${buf[15]}`;
  }
  if (runLength < 2) return hextets(buf, 0, 8);
  return `${hextets(buf, 0, runStart)}::${hextets(buf, runStart + runLength, 8)}`;
}

function hextets(buf: Buffer, from: number, to: number): string {
  const parts: string[] = [];
  for (let i = from; i < to; i++) {
    parts.push(buf.readUInt16BE(i * 2).toString(16));
  }
  return parts.join(":");
}

/**
 * The one text form of an address a host reports, to compare it with the
 * addresses in messages: that of `bufferToIpAddress`, without a zone ID, and
 * an IPv4-mapped IPv6 address (IPv4 on a dual-stack socket) as IPv4.
 * `undefined` when it is not an IP address.
 */
export function canonicalIpAddress(address: string): string | undefined {
  // IPv4 has one text form.
  if (isIPv4(address)) return address;
  const text = withoutZone(address);
  if (!isIPv6(text)) return undefined;
  const bytes = ipAddressToBuffer(text);
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return bufferToIpAddress(bytes);
  }
  return bufferToIpAddress(
    bytes.readUInt16BE(10) === 0xffff ? bytes.subarray(12) : bytes,
  );
}

export function isIpV4Address(address: string): boolean {
  return isIPv4(address);
}

export function isIpV6Address(address: string): boolean {
  return isIPv6(address);
}
