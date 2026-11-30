import { randomBytes } from "crypto";
import type { HashAlgorithms, SignatureAlgorithms } from "../cipher/const";
import type { SessionTypes } from "../cipher/suites/abstract";
import { debug } from "../imports/common";
import type { FlightDatagram } from "../record/builder";
import type { FragmentedHandshake } from "../record/message/fragment";
import type { Options } from "../socket";
import type { Handshake } from "../typings/domain";

const log = debug("werift-dtls : packages/dtls/src/context/dtls.ts : log");

/** Largest 48-bit DTLS record sequence number (RFC 6347 §4.1). */
export const DTLS12_MAX_RECORD_SEQUENCE = 2 ** 48 - 1;

/**
 * First epoch-0 record number of a cookie-bearing ClientHello (DTLS 1.2
 * only, and the dual-stack cookie path). A server that numbers its
 * HelloVerifyRequests itself (werift before this change: 1, 2, …) answers
 * each copy of the first ClientHello with the next number of its own, so
 * its late answer would carry the number right after the client's last
 * ClientHello copy and look like an echo of the cookie ClientHello. Starting
 * the cookie ClientHello far above any number such a server reaches with
 * HelloVerifyRequests keeps the two apart; echoing servers (werift, OpenSSL)
 * are still told apart by the echoed number. Records may skip numbers
 * (RFC 6347 §4.1). Immutable.
 * Test: tests/e2e/self12_high_latency_hvr.test.ts "connects (server numbers from $firstNumber, extendedMasterSecret=$extendedMasterSecret)"
 */
export const COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE = 0x10000;

export class DtlsContext {
  public options: Options;
  public sessionType: SessionTypes;

  version = { major: 255 - 1, minor: 255 - 2 };

  lastFlight: Handshake[] = [];
  /**
   * Datagrams of the last sent 1.2 flight, as unsequenced records: each
   * (re)send stamps fresh record sequence numbers (see
   * {@link nextRecordSequenceNumber}).
   */
  lastMessage: FlightDatagram[] = [];
  sequenceNumber = 0;
  epoch = 0;
  /**
   * Last record sequence number sent, per write epoch. RFC 6347 §4.1: every
   * record of an epoch gets its own sequence number, also a retransmitted
   * one, so a peer's replay window never discards a retransmission as a
   * duplicate. The epoch-0 counter keeps running after the switch to epoch 1
   * (a resent flight still contains epoch-0 records).
   */
  private readonly lastWriteSequenceByEpoch: number[] = [];
  /** Highest epoch of a received record that was successfully decrypted. */
  remoteEpoch = 0;
  flight = 0;
  handshakeCache: {
    [flight: number]: {
      isLocal: boolean;
      data: FragmentedHandshake[];
      flight: number;
    };
  } = {};
  /**
   * Last HelloVerify cookie (display / sessionId only). Verification is
   * stateless HMAC via {@link cookieSecret} + peer + ClientHello parameters.
   */
  cookie?: Buffer;
  /**
   * Secret for DTLS 1.2 HelloVerify cookies (RFC 6347 HMAC style).
   * Not shared across associations; never committed from peer input.
   */
  readonly cookieSecret = randomBytes(16);
  /**
   * True after a cookie-validated ClientHello has been committed into
   * cipher/srtp association state. Duplicate CH2 must not re-commit
   * (would regenerate serverRandom / ECDHE and desync cached Flight4).
   */
  clientHelloCommitted = false;
  /**
   * Incremented on every HelloVerifyRequest processed by the client (Flight3).
   * Older Flight3 retransmit loops observe a mismatch and stop (stale cookie).
   */
  hvrGeneration = 0;
  /**
   * @internal Record sequence number of the first record of the
   * cookie-bearing ClientHello this client sent last (see Flight3).
   */
  cookieClientHelloFirstRecordSequence?: number;
  /**
   * @internal Record sequence numbers this client sent ClientHello records
   * under in this handshake: a HelloVerifyRequest carrying one of them
   * echoes it (RFC 6347 §4.2.1); any other number is the server's own.
   */
  readonly clientHelloRecordSequences = new Set<number>();
  /**
   * Association-wide flight TX generation. Bumped on hard-close / version
   * commit away from 1.2 / fatal so in-flight `transport.send` completions
   * cannot surface error callbacks or drive further retransmit side effects.
   * Distinct from {@link hvrGeneration} (HVR re-challenge only).
   */
  flightTxGeneration = 0;
  requestedCertificateTypes: number[] = [];
  requestedSignatureAlgorithms: {
    hash: HashAlgorithms;
    signature: SignatureAlgorithms;
  }[] = [];
  remoteExtendedMasterSecret = false;
  /**
   * Epoch the peer announced with its ChangeCipherSpec during the current
   * handshake (record epoch + 1), 0 before it arrived. A Finished is only
   * accepted in this epoch, i.e. after the peer's ChangeCipherSpec.
   */
  remoteChangeCipherSpecEpoch = 0;
  /**
   * Set when a fatal peer alert / hard error aborts the 1.2 flight loop.
   * Flight.transmit checks this to stop retransmit and rethrow.
   */
  fatalError?: Error;

