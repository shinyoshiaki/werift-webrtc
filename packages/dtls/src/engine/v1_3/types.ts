// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * DTLS 1.3 engine shared types and constants.
 * See packages/dtls/src/index.ts Figure 3 for the flight sequence.
 */
import type { DtlsHandshakeCarrier } from "../../carrier/types";
import type { CipherSuites, Dtls13NamedGroups } from "../../cipher/const";
import type { Transport } from "../../imports/common";
import type { SrtpProfile } from "../../imports/rtp";
import type { AddressValidationMode, PeerIdentityMode } from "../../peer";
import type { FragmentedHandshake } from "../../record/message/fragment";
import type { HandshakeReassemblerOptions } from "../../record/message/reassembler";
import type { DtlsVersion } from "../../version";

/** Anti-amplification: server may send at most 3× received before address validated. */
export const ANTI_AMPLIFICATION_FACTOR = 3;

export {
  computeDtlsRtoMs,
  DTLS_SRTP_INITIAL_RTO_MS,
  INITIAL_RTO_MS,
  MAX_RTO_MS,
  MIN_RTO_MS,
  RTO_FACTOR,
} from "../../retransmission";

/**
 * Pre-cookie HRR attempt table (per source 5-tuple). Bounded so spoofed CH
 * floods cannot grow unbounded server state (RFC 9147 cookie exchange).
 */
export const MAX_PRE_COOKIE_ATTEMPTS = 64;
export const PRE_COOKIE_ATTEMPT_TTL_MS = 30_000;

/**
 * Fragment reassembly limits ({@link DTLS13_REASSEMBLER_OPTIONS}).
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts "abusive input (%s) does not cut the connection and the buffer stays within its limits"
 * Test: tests/e2e/self13_large_cert.test.ts "a 16 KB certificate (an ML-DSA-65 chain's size) over mtu 256, every datagram duplicated, fits the reassembly limits"
 */
export const MAX_HS_MESSAGE_BYTES = 64 * 1024;
export const MAX_FRAGMENT_BUFFER_MESSAGES = 8;
export const MAX_FRAGMENT_BUFFER_BYTES = 128 * 1024;
export const MAX_FRAGMENT_RANGES_PER_MESSAGE = 64;
export const MAX_FRAGMENT_SOURCES_PER_MESSAGE = 64;
/** Test: tests/handshake/tls13/fragment_ttl.test.ts "expired incomplete epoch-0 fragments free reserved bytes" */
export const FRAGMENT_TTL_MS = 30_000;
/**
 * Lifetime of an authenticated epoch's partial message: its fragments were
 * ACKed, so it outlives the peer's retransmissions.
 * Test: tests/handshake/tls13/fragment_ttl.test.ts "AUTHENTICATED_FRAGMENT_TTL_MS covers werift's whole retransmission schedule"
 * Test: tests/handshake/tls13/fragment_ttl.test.ts "an authenticated partial message whose missing fragment arrives after FRAGMENT_TTL_MS still completes"
 */
export const AUTHENTICATED_FRAGMENT_TTL_MS = 400_000;

/**
 * `HandshakeReassembler` options of the DTLS 1.3 engine (the meaning of each
 * option is specified by `tests/record/message/reassembler.test.ts`).
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts
 */
export const DTLS13_REASSEMBLER_OPTIONS = Object.freeze({
  maxMessageLength: MAX_HS_MESSAGE_BYTES,
  maxEntries: MAX_FRAGMENT_BUFFER_MESSAGES,
  maxBufferedBytes: MAX_FRAGMENT_BUFFER_BYTES,
  maxRangesPerMessage: MAX_FRAGMENT_RANGES_PER_MESSAGE,
  maxSourcesPerMessage: MAX_FRAGMENT_SOURCES_PER_MESSAGE,
  entryLifetimeMs: FRAGMENT_TTL_MS,
  onFull: "refuse-new",
  lifetimeFrom: "create",
  onInvalidFragment: "drop-fragment",
} satisfies HandshakeReassemblerOptions);

/** Post-handshake / KeyUpdate epoch retention (time + count). */
export const MAX_RETAINED_APP_EPOCHS = 4;
export const EPOCH_KEY_TTL_MS = 60_000;
/** How often to run idle epoch TTL prune (timer-driven, not only on epoch ops). */
export const EPOCH_PRUNE_INTERVAL_MS = 5_000;
/**
 * Soft upper bound on ACK record_numbers (also clamped by dynamic MTU).
 * Intermediate ACKs are flushed before this is exceeded so large flights
 * (e.g. fragmented Certificate) remain fully ACKable.
 */
