// Library-wide exports and the result codes every slice shares.

import { NATIVE_SCHEMA_HASH } from "../generated/schema.mts";

/** The protocol code threw; the queue holds an `error` output. */
export const RESULT_FAILED = -1;
/** No session has the given ID. */
export const RESULT_UNKNOWN_SESSION = -2;
/** An argument is outside its documented range; nothing was processed. */
export const RESULT_INVALID_ARGUMENT = -3;

/**
 * Message of the last failed `*_new` call. Module state because the C ABI has
 * no way to return a value and an error together, and there is no session yet
 * that could hold it. The embedder enters an instance from one thread only.
 */
let lastError = "";

export function setLastError(message: string): void {
  lastError = message;
}

export function nativeLastError(): string {
  return lastError;
}

export function nativeSchemaHash(): string {
  return NATIVE_SCHEMA_HASH;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
