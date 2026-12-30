// scriptc --lib facade for the Sans-I/O modules of packages/ice-server.
// Wraps Buffer based APIs in number and bytes functions for the C ABI.

import { StunServerProtocol } from "../../../packages/ice-server/src/protocol.ts";
import {
  packErrorCode,
  packXorAddress,
  unpackErrorCode,
  unpackXorAddress,
} from "../../../packages/ice-server/src/stun/attributes.ts";
import {
  AttributeKeys,
  COOKIE,
  classes,
  INTEGRITY_SHA256_LENGTH,
  isComprehensionRequiredAttribute,
  isStunMessage,
  methods,
  RETRY_MAX,
  RETRY_RTO,
} from "../../../packages/ice-server/src/stun/const.ts";
import {
  bufferToIpAddress,
  canonicalIpAddress,
  ipAddressToBuffer,
  isIpV4Address,
  isIpV6Address,
} from "../../../packages/ice-server/src/stun/ip.ts";
import {
  Message,
  parseMessage,
} from "../../../packages/ice-server/src/stun/message.ts";
import { getRawAttributeValue } from "../../../packages/ice-server/src/stun/rawAttributeValue.ts";
import {
  makeLongTermKey,
  makeTurnIntegrityKey,
} from "../../../packages/ice-server/src/turn/auth.ts";
import {
  decodeChannelData,
  encodeChannelData,
  padTurnFrame,
  splitTurnTcpFrames,
} from "../../../packages/ice-server/src/turn/frame.ts";
import {
  encodeNonceCookie,
  encodePasswordAlgorithms,
  parsePasswordAlgorithm,
  parsePasswordAlgorithms,
  supportedPasswordAlgorithmOf,
} from "../../../packages/ice-server/src/turn/passwordAlgorithm.ts";
import {
  type TurnServerAction,
  TurnServerProtocol,
} from "../../../packages/ice-server/src/turn/protocol.ts";

export function stunIsMessage(data: Uint8Array): boolean {
  return isStunMessage(Buffer.from(data));
}

export function stunComprehensionRequired(type: number): boolean {
  return isComprehensionRequiredAttribute(type);
}

export function stunCookie(): number {
  return COOKIE;
}

/**
 * Re-encodes a PASSWORD-ALGORITHMS value after parsing it (empty bytes when
 * it is malformed).
 */
export function passwordAlgorithmsRoundTrip(value: Uint8Array): Uint8Array {
  const entries = parsePasswordAlgorithms(Buffer.from(value));
  if (!entries) return Buffer.alloc(0);
  return encodePasswordAlgorithms(entries);
}

/**
 * The algorithm number of a PASSWORD-ALGORITHM value when werift implements
 * it, otherwise 0.
 */
export function supportedPasswordAlgorithm(value: Uint8Array): number {
  const entry = parsePasswordAlgorithm(Buffer.from(value));
  if (!entry) return 0;
  return supportedPasswordAlgorithmOf(entry) ?? 0;
}

/**
 * The nonce cookie announcing the given Security Features (bit 0: password
 * algorithms, bit 1: username anonymity).
 */
export function nonceCookie(features: number): string {
  return encodeNonceCookie({
    passwordAlgorithms: (features & 1) !== 0,
    usernameAnonymity: (features & 2) !== 0,
  });
}

export function stunIpv4(address: string): boolean {
  return isIpV4Address(address);
}

export function stunIpv6(address: string): boolean {
  return isIpV6Address(address);
}

export function stunIpPack(address: string): Uint8Array {
  return ipAddressToBuffer(address);
}

/** Empty when it is not an address. */
export function stunIpCanonical(address: string): string {
  return canonicalIpAddress(address) ?? "";
}

export function stunIpUnpack(data: Uint8Array): string {
  return bufferToIpAddress(Buffer.from(data));
}

export function stunXorAddressPack(
  address: string,
  port: number,
  transactionId: Uint8Array,
): Uint8Array {
  return packXorAddress([address, port], Buffer.from(transactionId));
}

export function stunXorAddressUnpackHost(
  data: Uint8Array,
  transactionId: Uint8Array,
): string {
  return unpackXorAddress(Buffer.from(data), Buffer.from(transactionId))[0];
}

export function stunErrorCodeRoundTrip(code: number, reason: string): string {
  const [decodedCode, decodedReason] = unpackErrorCode(
    packErrorCode([code, reason]),
  );
  return `${decodedCode}:${decodedReason}`;
}

/**
 * A Binding request with USERNAME, signed with `key` (mode 1: MESSAGE-INTEGRITY,
 * 2: MESSAGE-INTEGRITY-SHA256, 3: both) and FINGERPRINT.
 */
export function stunSignedBindingRequest(
  transactionId: Uint8Array,
  username: string,
  key: Uint8Array,
  mode: number,
): Uint8Array {
  const message = new Message(
    methods.BINDING,
    classes.REQUEST,
    Buffer.from(transactionId),
  ).setAttribute("USERNAME", username);
  const integrity = mode === 3 ? "both" : mode === 2 ? "sha256" : "sha1";
  return message.addIntegrity(Buffer.from(key), integrity).addFingerprint()
    .bytes;
}

/** Parses `data` and verifies its MESSAGE-INTEGRITY(-SHA256) with `key`. */
export function stunVerify(data: Uint8Array, key: Uint8Array): boolean {
  return parseMessage(Buffer.from(data), Buffer.from(key)) !== undefined;
}

