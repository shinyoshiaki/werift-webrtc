import type { CandidatePair } from "../../../ice/src";
import {
  allowsAuthenticatedDtlsDelivery,
  type IceDatagramContext,
  isAuthenticatedHandshakePair,
} from "../../../ice/src/internal/datagram";
import { isDtls } from "../utils";

/**
 * Bounds of {@link EarlyClientHelloCache}. A ClientHello flight is one
 * datagram in practice (a DTLS 1.3 ClientHello with a hybrid ML-KEM key share
 * is about 1.5 KB and may take two at a small MTU), so these limits hold the
 * first flight with room for a fragmented one and nothing more.
 * @see tests/issue/926.test.ts "the datagram and byte limits drop the newest datagrams and count them"
 * @see tests/issue/926.test.ts "the retention timer drops what the cache holds"
 */
export const EARLY_CLIENT_HELLO_LIMITS = {
  /** Datagrams held at most. */
  maxDatagrams: 4,
  /** Bytes held at most (sum of the datagram sizes). */
  maxBytes: 16 * 1024,
  /**
   * How long the oldest held datagram is kept (ms). The client retransmits
   * its ClientHello anyway; past this, the cache only spares memory.
   */
  retentionMs: 5_000,
} as const;

/** DTLS record header (type, version, epoch, sequence_number, length). */
const RECORD_HEADER_LENGTH = 13;
/** DTLS handshake header (msg_type, length, message_seq, fragment_offset, fragment_length). */
const HANDSHAKE_HEADER_LENGTH = 12;
const CONTENT_TYPE_HANDSHAKE = 22;
const HANDSHAKE_TYPE_CLIENT_HELLO = 1;

/**
 * Whether `bytes` starts with a plaintext (epoch 0) DTLS handshake record that
 * carries a ClientHello fragment. DTLS 1.2 and 1.3 share this record form for
 * the first flight (DTLSPlaintext, RFC 6347 §4.1 / RFC 9147 §4), so a
 * fragmented DTLS 1.3 ClientHello passes datagram by datagram.
 */
export function isClientHelloDatagram(bytes: Buffer): boolean {
  if (!isDtls(bytes)) return false;
  if (bytes.length < RECORD_HEADER_LENGTH + HANDSHAKE_HEADER_LENGTH) {
    return false;
  }
  if (bytes[0] !== CONTENT_TYPE_HANDSHAKE) return false;
  // epoch 0: the first flight is never protected.
  if (bytes.readUInt16BE(3) !== 0) return false;
  return bytes[RECORD_HEADER_LENGTH] === HANDSHAKE_TYPE_CLIENT_HELLO;
}

/**
 * The part of a ClientHello datagram a retransmission repeats: everything but
 * the record sequence number (RFC 6347 §4.1 / RFC 9147 §4: a retransmitted
 * record gets a new one; the handshake fragment stays the same).
 */
function retransmissionKey(bytes: Buffer): string {
  return Buffer.concat([bytes.subarray(0, 5), bytes.subarray(11)]).toString(
    "base64",
  );
}

/** Statistics of {@link EarlyClientHelloCache} (counts since creation). */
export interface EarlyClientHelloSnapshot {
  /** Datagrams held now. */
  datagrams: number;
  /** Bytes held now. */
  bytes: number;
  /** Datagrams that were held. */
  stored: number;
  /** Retransmissions of a held datagram, not held twice. */
  duplicates: number;
  /** Datagrams refused by the datagram / byte limit. */
  droppedDatagrams: number;
  droppedBytes: number;
  /** Held datagrams dropped (generation change, role, close, expiry). */
  discarded: number;
  /** Held datagrams handed to the DTLS server. */
  injected: number;
  /** The cache no longer holds anything (closed or used). */
  closed: boolean;
}

/**
 * @internal ClientHello datagrams that reached a non-SPED transport before
 * its DTLS server socket existed.
 *
 * Each peer creates its DTLS socket when its own ICE transport connects. When
 * the DTLS client side connects first, its first ClientHello reaches the
 * server side before the server socket exists; without this cache it is lost
 * and the handshake waits for the client's retransmission timeout (400 ms
 * with DTLS-SRTP). Like libwebrtc (`cached_client_hello_` of
 * `p2p/dtls/dtls_transport.cc`), the transport keeps that first flight and
 * hands it to the server socket as soon as it is created.
 *
 * What is held is limited to datagrams {@link offer} accepted: a ClientHello
 * datagram ({@link isClientHelloDatagram}) from an authenticated pair of the
 * current ICE generation whose protocol and 5-tuple match
 * (`allowsAuthenticatedDtlsDelivery`, the rule of direct DTLS delivery; the
 * retained previous selected pair never counts). The owner decides whether
 * it can still become the DTLS server.
 *
 * Limits ({@link EARLY_CLIENT_HELLO_LIMITS}): a retransmission of a held
 * datagram is not held again, and past the datagram / byte limit the newest
 * datagram is dropped (and counted). Keeping the oldest keeps the first
 * flight complete: a later datagram is a retransmission of it or a later
 * fragment that the client sends again anyway. The oldest held datagram
 * expires after `retentionMs`, which drops everything held (the timer is
 * unref'd and cancelled by {@link clear} / {@link close}).
 * @see tests/issue/926.test.ts "issue 926: the first ClientHello is not lost when the DTLS server starts late"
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
   * Hold `ctx` if it is a ClientHello datagram of an authenticated pair of
   * `liveGeneration`. Held datagrams of another generation are dropped first.
   * Returns whether `ctx` is held now (a retransmission of a held datagram
   * counts as held).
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
    // The ICE layer may reuse its receive buffer: hold a copy.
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
   * Hand every held datagram that is still deliverable (`liveGeneration`, its
   * pair still in the checklist (`isLivePair`; a remote-only ICE restart
   * replaces the pairs without a new generation) and authenticated, protocol
   * and 5-tuple matching) to `deliver`, in arrival order, and close the
   * cache. The rest is discarded.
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
      // Re-read the pair's authentication now instead of trusting arrival.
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
