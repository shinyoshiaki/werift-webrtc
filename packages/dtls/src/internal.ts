// Internal module. The header must not carry the internal tag: under
// `stripInternal` it attaches to the first import and drops it from the .d.ts.
/*
 * Non-public factories for unit tests and Epic 2 SPED carrier injection.
 * Not re-exported from package root (`src/index.ts`).
 */
import { assertDtls12CipherSuitesOption } from "./cipher/dtls12Suites";
import { DtlsClient, type DualAssociationPhase } from "./client";
import { EarlyDataBuffer } from "./engine/v1_3/early-data-buffer";
import {
  EARLY_DATA_LIMITS,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
} from "./engine/v1_3/types";
import { DtlsServer } from "./server";
/** @internal only the internal factories below use these types */
import type { DtlsInternalOptions, DtlsSocket, Options } from "./socket";

export {
  HPKE_ENC_LENGTH,
  HPKE_PUBLIC_KEY_LENGTH,
  HpkeExporter,
  HpkeRecipientKey,
  hpkeEncapsulate,
} from "./cipher/hpke";
export {
  createMlDsa44Certificate,
  isMlDsa44Key,
} from "./cipher/tls13/mlDsa";
export type { EarlyDataBufferStats } from "./engine/v1_3/early-data-buffer";
export type { DtlsReadiness, ExternalPsk } from "./engine/v1_3/types";
export {
  DEFAULT_SIGNATURE_SCHEMES,
  SignatureScheme13,
} from "./handshake/extensions/signatureAlgorithms";
export {
  assertDtls12CipherSuitesOption,
  EARLY_DATA_LIMITS,
  EarlyDataBuffer,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
};

/**
 * @internal Create a DtlsClient with internal-only options (e.g. handshakeCarrier).
 * Application code must use `new DtlsClient(options: Options)`.
 */
export function createDtlsClientInternal(
  options: DtlsInternalOptions,
): DtlsClient {
  // Internal cast: constructor surface stays Options-only for Public API / docs.
  return new DtlsClient(options as Options);
}

/**
 * @internal Create a DtlsServer with internal-only options (e.g. handshakeCarrier).
 * Application code must use `new DtlsServer(options: Options)`.
 */
export function createDtlsServerInternal(
  options: DtlsInternalOptions,
): DtlsServer {
  return new DtlsServer(options as Options);
}

/**
 * @internal Dual association phase observation for e2e (avoids `(client as any).dualPhase`).
 */
export function dualAssociationPhaseOf(
  client: DtlsClient,
): DualAssociationPhase {
  return client.dualAssociationPhase;
}

/** @internal Re-export type for tests without promoting it through package root. */
export type { DtlsInternalOptions, DualAssociationPhase };

/**
 * @internal Rebuild pending handshake datagrams after SPED path MTU shrinks.
 * Not part of the DtlsClient / DtlsServer public API.
 */
export function refragmentPendingFlightIfNeeded(socket: DtlsSocket): boolean {
  const engine = (
    socket as unknown as {
      engine13?: { refragmentPendingFlightIfNeeded(): boolean };
    }
  ).engine13;
  return engine?.refragmentPendingFlightIfNeeded() ?? false;
}

/**
 * @internal Pre-authentication buffer using {@link EARLY_DATA_LIMITS}, or
 * `maxRecords` / `maxBytes` as `Options.maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`.
 * `enabled: false` creates a zero-capacity buffer that drops every push
 * (used when early media buffering is not opted in).
 */
export function createPreAuthEarlyDataBuffer({
  enabled = true,
  maxRecords,
  maxBytes,
}: {
  enabled?: boolean;
  maxRecords?: number;
  maxBytes?: number;
} = {}): EarlyDataBuffer {
  return new EarlyDataBuffer(
    enabled ? resolveMaxEarlyAppDataRecords(maxRecords) : 0,
    enabled ? resolveMaxEarlyAppDataBytes(maxBytes) : 0,
    EARLY_DATA_LIMITS.retentionMs,
  );
}