/**
 * Parses `data` (empty bytes when malformed) and re-signs it with `key`
 * (both integrity attributes and FINGERPRINT).
 */
export function stunResign(data: Uint8Array, key: Uint8Array): Uint8Array {
  const message = parseMessage(Buffer.from(data));
  if (!message) return Buffer.alloc(0);
  return message.addIntegrity(Buffer.from(key), "both").addFingerprint().bytes;
}

/** Value of the raw (comprehension-optional) attribute `type` of `data`, or empty bytes. */
export function stunRawAttribute(data: Uint8Array, type: number): Uint8Array {
  const message = parseMessage(Buffer.from(data));
  if (!message) return Buffer.alloc(0);
  return getRawAttributeValue(message, type) ?? Buffer.alloc(0);
}

/** RFC 5389 long-term credential key (MD5 of `username:realm:password`). */
export function turnIntegrityKey(
  username: string,
  realm: string,
  password: string,
): Uint8Array {
  return makeTurnIntegrityKey(username, realm, password);
}

/** Long-term credential key for PASSWORD-ALGORITHM `algorithm` (1: MD5, 2: SHA-256). */
export function turnLongTermKey(
  algorithm: number,
  username: string,
  realm: string,
  password: string,
): Uint8Array {
  return makeLongTermKey(algorithm === 2 ? 2 : 1, username, realm, password);
}

/** First datagram a STUN server sends back for `data`, or empty bytes. */
export function stunServerResponse(
  data: Uint8Array,
  software: string,
): Uint8Array {
  const server = new StunServerProtocol({ software, fingerprint: "always" });
  for (const action of server.handleDatagram({
    data: Buffer.from(data),
    remoteAddress: ["192.0.2.1", 3478],
    transport: "udp",
  })) {
    if (action.type === "send") return action.data;
  }
  return Buffer.alloc(0);
}

const TURN_CLIENT = "client";
const TURN_CLIENT_ADDRESS: [string, number] = ["192.0.2.1", 50000];

function turnServer(
  username: string,
  password: string,
  nowMs: number,
): TurnServerProtocol {
  return new TurnServerProtocol({
    realm: "werift",
    getPassword: (name) => (name === username ? password : undefined),
    now: () => nowMs,
  });
}

/** First datagram sent to a client, or empty bytes. */
function firstClientSend(actions: TurnServerAction[]): Uint8Array {
  for (const action of actions) {
    if (action.type === "send-client") return action.data;
  }
  return Buffer.alloc(0);
}

/**
 * First response of a TURN server to a client datagram (`password` empty:
 * the server has no getPassword), or empty bytes.
 */
export function turnServerResponse(
  data: Uint8Array,
  username: string,
  password: string,
  nowMs: number,
): Uint8Array {
  const server =
    password === ""
      ? new TurnServerProtocol({ realm: "werift", now: () => nowMs })
      : turnServer(username, password, nowMs);
  return firstClientSend(
    server.handleClientDatagram({
      clientId: TURN_CLIENT,
      data: Buffer.from(data),
      remoteAddress: TURN_CLIENT_ADDRESS,
      transport: "udp",
    }),
  );
}

/** First response of a TURN server to a TCP chunk (one or more frames), or empty bytes. */
export function turnServerTcpResponse(
  chunk: Uint8Array,
  username: string,
  password: string,
  nowMs: number,
): Uint8Array {
  return firstClientSend(
    turnServer(username, password, nowMs).handleTcpChunk({
      clientId: TURN_CLIENT,
      data: Buffer.from(chunk),
      remoteAddress: TURN_CLIENT_ADDRESS,
      transport: "tcp",
    }),
  );
}

/**
 * Number of actions of a fresh TURN server for a relay packet, a relay bound,
 * a relay bind failure, a closed client and a timer at `nowMs` (summed).
 */
export function turnServerIdleActions(nowMs: number): number {
  const server = turnServer("user", "pass", nowMs);
  return (
    server.handleRelayPacket({
      relayId: "relay",
      data: Buffer.from([1, 2, 3]),
      remoteAddress: ["198.51.100.1", 40000],
      localAddress: ["203.0.113.1", 49152],
    }).length +
    server.handleRelayBound({
      allocationId: "allocation",
      relayId: "relay",
      relayedAddress: ["203.0.113.1", 49152],
    }).length +
    server.handleRelayBindFailure({ allocationId: "allocation" }).length +
    server.handleClientClosed({ clientId: TURN_CLIENT }).length +
    server.handleTimer(nowMs).length
  );
}

/** ChannelData round trip (padded as on TCP); empty bytes when it does not decode. */
export function turnChannelDataRoundTrip(
  channelNumber: number,
  payload: Uint8Array,
): Uint8Array {
  const decoded = decodeChannelData(
    padTurnFrame(encodeChannelData(channelNumber, Buffer.from(payload))),
  );
  if (!decoded || decoded.channelNumber !== channelNumber) {
    return Buffer.alloc(0);
  }
  return decoded.data;
}

/** Number of complete TURN TCP frames in `data` (-1 when malformed). */
export function turnTcpFrameCount(data: Uint8Array): number {
  const { frames, malformed } = splitTurnTcpFrames(Buffer.from(data));
  return malformed ? -1 : frames.length;
}

/** Sum of the STUN retry / MESSAGE-INTEGRITY-SHA256 length constants and attribute key count. */
export function stunConstantSum(): number {
  return INTEGRITY_SHA256_LENGTH + RETRY_MAX + RETRY_RTO + AttributeKeys.length;
}
