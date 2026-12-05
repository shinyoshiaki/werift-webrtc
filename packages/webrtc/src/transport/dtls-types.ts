import {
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
 * @internal ICE options (RFC 8839 §5.6 `a=ice-options` tokens) with which a
 * peer advertises SPED: `sped` (werift, Pion, Chromium) and Chromium's
 * `googspedv1` / older `goog-sped-v1`.
 */
const SPED_ICE_OPTIONS = ["sped", "googspedv1", "goog-sped-v1"];

/**
 * @internal The DTLS client's first ClientHello key_share groups when the
 * handshake rides SPED (`PeerConfig.sped`) and the remote description
 * advertises SPED; undefined keeps the DTLS default.
 *
 * `"hybrid-preferred"` normally sends only the X25519 share and lets a server
 * that prefers X25519MLKEM768 ask for it with a HelloRetryRequest, so the
 * first ClientHello fits one datagram for servers that refuse a fragmented
 * one. Over SPED that HelloRetryRequest costs one more ICE Binding round trip
 * before the handshake (and WARP's early data) can finish, while the SPED
 * peers (werift, Chromium) take a fragmented first ClientHello. So with a
 * peer that advertises SPED the first ClientHello carries both the hybrid and
 * the X25519 share again (the order of namedGroups, RFC 8446 §4.2.8) and a
 * hybrid server needs no HelloRetryRequest. Without the advertisement a SPED
 * attempt falls back to direct DTLS with the same first ClientHello, so the
 * single X25519 share stays.
 * @see tests/integrate/dtlsHybridKeyExchange.test.ts "SPED with a peer that advertises SPED sends the hybrid and X25519 shares in the first ClientHello and negotiates X25519MLKEM768 without a HelloRetryRequest"
 */
export function dtlsSpedKeyShareGroups(
  keyExchange: DtlsKeyExchange | undefined,
  remoteIceOptions: readonly string[],
): readonly Dtls13NamedGroups[] | undefined {
  if (keyExchange !== "hybrid-preferred") return undefined;
  if (!remoteIceOptions.some((option) => SPED_ICE_OPTIONS.includes(option))) {
    return undefined;
  }
  return [HybridNamedGroup.X25519MLKEM768, NamedCurveAlgorithm.x25519_29];
}

/** @internal True for the {@link DtlsKeyExchange} modes that use X25519MLKEM768. */
export function isHybridDtlsKeyExchange(
  keyExchange: DtlsKeyExchange | undefined,
): boolean {
  return (
    keyExchange === "hybrid-preferred" || keyExchange === "hybrid-required"
  );
}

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
