// scriptc --lib facade for the Sans-I/O modules of packages/ice.
// Wraps Buffer based APIs in number and bytes functions for the C ABI.

import {
  Candidate,
  candidateFoundation,
  candidatePriority,
  remoteTcpTypeForIncoming,
} from "../../../packages/ice/src/candidate.ts";
import {
  CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS,
  connectivityCheckTiming,
} from "../../../packages/ice/src/connectivityCheck.ts";
import { IceGatheringErrorReason } from "../../../packages/ice/src/gatheringError.ts";
import { crc32 } from "../../../packages/ice/src/imports/commonSansIo.ts";
import {
  buildCheckRequest,
  decodeTxUsername,
  isRoleConflict,
  receivedNomination,
  responseIntegrityMode,
} from "../../../packages/ice/src/internal/checkMessages.ts";
import { hostLocalPreferences } from "../../../packages/ice/src/internal/hostPreference.ts";
import {
  normalizeIp,
  resolveHostAddresses,
} from "../../../packages/ice/src/internal/resolveHostAddresses.ts";
import { selectAddressesFromInterfaces } from "../../../packages/ice/src/internal/selectAddresses.ts";
import { StunKeyCache } from "../../../packages/ice/src/internal/stunKeyCache.ts";
import {
  decodeSpedAck,
  decodeSpedData,
  encodeSpedAck,
  encodeSpedData,
  isDtlsHandshakeDemux,
  spedDataCrc32,
} from "../../../packages/ice/src/sped/draft00/codec.ts";
import {
  DTLS_IN_STUN_ACK,
  DTLS_IN_STUN_DATA,
  SPED_OUTER_MTU,
} from "../../../packages/ice/src/sped/draft00/constants.ts";
import {
  defaultSpedDtlsMtu,
  SpedSession,
  spedBindingRequestSkeleton,
  spedDtlsMtuForIceCredentials,
} from "../../../packages/ice/src/sped/draft00/index.ts";
import { ATTRIBUTES_BY_TYPE } from "../../../packages/ice/src/stun/attributes.ts";
import {
  isStunMessage,
  TCP_CHECK_RESPONSE_TIMEOUT_MS,
} from "../../../packages/ice/src/stun/const.ts";
import { parseMessage } from "../../../packages/ice/src/stun/message.ts";
import { getRawAttributeValue } from "../../../packages/ice/src/stun/rawAttributeValue.ts";
import {
  encodeTcpFrame,
  splitTcpFrames,
} from "../../../packages/ice/src/stun/tcpFrame.ts";
import {
  credentialRetryDecisionOfChallenge,
  credentialRetryOfChallenge,
  parseNonceSecurityFeatures,
} from "../../../packages/ice/src/turn/credential.ts";
import {
  credentialChallengeOf,
  credentialRetryDecisionOf,
  credentialRetryOf,
} from "../../../packages/ice/src/turn/credentialMessage.ts";
import {
  decodeChannelData,
  encodeChannelData,
} from "../../../packages/ice/src/turn/frame.ts";

/** Frames the payload (RFC 4571) and returns it after splitting it again. */
export function tcpFrameRoundTrip(data: Uint8Array): Uint8Array {
  const { frames } = splitTcpFrames(encodeTcpFrame(Buffer.from(data)));
  if (frames.length !== 1) return Buffer.alloc(0);
  return Buffer.from(frames[0]);
}

export function stunIsMessage(data: Uint8Array): boolean {
  return isStunMessage(Buffer.from(data));
}

export function tcpCheckResponseTimeoutMs(): number {
  return TCP_CHECK_RESPONSE_TIMEOUT_MS;
}

/**
 * Realm to retry a 401 / 438 with ("" when the error is final). Empty bytes /
 * strings stand for an absent attribute or an unauthenticated request.
 */
export function credentialRetryRealm(
  errorCode: number,
  nonce: Uint8Array,
  realm: string,
  passwordAlgorithms: Uint8Array,
  sentRealm: string,
  currentRealm: string,
): string {
  const decision = credentialRetryDecisionOfChallenge(
    {
      errorCode,
      nonce: Buffer.from(nonce),
      nonceCount: nonce.length > 0 ? 1 : 0,
      realm: realm === "" ? undefined : realm,
      passwordAlgorithms:
        passwordAlgorithms.length > 0
          ? Buffer.from(passwordAlgorithms)
          : undefined,
      passwordAlgorithmsCount: passwordAlgorithms.length > 0 ? 1 : 0,
    },
    sentRealm === ""
      ? { authenticated: false }
      : { authenticated: true, realm: sentRealm },
    currentRealm === "" ? undefined : currentRealm,
  );
  return "retry" in decision ? decision.retry.realm : "";
}