  /**
   * Cancelable retransmit sleeps for legacy 1.2 Flight.transmit.
   * Cleared by {@link cancelFlightTimers} on association hard-close / commit13.
   */
  private flightTimers = new Set<ReturnType<typeof setTimeout>>();
  private flightSleepResolvers = new Set<() => void>();

  constructor(options: Options, sessionType: SessionTypes) {
    this.options = options;
    this.sessionType = sessionType;
  }

  /**
   * Last record sequence number sent in the current write {@link epoch}
   * (-1 before the first record; every epoch starts at 0).
   */
  get recordSequenceNumber(): number {
    return this.lastWriteSequence(this.epoch);
  }

  set recordSequenceNumber(value: number) {
    this.lastWriteSequenceByEpoch[this.epoch] = value;
  }

  /** Allocate the next record sequence number of a write epoch. */
  nextRecordSequenceNumber(epoch = this.epoch): number {
    const next = this.lastWriteSequence(epoch) + 1;
    // RFC 6347 §4.1: the 48-bit number must not wrap within an epoch.
    if (next > DTLS12_MAX_RECORD_SEQUENCE) {
      throw new Error(`record sequence numbers of epoch ${epoch} exhausted`);
    }
    this.lastWriteSequenceByEpoch[epoch] = next;
    return next;
  }

  /** The record sequence number {@link nextRecordSequenceNumber} would return. */
  peekNextRecordSequenceNumber(epoch: number): number {
    return this.lastWriteSequence(epoch) + 1;
  }

  /**
   * Continue the numbering of `epoch` from `next` (never backwards): another
   * sender of the same epoch on this association (the parked DTLS 1.3
   * engine of a dual-stack client) used the numbers below it.
   */
  continueRecordSequenceFrom(epoch: number, next: number): void {
    this.lastWriteSequenceByEpoch[epoch] = Math.max(
      this.lastWriteSequence(epoch),
      next - 1,
    );
  }

  private lastWriteSequence(epoch: number): number {
    // Nothing sent yet: every epoch, epoch 0 included, starts at 0
    // (RFC 6347 §4.1).
    // Test: tests/record/sequenceNumber.test.ts "every write epoch, epoch 0 included, numbers its records from 0"
    return this.lastWriteSequenceByEpoch[epoch] ?? -1;
  }

  /**
   * Association-owned cancelable sleep (replaces bare timers/promises setTimeout
   * so close can cancel pending retransmit waits immediately).
   */
  flightSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(id);
        this.flightTimers.delete(id);
        this.flightSleepResolvers.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const id = setTimeout(done, ms);
      this.flightTimers.add(id);
      this.flightSleepResolvers.add(done);
      // Transport close wakes the sleeper so the caller can observe the signal.
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** Cancel all pending 1.2 flight retransmit timers (association teardown). */
  cancelFlightTimers(): void {
    // Invalidate any in-flight transport.send from Flight.transmit so late
    // rejections after close/fallback do not log as live association errors.
    this.flightTxGeneration += 1;
    for (const id of this.flightTimers) {
      clearTimeout(id);
    }
    this.flightTimers.clear();
    // Resolve sleepers so transmit loops can observe flight=99 / fatal and exit
    // (do not reject — Flight treats resolve + flight check as clean stop).
    for (const resolve of this.flightSleepResolvers) {
      resolve();
    }
    this.flightSleepResolvers.clear();
  }