export const MAX_ACK_RECORD_NUMBERS = 32;
/**
 * Cap of successfully accepted handshake records tracked for replay re-ACK.
 * Must cover a full multi-fragment flight (64 frags + CV + Finished).
 */
export const MAX_ACCEPTED_HS_RECORDS = 128;
/** Encrypted ACK record overhead: unified hdr(5) + inner CT(1) + list len(2) + GCM tag(16). */
export const ACK_ENCRYPTED_OVERHEAD = 5 + 1 + 2 + 16;
/** Plaintext ACK record overhead: DTLSPlaintext hdr(13) + list len(2). */
export const ACK_PLAINTEXT_OVERHEAD = 13 + 2;
/** Bytes per RecordNumber on the wire. */
export const ACK_RECORD_NUMBER_BYTES = 16;

/**
 * Default early epoch-3 app-data reorder buffer (record count).
 *
 * RFC 9147 allows buffering or discarding application data that arrives
 * before the handshake is marked complete. The default is sized for WebRTC
 * DataChannel over SCTP: werift's default `maxMessageSize` is 64 KiB, and
 * SCTP DATA chunks are typically ~1 KiB after DTLS/SCTP headers, so one
 * message is ~64 records plus INIT/COOKIE and a reorder burst. 256 leaves
 * comfortable headroom without an unbounded pre-Finished buffer.
 *
 * Override via {@link Dtls13Options.maxEarlyAppDataRecords} /
 * `Options.maxEarlyAppDataRecords`.
 */
export const MAX_EARLY_APP_DATA_RECORDS = 256;
/**
 * Default early epoch-3 app-data reorder buffer (bytes).
 * 256 KiB covers the 64 KiB DataChannel default plus SCTP overhead and a
 * couple of back-to-back messages.
 */
export const MAX_EARLY_APP_DATA_BYTES = 256 * 1024;
export const EARLY_APP_DATA_RETENTION_MS = 2_000;

/**
 * Pre-authentication queue limits shared by the DTLS engine's early
 * app-data buffer and the WebRTC fingerprint gate / early media buffer, so a
 * spec limit change applies to every pre-auth queue at once.
 */
export const EARLY_DATA_LIMITS = Object.freeze({
  maxRecords: MAX_EARLY_APP_DATA_RECORDS,
  maxBytes: MAX_EARLY_APP_DATA_BYTES,
  retentionMs: EARLY_APP_DATA_RETENTION_MS,
});

export interface DtlsReadiness {
  writeReady: boolean;
  peerHandshakeAuthenticated: boolean;
  handshakeComplete: boolean;
}
/**
 * Opt-in unbounded early-app-data buffer for trusted P2P paths.
 * Pass as `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`.
 * This removes only the record / byte caps. The {@link EARLY_APP_DATA_RETENTION_MS}
 * (2 s) retention still applies: if `onConnect` does not happen within it,
 * the whole buffered queue is dropped (counted in the early-data stats).
 */
export const EARLY_APP_DATA_UNLIMITED = Number.POSITIVE_INFINITY;

function resolveEarlyAppDataLimit(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (value === EARLY_APP_DATA_UNLIMITED) return EARLY_APP_DATA_UNLIMITED;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `${name} must be a positive integer or EARLY_APP_DATA_UNLIMITED`,
    );
  }
  return value;
}

/** Resolve the early-app-data record cap from options or the DataChannel default. */
export function resolveMaxEarlyAppDataRecords(value?: number): number {
  return resolveEarlyAppDataLimit(
    "maxEarlyAppDataRecords",
    value,
    MAX_EARLY_APP_DATA_RECORDS,
  );
}

/** Resolve the early-app-data byte cap from options or the DataChannel default. */
export function resolveMaxEarlyAppDataBytes(value?: number): number {
  return resolveEarlyAppDataLimit(
    "maxEarlyAppDataBytes",
    value,
    MAX_EARLY_APP_DATA_BYTES,
  );
}

export type {
  AddressValidationMode,
  PeerIdentityMode,
} from "../../peer";
export { associationHasPeerAuth, resolvePeerIdentityMode } from "../../peer";

