import {
  type CipherSuites,
  type Dtls13NamedGroups,
  type DtlsVersion,
  type HandshakeValidation,
  HybridNamedGroup,
  NamedCurveAlgorithm,
} from "../imports/dtls";
import type { DebugConfig } from "../peerConnection";

/**
 * DTLS 1.3 key exchange of `PeerConfig.dtls.keyExchange`.
 * - `"classic"` (default): X25519, then P-256 (ECDHE only, unchanged).
 * - `"hybrid-preferred"`: X25519MLKEM768 (post-quantum hybrid), falling back
 *   to X25519 / P-256 with a peer that does not support it.
 * - `"hybrid-required"`: X25519MLKEM768 only; a peer that does not support
 *   it fails the handshake (no silent fallback).
 */
export type DtlsKeyExchange =
  | "classic"
  | "hybrid-preferred"
  | "hybrid-required";
/** The values of {@link DtlsKeyExchange}. */
export const DtlsKeyExchangeModes: readonly DtlsKeyExchange[] = [
  "classic",
  "hybrid-preferred",
  "hybrid-required",
];

/**
 * @internal The DTLS 1.3 `namedGroups` (key_share preference) of a
 * {@link DtlsKeyExchange}; undefined keeps the DTLS default (X25519, P-256).
 */
export function dtlsKeyExchangeNamedGroups(
  keyExchange: DtlsKeyExchange | undefined,
): readonly Dtls13NamedGroups[] | undefined {
  switch (keyExchange) {
    case "hybrid-preferred":
      return [
        HybridNamedGroup.X25519MLKEM768,
        NamedCurveAlgorithm.x25519_29,
        NamedCurveAlgorithm.secp256r1_23,
      ];
    case "hybrid-required":
      return [HybridNamedGroup.X25519MLKEM768];
    default:
      return undefined;
  }
}

/**
 * The first-ClientHello key shares of `"hybrid-preferred"` as DTLS client
 * (`PeerConfig.dtls.hybridKeyShares`).
 * - `"auto"` (default): X25519 only (a server that prefers the hybrid group
 *   asks for it with a HelloRetryRequest), or X25519MLKEM768 + X25519 over
 *   SPED with a peer that advertises SPED.
 * - `"hybrid-and-x25519"`: always X25519MLKEM768 + X25519 (no HelloRetryRequest
 *   with a hybrid-preferring server; the ClientHello is fragmented).
 */
export type DtlsHybridKeyShares = "auto" | "hybrid-and-x25519";
/** The values of {@link DtlsHybridKeyShares}. */
export const DtlsHybridKeySharesModes: readonly DtlsHybridKeyShares[] = [
  "auto",
  "hybrid-and-x25519",
];

/** @internal X25519MLKEM768 + X25519, in the namedGroups order of `"hybrid-preferred"`. */
const HYBRID_AND_X25519_SHARES: readonly Dtls13NamedGroups[] = [
  HybridNamedGroup.X25519MLKEM768,
  NamedCurveAlgorithm.x25519_29,
];

/**
 * @internal The DTLS client's first ClientHello key_share groups on direct
 * DTLS (no SPED); undefined keeps the DTLS default.
 * @see tests/pbt/spedKeyShare/spedKeyShareProperty.test.ts
 * @see tests/integrate/dtlsHybridKeyExchange.test.ts "hybridKeyShares %s without SPED: the DTLS client sends ClientHellos with message_seq %j and negotiates X25519MLKEM768"
 */
export function dtlsDirectKeyShareGroups(
  keyExchange: DtlsKeyExchange | undefined,
  hybridKeyShares: DtlsHybridKeyShares | undefined,
): readonly Dtls13NamedGroups[] | undefined {
  if (keyExchange !== "hybrid-preferred") return undefined;
  return hybridKeyShares === "hybrid-and-x25519"
    ? HYBRID_AND_X25519_SHARES
    : undefined;
}

/** @internal `a=ice-options` tokens that advertise SPED. */
const SPED_ICE_OPTIONS = ["sped", "googspedv1", "goog-sped-v1"];

/**
 * @internal The DTLS client's first ClientHello key_share groups over SPED;
 * undefined keeps the DTLS default.
 * @see tests/pbt/spedKeyShare/spedKeyShareProperty.test.ts
 * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED with a peer that advertises SPED sends the hybrid and X25519 shares in the first ClientHello and negotiates X25519MLKEM768 without a HelloRetryRequest"
 * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED carries the HelloRetryRequest and the fragmented hybrid ClientHello / ServerHello in ICE Binding when the remote description does not advertise SPED"
 */
