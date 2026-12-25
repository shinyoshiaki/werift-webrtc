import {
  CONNECTIVITY_CHECK_TA_MS,
  type ConnectivityCheckTiming,
} from "./connectivityCheck";
import { TransactionTimeout } from "./exceptions";
import type { CandidatePair } from "./iceBase";
import type { Address } from "./imports/common";
import type { MessageIntegrityMode } from "./stun/const";
import type { Message, StunIntegrityKey } from "./stun/message";

/** One Binding request of a check, and whether it carries USE-CANDIDATE. */
export type CheckAttempt = { request: Message; nominate: boolean };

export type PairCheckOutcome = {
  /** The request that was answered (or failed the check). */
  attempt: CheckAttempt;
} & (
  | {
      response: Message;
      addr: Address;
      /** Seconds. */
      rtt: number;
      error?: undefined;
    }
  | { error: unknown }
);

type PairCheckHost = {
  pair: CandidatePair;
  /** The remote password, the requests' integrity key. */
  integrityKey: Buffer;
  /** `integrityKey` already prepared, so a request does not prepare it again. */
  preparedIntegrityKey?: StunIntegrityKey;
  integrityAlgorithm?: MessageIntegrityMode;
  /** Ends every transaction of the check. */
  signal: AbortSignal;
  /** The next request of the check; undefined: it cannot be sent now. */
  build: () => CheckAttempt | undefined;
  /** Read again for every request: the interval follows the checklist's load. */
  timing: () => ConnectivityCheckTiming;
};

/**
 * The connectivity check of one In-Progress pair, shared by the live and the
 * provisional checklist: a Binding request every `intervalMs` until one is
 * answered or `timeoutMs` passed.
 *
 * Every request is a transaction of its own (as the pings of libwebrtc and
 * pion/ice), not a retransmission: an answer belongs to exactly one request,
 * so its RTT is known, and an answer slower than the interval still counts,
 * because every request stays answerable until the check ends. The first
 * success ends the check, an error response too.
 *
 * RFC 8445 §7.3.1.4: the peer's own check on the pair (`trigger`) sends the
 * next request at once. It shows that the peer's path (its NAT) just opened.
 * Triggered requests keep a spacing that starts at Ta and doubles up to
 * the interval. Each
 * gives the pair `timeoutMs` from then on, but none is triggered once the
 * first `timeoutMs` passed, so a check ends within twice that time even
 * toward a peer that keeps checking but never answers.
 *
 * ICE-TCP (no interval) sends once and is never triggered.
 *
 * @see tests/ice/triggered-check.test.ts "a late peer check connects both agents at once, whenever it arrives in the check's lifetime (start $startMs ms, early controlling $earlyControlling, provisional $provisional)"
 * @see tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts "fixed: both agents connect soon after the path opens, and never end on different outcomes (the controlling agent started %s ms earlier)"
 */
export class PairCheck {
  private readonly host: PairCheckHost;
  private readonly ended = new AbortController();
  private settle!: (outcome: PairCheckOutcome) => void;
  private latest!: CheckAttempt;
  private lastSentAt = 0;
  /** No request is triggered from here on. */
  private triggerDeadline = 0;
  private spacing = CONNECTIVITY_CHECK_TA_MS;
  /** A triggered request is scheduled and was not sent yet. */
  private triggered = false;
  private next?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(host: PairCheckHost) {
    this.host = host;
  }

  /** Send `first` and wait for the outcome of the check; never rejects. */
  async run(first: CheckAttempt): Promise<PairCheckOutcome> {
    const { pair, timing, signal } = this.host;
    const outcome = new Promise<PairCheckOutcome>((resolve) => {
      this.settle = resolve;
    });
    const trigger = () => this.trigger();
    const { intervalMs, timeoutMs } = timing();
    this.triggerDeadline = performance.now() + timeoutMs;
    if (intervalMs !== undefined) pair.triggerCheck = trigger;
    // Stops the requests in flight at once; their ends are not outcomes.
    const abort = () => {
      this.settle({ attempt: this.latest, error: new TransactionTimeout() });
      this.ended.abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      this.expireIn(timeoutMs);
      this.send(first);
      if (signal.aborted) abort();
      return await outcome;
    } finally {
      signal.removeEventListener("abort", abort);
      if (pair.triggerCheck === trigger) pair.triggerCheck = undefined;
      clearTimeout(this.next);
      clearTimeout(this.expiry);
      this.ended.abort();
    }
  }

  private expireIn(ms: number) {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(
      () =>
        this.settle({ attempt: this.latest, error: new TransactionTimeout() }),
      ms,
    );
  }

  /** The peer's authenticated check arrived on the pair. */
  private trigger() {
    if (this.triggered) return;
    const { intervalMs = 0, timeoutMs } = this.host.timing();
    const now = performance.now();
    const at = Math.max(
      now,
      this.lastSentAt + Math.min(this.spacing, intervalMs),
    );
    if (at >= this.triggerDeadline) return;
    this.expireIn(at - now + timeoutMs);
    this.spacing *= 2;
    this.triggered = true;
    if (at <= now) this.sendNext();
    else this.scheduleNext(at - now);
  }

  private scheduleNext(ms: number) {
    clearTimeout(this.next);
    this.next = setTimeout(() => this.sendNext(), ms);
  }

  private sendNext() {
    this.triggered = false;
    if (this.ended.signal.aborted) return;
    const attempt = this.host.build();
    if (attempt) this.send(attempt);
    else this.scheduleAfterInterval();
  }

  private scheduleAfterInterval() {
    const { intervalMs } = this.host.timing();
    if (intervalMs !== undefined) this.scheduleNext(intervalMs);
  }

  private send(attempt: CheckAttempt) {
    this.latest = attempt;
    this.lastSentAt = performance.now();
    this.scheduleAfterInterval();
    void this.request(attempt);
  }

  private async request(attempt: CheckAttempt) {
    const { pair, integrityKey, integrityAlgorithm, timing } = this.host;
    const { preparedIntegrityKey } = this.host;
    pair.requestsSent++;
    const sentAt = this.lastSentAt;
    try {
      const [response, addr] = await pair.protocol.request(
        attempt.request,
        pair.remoteAddr,
        // A `Protocol` implementation gets its own copy on every request.
        // Test: tests/stun/preparedIntegrityKey.test.ts "Protocol.request receives the remote password bytes as a fresh Buffer on every connectivity and consent check"
        Buffer.from(integrityKey),
        {
          retransmissions: 0,
          responseTimeout: timing().timeoutMs,
          integrityAlgorithm,
          preparedIntegrityKey,
          signal: this.ended.signal,
        },
      );
      this.settle({
        attempt,
        response,
        addr,
        rtt: (performance.now() - sentAt) / 1000,
      });
    } catch (error) {
      // An unanswered request does not end the check, `expiry` does.
      if (error instanceof TransactionTimeout) return;
      this.settle({ attempt, error });
    }
  }
}
