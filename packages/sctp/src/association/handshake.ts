// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** What INIT, INIT ACK and COOKIE ECHO carry besides their fixed fields. */

import { createHmac } from "crypto";

import { ForwardTsnChunk, ReConfigChunk } from "../chunk";

// Parameter types.
export const SCTP_STATE_COOKIE = 0x0007;
const SCTP_SUPPORTED_CHUNK_EXT = 0x8008;
const SCTP_PRSCTP_SUPPORTED = 0xc000;

const COOKIE_LENGTH = 24;
/** In seconds. */
const COOKIE_LIFETIME = 60;

/** The state cookie of an INIT ACK: the time and its HMAC. `now` in ms. */
export function createStateCookie(key: Buffer, now: number): Buffer {
  // cookie timestamp は秒単位の整数 (小数を混入させない)
  const time = Math.floor(now / 1000);
  const cookieTime = Buffer.allocUnsafe(4);
  cookieTime.writeUInt32BE(time, 0);
  return Buffer.concat([
    cookieTime,
    createHmac("sha1", key).update(cookieTime).digest(),
  ]);
}

/** Whether `cookie` is one that {@link createStateCookie} made with `key`. */
export function isStateCookieValid(key: Buffer, cookie: Buffer): boolean {
  const digest = createHmac("sha1", key).update(cookie.subarray(0, 4)).digest();
  return (
    cookie.length === COOKIE_LENGTH &&
    Buffer.compare(cookie.subarray(4), digest) === 0
  );
}

/** Whether a valid `cookie` is too old, or from the future. `now` in ms. */
export function isStateCookieStale(cookie: Buffer, now: number): boolean {
  const seconds = Math.floor(now / 1000);
  const stamp = cookie.readUInt32BE(0);
  return stamp < seconds - COOKIE_LIFETIME || stamp > seconds;
}

/** Announces our extensions in an INIT or INIT ACK. */
export function pushExtensionParams(params: [number, Buffer][]): void {
  params.push([SCTP_PRSCTP_SUPPORTED, Buffer.from("")]);
  params.push([
    SCTP_SUPPORTED_CHUNK_EXT,
    Buffer.from([ForwardTsnChunk.type, ReConfigChunk.type]),
  ]);
}

/** What the peer announced in its INIT or INIT ACK. */
export interface PeerExtensions {
  /** Chunk types of the Supported Extensions parameter. */
  chunkTypes: number[];
  partialReliability: boolean;
}

export function parseExtensionParams(
  params: [number, Buffer][],
): PeerExtensions {
  const peer: PeerExtensions = { chunkTypes: [], partialReliability: false };
  for (const [k, v] of params) {
    if (k === SCTP_PRSCTP_SUPPORTED) {
      peer.partialReliability = true;
    } else if (k === SCTP_SUPPORTED_CHUNK_EXT) {
      const chunkTypes: number[] = [];
      for (let i = 0; i < v.length; i++) chunkTypes.push(v[i]);
      peer.chunkTypes = chunkTypes;
      // Some stacks (e.g. pion/sctp) announce PR-SCTP only by listing
      // FORWARD-TSN here.
      if (chunkTypes.includes(ForwardTsnChunk.type)) {
        peer.partialReliability = true;
      }
    }
  }
  return peer;
}