/** Security Features bits of a NONCE (bit 0: password algorithms, bit 1: username anonymity, -1: no cookie). */
export function nonceSecurityFeatures(nonce: Uint8Array): number {
  const features = parseNonceSecurityFeatures(Buffer.from(nonce));
  if (!features) return -1;
  return (
    (features.passwordAlgorithms ? 1 : 0) + (features.usernameAnonymity ? 2 : 0)
  );
}

/** CRC-32 of the bytes, through the Sans-I/O barrel of werift-common. */
export function crc32Of(data: Uint8Array): number {
  return crc32(Buffer.from(data));
}

export function normalizeIpText(address: string): string {
  return normalizeIp(address);
}

export function hostLocalPreferenceCount(costly: number): number {
  return hostLocalPreferences(
    [{ address: "192.0.2.1", costly: costly !== 0 }],
    [],
  ).length;
}

export function resolvedHostCount(address: string): number {
  return resolveHostAddresses({
    enumerated: [address],
    useIpv4: true,
    useIpv6: true,
  }).length;
}

export function selectedHostCount(): number {
  return selectAddressesFromInterfaces({}, 4, {}, () => false).length;
}

export function stunAttributeName(type: number): string {
  return ATTRIBUTES_BY_TYPE[type]?.[1] ?? "";
}

export function gatheringErrorReasonName(): string {
  return IceGatheringErrorReason.noCandidates;
}

export function spedConstantsSum(): number {
  return DTLS_IN_STUN_DATA + DTLS_IN_STUN_ACK + SPED_OUTER_MTU;
}

export function spedCodecChecksum(data: Uint8Array): number {
  const buf = Buffer.from(data);
  const encoded = encodeSpedData(buf);
  const decoded = decodeSpedData(encoded.value);
  const ack = decodeSpedAck(encodeSpedAck([1, 2]).value);
  return (
    (isDtlsHandshakeDemux(20) ? 1 : 0) +
    (decoded.kind === "datagram" ? 1 : 0) +
    (ack.kind === "crcs" ? 1 : 0) +
    spedDataCrc32(buf)
  );
}

/**
 * Decorates a Binding request (ICE USERNAME `remote:local`) carrying one DTLS
 * datagram with SPED ACK / DATA, as a session of `generation` would, and
 * returns its bytes (empty when it does not fit the path MTU).
 */
export function spedDecoratedBinding(
  generation: number,
  localUsername: string,
  remoteUsername: string,
  dtls: Uint8Array,
  ackCrc: number,
): Uint8Array {
  const session = new SpedSession(generation);
  session.replaceL1([Buffer.from(dtls)]);
  session.queueAck(ackCrc);
  const message = spedBindingRequestSkeleton({ localUsername, remoteUsername });
  if (!session.decorate(message)) return Buffer.alloc(0);
  return message.bytes;
}

/**
 * Feeds a received Binding (`data`) to a probing session that has `dtls`
 * in flight; returns the injected DTLS bytes (empty when none). The ACKs it
 * carries are applied, and an empty DATA only advertises support.
 */
export function spedReceiveBinding(
  data: Uint8Array,
  dtls: Uint8Array,
): Uint8Array {
  const message = parseMessage(Buffer.from(data));
  if (!message) return Buffer.alloc(0);
  const session = new SpedSession(1);
  session.replaceL1([Buffer.from(dtls)]);
  session.receiveCapabilityAdvertisement(message);
  const { inject } = session.receiveAuthenticated(message);
  session.applyAckCrcs(session.l2Crcs);
  return inject ?? Buffer.alloc(0);
}

/** SPED DTLS MTU for the actual ICE ufrags (0 = default credentials). */
export function spedDtlsMtu(
  localUsername: string,
  remoteUsername: string,
  ipv6: boolean,
): number {
  if (localUsername === "" && remoteUsername === "") {
    return defaultSpedDtlsMtu();
  }
  return spedDtlsMtuForIceCredentials({
    localUsername,
    remoteUsername,
    useIpv6: ipv6,
  });
}

/** Raw attribute `type` of a parsed STUN message, or empty bytes. */
export function stunRawAttributeOf(data: Uint8Array, type: number): Uint8Array {
  const message = parseMessage(Buffer.from(data));
  if (!message) return Buffer.alloc(0);
  return getRawAttributeValue(message, type) ?? Buffer.alloc(0);
}

/**
 * Realm to retry a parsed 401 / 438 error response with ("" when the error
 * is final or `data` is not STUN), after reading its challenge.
 */
export function credentialRetryRealmOf(
  data: Uint8Array,
  sentRealm: string,
  currentRealm: string,
): string {
  const response = parseMessage(Buffer.from(data));
  if (!response) return "";
  const sent =
    sentRealm === ""
      ? { authenticated: false }
      : { authenticated: true, realm: sentRealm };
  const current = currentRealm === "" ? undefined : currentRealm;
  const decision = credentialRetryDecisionOf(response, sent, current);
  const retry = credentialRetryOf(response, sent, current);
  if (!("retry" in decision) || !retry) return "";
  return retry.realm;
}