export function dtlsSpedKeyShareGroups(
  keyExchange: DtlsKeyExchange | undefined,
  remoteIceOptions: readonly string[],
  hybridKeyShares?: DtlsHybridKeyShares,
): readonly Dtls13NamedGroups[] | undefined {
  const direct = dtlsDirectKeyShareGroups(keyExchange, hybridKeyShares);
  if (direct || keyExchange !== "hybrid-preferred") return direct;
  if (!remoteIceOptions.some((option) => SPED_ICE_OPTIONS.includes(option))) {
    return undefined;
  }
  return HYBRID_AND_X25519_SHARES;
}

/** @internal True for the {@link DtlsKeyExchange} modes that use X25519MLKEM768. */
export function isHybridDtlsKeyExchange(
  keyExchange: DtlsKeyExchange | undefined,
): boolean {
  return (
    keyExchange === "hybrid-preferred" || keyExchange === "hybrid-required"
  );
}

/**
 * Peer authentication of `PeerConfig.dtls.experimentalPeerAuthentication`.
 * @experimental
 * - `"classic"` (default): ECDSA / RSA certificate matched against the SDP
 *   `a=fingerprint` (unchanged).
 * - `"ml-dsa-44"`: the same with a self-signed ML-DSA-44 certificate.
 * - `"ml-dsa-44-unsigned"`: ML-DSA-44 key in an RFC 9925 unsigned certificate.
 * - `"sdp-hpke-preferred"`: keys from a KEM exchange in the offer / answer
 *   (SRTP and a DTLS external PSK, no certificate); `"classic"` with a peer
 *   whose first answer or offer does not use it.
 * - `"sdp-hpke-required"`: the same, rejecting a peer that does not use it.
 */
export type DtlsPeerAuthentication =
  | "classic"
  | "ml-dsa-44"
  | "ml-dsa-44-unsigned"
  | "sdp-hpke-preferred"
  | "sdp-hpke-required";
/** The values of {@link DtlsPeerAuthentication}. @experimental */
export const DtlsPeerAuthenticationModes: readonly DtlsPeerAuthentication[] = [
  "classic",
  "ml-dsa-44",
  "ml-dsa-44-unsigned",
  "sdp-hpke-preferred",
  "sdp-hpke-required",
];

/** @internal */
export const usesMlDsaCertificate = (
  mode: DtlsPeerAuthentication | undefined,
): mode is "ml-dsa-44" | "ml-dsa-44-unsigned" =>
  mode === "ml-dsa-44" || mode === "ml-dsa-44-unsigned";

/** @internal */
export const usesSdpHpke = (
  mode: DtlsPeerAuthentication | undefined,
): mode is "sdp-hpke-preferred" | "sdp-hpke-required" =>
  mode === "sdp-hpke-preferred" || mode === "sdp-hpke-required";

export interface DtlsTransportConfig {
  debug?: DebugConfig;
  protocolVersions?: readonly DtlsVersion[];
  helloRetryRequest?: boolean;
  /** PeerConfig.dtlsHandshakeValidation (DTLS 1.2 handshake validation). */
  handshakeValidation?: HandshakeValidation;
  /** PeerConfig.dtls.maxEarlyAppDataRecords (pre-authentication app data). */
  maxEarlyAppDataRecords?: number;
  /** PeerConfig.dtls.maxEarlyAppDataBytes (pre-authentication app data). */
  maxEarlyAppDataBytes?: number;
  /** PeerConfig.dtls.keyExchange (DTLS 1.3 key_share groups). Default `"classic"`. */
  keyExchange?: DtlsKeyExchange;
  /** PeerConfig.dtls.hybridKeyShares (first-ClientHello shares of "hybrid-preferred"). Default `"auto"`. */
  hybridKeyShares?: DtlsHybridKeyShares;
  /** PeerConfig.dtls.experimentalPeerAuthentication. Default `"classic"`. @experimental */
  experimentalPeerAuthentication?: DtlsPeerAuthentication;
  /** PeerConfig.dtls.cipherSuites (DTLS 1.2 cipher suites in preference order). */
  cipherSuites?: readonly CipherSuites[];
  /** @internal PeerConfig.dtls.isX25519MLKEM768Supported (test seam of the hybrid runtime check). */
  isX25519MLKEM768Supported?: () => boolean;
  warp?: {
    allowEarlyServerData?: boolean;
    earlyMediaPolicy?: "drop" | "buffer";
    sendBeforeNomination?: boolean;
  };
}

export interface DtlsTransportStats {
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
}

export const DtlsStates = [
  "new",
  "connecting",
  "connected",
  "closed",
  "failed",
] as const;
export type DtlsState = (typeof DtlsStates)[number];

export type DtlsRole = "auto" | "server" | "client";

/** @internal */
export interface WebRtcDtlsReadiness {
  writeReady: boolean;
  peerAuthenticated: boolean;
  handshakeComplete: boolean;
}

/** @internal */
export interface TransportAttempt {
  readonly id: number;
  readonly iceGeneration: number;
}