export interface Dtls13Options {
  transport: Transport;
  /**
   * Optional handshake carrier (transport-independent). When omitted, a
   * DirectHandshakeCarrier is created from `transport`. Inject a custom
   * carrier for SPED / external retransmission tests (Epic 2).
   */
  carrier?: DtlsHandshakeCarrier;
  /**
   * Server certificate (required for servers).
   * Client: optional for server-auth-only; required when peer sends CertificateRequest.
   */
  cert?: string;
  /** Matching private key for `cert`. */
  key?: string;
  srtpProfiles?: SrtpProfile[];
  /**
   * Client offering DTLS 1.2 as well (dual ClientHello): also put
   * `extended_master_secret` (RFC 7627) in the first ClientHello, as the
   * DTLS 1.2 association does. Ignored when 1.2 is not offered.
   */
  extendedMasterSecret?: boolean;
  certificateRequest?: boolean;
  /**
   * Preferred named groups order (default X25519, P-256). May include the
   * hybrid `HybridNamedGroup.X25519MLKEM768`; the public constructors check
   * runtime support (`assertDtls13NamedGroups`).
   */
  groups?: Dtls13NamedGroups[];
  /** Client: `Options.keyShareGroups`. */
  keyShareGroups?: Dtls13NamedGroups[];
  mtu?: number;
  /**
   * Max epoch-3 application-data records buffered before markConnected
   * (UDP reorder / 0.5-RTT). Default {@link MAX_EARLY_APP_DATA_RECORDS} (256).
   * Sized for WebRTC DataChannel. Use {@link EARLY_APP_DATA_UNLIMITED} on
   * trusted P2P paths (no record cap; the 2 s retention still applies).
   */
  maxEarlyAppDataRecords?: number;
  /**
   * Max bytes of epoch-3 application data buffered before markConnected.
   * Default {@link MAX_EARLY_APP_DATA_BYTES} (256 KiB).
   * Use {@link EARLY_APP_DATA_UNLIMITED} on trusted P2P paths (no byte cap;
   * the 2 s retention still applies).
   */
  maxEarlyAppDataBytes?: number;
  /**
   * Address validation policy.
   * - dtls-cookie (default): HRR + cookie before amplifying server flight
   * - ice-authenticated / none: skip cookie (peer path already authenticated)
   */
  addressValidation?: AddressValidationMode;
  /**
   * Peer-identity policy for association RX demux / lifecycle.
   * Default: inferred from transport.peerAuthenticated / addressValidation.
   * Must match association Options.peerIdentityMode when engine is nested.
   */
  peerIdentityMode?: PeerIdentityMode;
  /**
   * Versions advertised in ClientHello supported_versions (preference order).
   * Default: `[V1_3]` only. Dual-stack association passes `[V1_3, V1_2]` etc.
   */
  offeredProtocolVersions?: readonly DtlsVersion[];
  /**
   * DTLS 1.2 cipher suites a dual-version first ClientHello offers after
   * `TLS_AES_128_GCM_SHA256` (association `Options.cipherSuites`). Default:
   * `CipherSuiteList`.
   */
  dtls12CipherSuites?: readonly CipherSuites[];
  /**
   * CertificateVerify schemes offered to and accepted from the peer. Default
   * `DEFAULT_SIGNATURE_SCHEMES`. Experimental ML-DSA mode: `[mldsa44]` only,
   * so a peer signing with ECDSA / RSA fails the handshake.
   */
  signatureSchemes?: readonly number[];
  /**
   * External PSK (experimental SDP HPKE mode). The handshake is PSK-only
   * (psk_dhe_ke, no certificates): a peer that does not use this PSK fails.
   */
  externalPsk?: ExternalPsk;
}

/** Internal: external PSK of a DTLS 1.3 connection (RFC 8446 §4.2.11, SHA-256). */
export interface ExternalPsk {
  identity: Buffer;
  key: Buffer;
}
export type Role = "client" | "server";

/**
 * Out-of-order complete handshake message queued by message_seq.
 * Epoch is the record epoch at enqueue time (RFC 9147: drain must not
 * reuse the currently-parsed record's epoch).
 */
export interface ReceivedHandshake {
  handshake: FragmentedHandshake;
  epoch: number;
}

/** HelloRetryRequest special random (RFC 8446). */
export const HRR_RANDOM = Buffer.from(
  "CF21AD74E59A6111BE1D8C021E65B891C2A211167ABB8C5E079E09E2C8A8339C",
  "hex",
);