/** ERROR-CODE of a parsed STUN error response (-1 when absent or not STUN). */
export function credentialErrorCodeOf(data: Uint8Array): number {
  const response = parseMessage(Buffer.from(data));
  if (!response) return -1;
  return credentialChallengeOf(response).errorCode ?? -1;
}

/** ChannelData round trip through the ice re-export of the TURN frame codec. */
export function channelDataRoundTrip(
  channelNumber: number,
  payload: Uint8Array,
): Uint8Array {
  const decoded = decodeChannelData(
    encodeChannelData(channelNumber, Buffer.from(payload)),
  );
  return decoded ? decoded.data : Buffer.alloc(0);
}

/** SDP candidate attribute round trip (`Candidate.fromSdp` then `toSdp`). */
export function candidateSdpRoundTrip(sdp: string): string {
  return Candidate.fromSdp(sdp).toSdp();
}

/** RFC 8445 §5.1.2.1 priority of a UDP candidate of `type` (default local preference). */
export function candidatePriorityOf(type: string): number {
  return candidatePriority(type);
}

/**
 * Bytes of a connectivity check Binding request; `controlling` / `nominate`
 * are non-zero for true.
 */
export function checkRequestBytes(
  remoteUsername: string,
  localUsername: string,
  controlling: number,
  nominate: number,
): Uint8Array {
  return buildCheckRequest({
    nominate: nominate !== 0,
    remoteUsername,
    localUsername,
    iceControlling: controlling !== 0,
    tieBreaker: 1n,
  }).bytes;
}

/** Nomination a parsed connectivity check carries (-1 when not STUN). */
export function checkNominationOf(data: Uint8Array): number {
  const message = parseMessage(Buffer.from(data));
  if (!message) return -1;
  return receivedNomination(message);
}

/** 1 when a response to the parsed request uses MESSAGE-INTEGRITY-SHA256, 0 otherwise, -1 when not STUN. */
export function checkResponseUsesSha256(data: Uint8Array): number {
  const message = parseMessage(Buffer.from(data));
  if (!message) return -1;
  return responseIntegrityMode(message) === "sha256" ? 1 : 0;
}

/** Foundation string for a UDP host candidate. */
export function candidateFoundationOf(
  candidateType: string,
  transport: string,
  baseAddress: string,
): string {
  return candidateFoundation(candidateType, transport, baseAddress);
}

/** TCP type the peer can send to us when our local TCP type is `localTcpType`. */
export function remoteTcpTypeOf(localTcpType: string): string {
  return remoteTcpTypeForIncoming(
    localTcpType === "" ? undefined : localTcpType,
  );
}

/** Decoded remote / local usernames joined by `|`. */
export function txUsernameParts(username: string): string {
  const decoded = decodeTxUsername(username);
  return `${decoded.remoteUsername}|${decoded.localUsername}`;
}

/** 1 when the value looks like a STUN role-conflict (487) error. */
export function roleConflictOf(value: string): number {
  return isRoleConflict(value) ? 1 : 0;
}

/** Realm of a credential retry for a 401 challenge, or "" when final. */
export function credentialRetryOfChallengeRealm(
  errorCode: number,
  nonce: Uint8Array,
  realm: string,
): string {
  const retry = credentialRetryOfChallenge(
    {
      errorCode,
      nonce: Buffer.from(nonce),
      nonceCount: 1,
      realm,
      passwordAlgorithmsCount: 0,
    },
    { authenticated: true, realm },
    realm,
  );
  return retry ? retry.realm : "";
}

/**
 * HMAC-SHA1 of `data` with the cached key of `password`, after `others` other
 * passwords (enough of them evict it) and a clear().
 */
export function stunKeyCacheHmac(
  password: string,
  others: number,
  data: Uint8Array,
): Uint8Array {
  const cache = new StunKeyCache();
  cache.get(password);
  for (let i = 0; i < others; i++) cache.get(`${password}${i}`);
  const mac = cache.get(password).hmac("sha1", Buffer.from(data));
  cache.clear();
  return mac;
}

/**
 * Interval (0 = the check is sent once) of a pair among `load` others, in ms,
 * plus 1000 times its timeout; -1 when a request outlives the replay cache.
 */
export function connectivityCheckTimingMs(
  transport: string,
  load: number,
  intervalMs: number,
  timeoutMs: number,
): number {
  const timing = connectivityCheckTiming({
    transport,
    load,
    config: { intervalMs, timeoutMs },
  });
  if (timing.timeoutMs > CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS) return -1;
  return (timing.intervalMs ?? 0) + timing.timeoutMs * 1000;
}
