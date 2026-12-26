// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { RTCP_HEADER_SIZE, RtcpHeader } from "../rtcp/header";
import { RtpHeader } from "../rtp/rtp";
import { SrtpAuthenticationError } from "./error";

const minRtpHeaderSize = 12;
const minRtcpPacketSize = 8;

export function parseSrtpRtpHeader(
  packet: Buffer,
  authTagLength: number,
  message = "Failed to authenticate SRTP packet",
) {
  const authTagOffset = packet.length - authTagLength;
  assertAuthenticatedPacketLength(
    packet.length >= minRtpHeaderSize + authTagLength,
    message,
  );

  const header = wrapAuthenticationError(
    () =>
      RtpHeader.deSerialize(packet.subarray(0, authTagOffset), {
        // Ciphertext: last octet is not the RFC 3550 padding length yet.
        validatePadding: false,
      }),
    message,
  );
  header.paddingSize = 0;

  assertAuthenticatedPacketLength(
    header.payloadOffset >= minRtpHeaderSize &&
      header.payloadOffset <= authTagOffset,
    message,
  );

  return header;
}

export function parseSrtcpHeader(
  packet: Buffer,
  authTagLength: number,
  srtcpIndexSize: number,
  message = "Failed to authenticate SRTCP packet",
) {
  assertAuthenticatedPacketLength(
    packet.length >= minRtcpPacketSize + authTagLength + srtcpIndexSize,
    message,
  );

  return wrapAuthenticationError(
    () => RtcpHeader.deSerialize(packet.subarray(0, RTCP_HEADER_SIZE)),
    message,
  );
}

/** The E-flag and the 31-bit index in front of / behind the SRTCP auth tag. */
export interface SrtcpTrailer {
  encrypted: boolean;
  index: number;
}

export function readSrtcpTrailer(packet: Buffer, offset: number): SrtcpTrailer {
  const word = packet.readUInt32BE(offset);
  return { encrypted: word >>> 31 === 1, index: word & 0x7fffffff };
}

/**
 * RFC 3550 padding of a decrypted payload whose P bit is set, from its last
 * octet. 0 when the octet is not a valid padding length.
 */
export function srtpPaddingSize(payloadLength: number, lastOctet: number) {
  return lastOctet <= payloadLength ? lastOctet : 0;
}

function assertAuthenticatedPacketLength(condition: boolean, message: string) {
  if (!condition) {
    throw new SrtpAuthenticationError(message);
  }
}

function wrapAuthenticationError<T>(parse: () => T, message: string) {
  try {
    return parse();
  } catch {
    throw new SrtpAuthenticationError(message);
  }
}

/**
 * Set `header.paddingSize` from the decrypted `payload` (padding included)
 * of an authenticated packet.
 */
export function finalizeSrtpRtpHeader(
  header: RtpHeader,
  payload: Buffer,
  message = "Failed to authenticate SRTP packet",
) {
  if (!header.padding) {
    header.paddingSize = 0;
    return header;
  }

  const paddingSize = srtpPaddingSize(
    payload.length,
    payload[payload.length - 1],
  );
  assertAuthenticatedPacketLength(paddingSize > 0, message);

  header.paddingSize = paddingSize;
  return header;
}