  /**
   * Log-only connection label. Taken from the cookie's last 5 bytes (the MAC
   * part of werift's cookies), since the DTLS 1.2 HVR cookie starts with
   * `version || issuedAt` and that prefix is shared by every cookie of a second.
   */
  get sessionId() {
    return this.cookie
      ? this.cookie
          .subarray(Math.max(0, this.cookie.length - 5))
          .toString("hex")
      : "";
  }

  get sortedHandshakeCache() {
    return Object.entries(this.handshakeCache)
      .sort(([a], [b]) => Number(a) - Number(b))
      .flatMap(([, { data }]) =>
        data.sort((a, b) => a.message_seq - b.message_seq),
      );
  }

  /**
   * Handshake messages of the transcript in send order, up to a message of
   * `flight`: every message of an earlier flight, then the messages of
   * `flight` whose `message_seq` is below `messageSeq` (or equal to it when
   * `inclusive`). Verification transcripts (CertificateVerify, Finished,
   * extended master secret) are cut by sequence number instead of "whatever
   * the cache holds when the handler runs", so a retransmitted, duplicated
   * or reordered message never leaks into (or out of) the signed range.
   */
  handshakesBefore(
    flight: number,
    messageSeq: number,
    inclusive = false,
  ): FragmentedHandshake[] {
    return Object.entries(this.handshakeCache)
      .sort(([a], [b]) => Number(a) - Number(b))
      .flatMap(([f, { data }]) => {
        const n = Number(f);
        if (n > flight) return [];
        const sorted = data.sort((a, b) => a.message_seq - b.message_seq);
        if (n < flight) return sorted;
        return sorted.filter((h) =>
          inclusive ? h.message_seq <= messageSeq : h.message_seq < messageSeq,
        );
      });
  }

  /** Serialized {@link handshakesBefore} (the hashed / signed bytes). */
  transcriptBefore(flight: number, messageSeq: number, inclusive = false) {
    return Buffer.concat(
      this.handshakesBefore(flight, messageSeq, inclusive).map((h) =>
        h.serialize(),
      ),
    );
  }

  /**
   * Received messages of `flight` sorted by `message_seq`, and whether they
   * form the contiguous range `fromSeq..toSeq` (no gap: every message the
   * peer sent in between has arrived).
   */
  receivedRange(flight: number, fromSeq: number, toSeq: number) {
    const messages = (this.handshakeCache[flight]?.data ?? [])
      .filter((h) => h.message_seq >= fromSeq && h.message_seq <= toSeq)
      .sort((a, b) => a.message_seq - b.message_seq);
    const complete =
      toSeq >= fromSeq &&
      messages.length === toSeq - fromSeq + 1 &&
      messages.every((h, i) => h.message_seq === fromSeq + i);
    return { messages, complete };
  }

  bufferHandshakeCache(
    handshakes: FragmentedHandshake[],
    isLocal: boolean,
    flight: number,
  ) {
    if (!this.handshakeCache[flight]) {
      this.handshakeCache[flight] = { data: [], isLocal, flight };
    }

    const filtered = handshakes.filter((h) => {
      const exist = this.handshakeCache[flight].data.find(
        (t) => t.msg_type === h.msg_type,
      );
      if (exist) {
        log(this.sessionId, "exist", exist.summary, isLocal, flight);
        return false;
      }
      return true;
    });

    this.handshakeCache[flight].data = [
      ...this.handshakeCache[flight].data,
      ...filtered,
    ];
  }
}
