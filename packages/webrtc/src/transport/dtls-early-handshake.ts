import type { CandidatePair } from "../../../ice/src";
import {
  allowsAuthenticatedDtlsDelivery,
  type IceDatagramContext,
  isAuthenticatedHandshakePair,
} from "../../../ice/src/internal/datagram";
import { isDtls } from "../utils";

/**
 * Bounds of {@link EarlyClientHelloCache}.
 * @see tests/issue/926.test.ts "the datagram and byte limits drop the newest datagrams and count them"
 * @see tests/issue/926.test.ts "the retention timer drops what the cache holds"
 */
export const EARLY_CLIENT_HELLO_LIMITS = {
  maxDatagrams: 4,
  maxBytes: 16 * 1024,
  retentionMs: 5_000,
} as const;

const RECORD_HEADER_LENGTH = 13;
const HANDSHAKE_HEADER_LENGTH = 12;
const CONTENT_TYPE_HANDSHAKE = 22;
const HANDSHAKE_TYPE_CLIENT_HELLO = 1;

/**
 * Whether `bytes` starts with an epoch 0 DTLS handshake record carrying a
 * ClientHello fragment (DTLS 1.2 and 1.3 alike).
 * @see tests/issue/926.test.ts "only an epoch-0 ClientHello datagram is recognized"
 */
export function isClientHelloDatagram(bytes: Buffer): boolean {
  if (!isDtls(bytes)) return false;
  if (bytes.length < RECORD_HEADER_LENGTH + HANDSHAKE_HEADER_LENGTH) {
    return false;
  }
  if (bytes[0] !== CONTENT_TYPE_HANDSHAKE) return false;
  if (bytes.readUInt16BE(3) !== 0) return false;
  return bytes[RECORD_HEADER_LENGTH] === HANDSHAKE_TYPE_CLIENT_HELLO;
}

/** A ClientHello datagram without its record sequence number. */
function retransmissionKey(bytes: Buffer): string {
  return Buffer.concat([bytes.subarray(0, 5), bytes.subarray(11)]).toString(
    "base64",
  );
}

/** Statistics of {@link EarlyClientHelloCache} (counts since creation). */
export interface EarlyClientHelloSnapshot {
  datagrams: number;
  bytes: number;
  stored: number;
  duplicates: number;
  droppedDatagrams: number;
  droppedBytes: number;
  discarded: number;
  injected: number;
  closed: boolean;
}

/**
 * @internal ClientHello datagrams that reached a non-SPED transport before its
 * DTLS server socket existed, handed to the socket once it is created.
 * @see tests/issue/926.test.ts "issue 926: the first ClientHello is not lost when the DTLS server starts late"
 * @see tests/issue/926.test.ts "a ClientHello from an unauthenticated pair, another 5-tuple, the previous selected pair or another generation is not held"
 * @see tests/issue/926.test.ts "a retransmission of a held datagram is not held twice"
 */
export class EarlyClientHelloCache {
  private held: { ctx: IceDatagramContext; key: string }[] = [];
  private heldBytes = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private stats = {
    stored: 0,
    duplicates: 0,
    droppedDatagrams: 0,
    droppedBytes: 0,
    discarded: 0,
    injected: 0,
  };
  private readonly limits: {
    maxDatagrams: number;
    maxBytes: number;
    retentionMs: number;
  };

  constructor(limits: Partial<typeof EARLY_CLIENT_HELLO_LIMITS> = {}) {
    this.limits = { ...EARLY_CLIENT_HELLO_LIMITS, ...limits };
  }

  /**
   * Hold `ctx` if it is a ClientHello of an authenticated pair of
   * `liveGeneration`; returns whether it is held.
   * @see tests/issue/926.test.ts "a ClientHello of a new generation replaces those of the old one"
   */
  offer(ctx: IceDatagramContext, liveGeneration: number): boolean {
    if (this.closed) return false;
    if (ctx.fromPreviousSelectedPair === true) return false;
    if (!isClientHelloDatagram(ctx.bytes)) return false;
    if (!allowsAuthenticatedDtlsDelivery(ctx, liveGeneration)) return false;
    if (this.held.some(({ ctx }) => ctx.generation !== liveGeneration)) {
      this.clear();
    }

    const key = retransmissionKey(ctx.bytes);
    if (this.held.some((entry) => entry.key === key)) {
      this.stats.duplicates++;
      return true;
    }
    const size = ctx.bytes.length;
    if (
      this.held.length >= this.limits.maxDatagrams ||
      this.heldBytes + size > this.limits.maxBytes
    ) {
      this.stats.droppedDatagrams++;
      this.stats.droppedBytes += size;
      return false;
    }
    // @see tests/issue/926.test.ts "a held datagram is a copy of the received buffer"
    this.held.push({ ctx: { ...ctx, bytes: Buffer.from(ctx.bytes) }, key });
    this.heldBytes += size;
    this.stats.stored++;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.clear();
      }, this.limits.retentionMs);
      this.timer.unref?.();
    }
    return true;
  }

  /**
   * Hand the held datagrams that are still deliverable to `deliver` in arrival
   * order, discard the rest and close the cache.
   * @see tests/issue/926.test.ts "drain injects only datagrams of the live generation whose pair is still in the checklist"
   * @see tests/issue/926.test.ts "drain injects nothing when the generation changed"
   * @see tests/issue/926.test.ts "drain does not inject a datagram whose pair is no longer authenticated"
   */
  drain(
    liveGeneration: number,
    isLivePair: (pair: CandidatePair) => boolean,
    deliver: (ctx: IceDatagramContext) => void,
  ): void {
    const held = this.held;
    this.held = [];
    this.heldBytes = 0;
    this.close();
    for (const { ctx: heldCtx } of held) {
      const ctx = {
        ...heldCtx,
        authenticated:
          heldCtx.pair !== undefined &&
          isAuthenticatedHandshakePair(heldCtx.pair),
      };
      if (
        !heldCtx.pair ||
        !isLivePair(heldCtx.pair) ||
        !allowsAuthenticatedDtlsDelivery(ctx, liveGeneration)
      ) {
        this.stats.discarded++;
        continue;
      }
      this.stats.injected++;
      deliver(ctx);
    }
  }

  /** Drop what is held (counted as discarded); the cache stays usable. */
  clear(): void {
    this.stats.discarded += this.held.length;
    this.held = [];
    this.heldBytes = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Drop what is held and never hold anything again. */
  close(): void {
    this.clear();
    this.closed = true;
  }

  snapshot(): EarlyClientHelloSnapshot {
    return {
      datagrams: this.held.length,
      bytes: this.heldBytes,
      ...this.stats,
      closed: this.closed,
    };
  }
}
