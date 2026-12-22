import {
  CONNECTIVITY_CHECK_TA_MS,
  connectivityCheckLifetimeMs,
} from "./connectivityCheck";
import { TransactionTimeout } from "./exceptions";
import type { CandidatePair } from "./iceBase";
import type { Address } from "./imports/common";
import type { Message } from "./stun/message";
import type { TransactionRequestOptions } from "./types/model";

/** The options `Connection.checkRequestOptions` returns: a complete schedule. */
export type CheckRequestOptions = TransactionRequestOptions & {
  retransmissions: number;
  responseTimeout: number;
  maxResponseTimeout: number;
};

/** One Binding request of a check, and whether it carries USE-CANDIDATE. */
export type CheckAttempt = { request: Message; nominate: boolean };

export type PairCheckOutcome = {
  /** The request that was answered (or failed the check). */
  attempt: CheckAttempt;
} & (
  | {
      response: Message;
      addr: Address;
      /**
       * Seconds; undefined when the answered request was retransmitted: the
       * response may answer any of its sends, so it says nothing about the
       * RTT (Karn's algorithm).
       */
      rtt?: number;
      error?: undefined;
    }
  | { error: unknown }
);

type PairCheckHost = {
  pair: CandidatePair;
  /** The remote password, the requests' integrity key. */
  integrityKey: Buffer;
  /** Ends every transaction of the check. */
  signal: AbortSignal;
  /** A new request for a triggered check; undefined: it cannot be sent. */
  build: () => CheckAttempt | undefined;
  options: () => CheckRequestOptions;
};

/**
 * The connectivity check of one In-Progress pair: an ordinary transaction,
 * plus a new one each time the peer's own check arrives on the pair
 * (`trigger`), shared by the live and the provisional checklist.
 *
 * RFC 8445 §7.3.1.4: a check received on an In-Progress pair cancels the
 * transaction in flight (it is not retransmitted any more, but a response
 * is still accepted until its deadline) and triggers a new check at once.
 * The peer's check shows that its path (its NAT) just opened, which may be
 * long before the next retransmission, or after the last one. Without the
 * triggered check the agent waits up to 2 s, or fails the pair the peer
 * already found valid.
 *
 * The first success ends the check, an error response too; it times out once
 * no transaction is left. Triggered transactions are bounded: their spacing
 * starts at Ta and doubles, and none starts once the lifetime of the first
 * transaction passed, so a check ends within two lifetimes even toward a
 * peer that keeps checking but never answers. ICE-TCP retransmits nothing
 * and its request is not lost, so it is never triggered.
 *
 * @see tests/ice/triggered-check.test.ts "a late peer check connects both agents at once, whenever it arrives in the check's lifetime (start $startMs ms, early controlling $earlyControlling, provisional $provisional)"
 * @see tests/pbt/triggeredCheck/triggeredCheckProperty.test.ts "fixed: both agents connect soon after the path opens, and never end on different outcomes (the controlling agent started %s ms earlier)"
 */
export class PairCheck {
  private readonly host: PairCheckHost;
  private readonly ended = new AbortController();
  private settle!: (outcome: PairCheckOutcome) => void;
  private settled = false;
  /** Transactions still waiting for a response. */
  private active = 0;
  /** Stops the retransmissions of the newest transaction. */
  private current?: AbortController;
  private lastStartedAt = 0;
  /** No triggered transaction starts from here on. */
  private triggerDeadline = 0;
  private spacing = CONNECTIVITY_CHECK_TA_MS;
  private deferred?: ReturnType<typeof setTimeout>;

  constructor(host: PairCheckHost) {
    this.host = host;
  }

  /** Send `first` and wait for the outcome of the check; never rejects. */
  async run(first: CheckAttempt): Promise<PairCheckOutcome> {
    const { pair, options } = this.host;
    const outcome = new Promise<PairCheckOutcome>((resolve) => {
      this.settle = resolve;
    });
    const trigger = () => this.trigger();
    const firstOptions = options();
    this.triggerDeadline =
      performance.now() + connectivityCheckLifetimeMs(firstOptions);
    if (pair.localCandidate.transport.toLowerCase() !== "tcp") {
      pair.triggerCheck = trigger;
    }
    try {
      void this.start(first, firstOptions);
      return await outcome;
    } finally {
      this.settled = true;
      if (pair.triggerCheck === trigger) pair.triggerCheck = undefined;
      if (this.deferred !== undefined) clearTimeout(this.deferred);
      this.deferred = undefined;
      this.ended.abort();
    }
  }

  /** The peer's authenticated check arrived on the pair. */
  private trigger() {
    if (this.settled || this.deferred !== undefined) return;
    const now = performance.now();
    const at = Math.max(now, this.lastStartedAt + this.spacing);
    if (at >= this.triggerDeadline) return;
    if (at > now) {
      this.deferred = setTimeout(() => {
        this.deferred = undefined;
        this.startTriggered();
      }, at - now);
      return;
    }
    this.startTriggered();
  }

  private startTriggered() {
    if (this.settled || this.host.signal.aborted) return;
    const attempt = this.host.build();
    if (!attempt) return;
    this.spacing *= 2;
    this.current?.abort();
    void this.start(attempt, this.host.options());
  }

  private async start(attempt: CheckAttempt, options: CheckRequestOptions) {
    const { pair, integrityKey, signal } = this.host;
    const superseded = new AbortController();
    this.current = superseded;
    this.active++;
    pair.requestsSent++;
    let retransmitted = false;
    const startedAt = performance.now();
    this.lastStartedAt = startedAt;
    try {
      const [response, addr] = await pair.protocol.request(
        attempt.request,
        pair.remoteAddr,
        integrityKey,
        {
          ...options,
          onRequestSent: (count) => {
            if (count > 0) retransmitted = true;
            options.onRequestSent?.(count);
          },
          stopRetransmissions: superseded.signal,
          signal: AbortSignal.any([signal, this.ended.signal]),
        },
      );
      this.settle({
        attempt,
        response,
        addr,
        rtt: retransmitted ? undefined : (performance.now() - startedAt) / 1000,
      });
    } catch (error) {
      this.active--;
      // Another transaction may still be answered.
      if (
        error instanceof TransactionTimeout &&
        this.active > 0 &&
        !signal.aborted
      ) {
        return;
      }
      this.settle({ attempt, error });
    }
  }
}
