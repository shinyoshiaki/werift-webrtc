import { promises as dns } from "node:dns";
import { isIP, SocketAddress } from "node:net";
import {
  AddressFamilyMismatch,
  TransactionCancelled,
  TransactionChallenge,
  TransactionFailed,
  TransactionIntegrityViolation,
  TransactionTimeout,
} from "../exceptions";
import { type Address, debug, Event } from "../imports/common";
import type { Protocol, TransactionRequestOptions } from "../types/model";
import { classes, RETRY_MAX, RETRY_RTO } from "./const";
import type {
  Message,
  StunIntegrityKey,
  StunIntegrityKeyInput,
} from "./message";

const log = debug("werift-ice:packages/ice/src/stun/transaction.ts");

/**
 * Resolve a request target to a concrete IP before creating a Transaction so
 * response source-address checks match the UDP peer address (hostname ≠ IP).
 *
 * `family` is the family of the socket that will carry the request: a
 * hostname resolves only in that family, and an IP literal of the other
 * family throws AddressFamilyMismatch instead of retransmitting into a send
 * that cannot succeed. Family 0 means unknown: no preference, no check.
 */
export async function resolveRequestAddress(
  addr: Address,
  family: 0 | 4 | 6 = 0,
): Promise<Address> {
  const literalFamily = isIP(addr[0]);
  if (literalFamily) {
    if (family !== 0 && literalFamily !== family) {
      throw new AddressFamilyMismatch(addr, family);
    }
    return addr;
  }
  const looked = await dns.lookup(addr[0], { family });
  return [looked.address, addr[1]];
}

/**
 * Normalize legacy positional args and the options-object form into one shape.
 * Existing callers pass `(retransmissions?, onRequestSent?)`.
 */
export function normalizeTransactionOptions(
  retransmissionsOrOptions?: number | TransactionRequestOptions,
  onRequestSent?: (attempt: number) => void,
): TransactionRequestOptions {
  if (
    retransmissionsOrOptions !== null &&
    typeof retransmissionsOrOptions === "object"
  ) {
    return retransmissionsOrOptions;
  }
  // After the object branch, only number | undefined remains (legacy positional API).
  const retransmissions =
    typeof retransmissionsOrOptions === "number"
      ? retransmissionsOrOptions
      : undefined;
  return {
    retransmissions,
    onRequestSent,
  };
}

/**
 * Compare ICE transport addresses (host, port).
 * IPv6 literals are compared in canonical form because the socket reports
 * `::1` even when the peer was configured as `0:0:0:0:0:0:0:1`.
 */
export function addressEquals(a: Address, b: Address): boolean {
  return a[1] === b[1] && canonicalHost(a[0]) === canonicalHost(b[0]);
}

// Only used for comparison; never for the address a packet is sent to,
// since SocketAddress drops the zone id (`fe80::1%eth0`).
function canonicalHost(host: string): string {
  return isIP(host) === 6
    ? new SocketAddress({ address: host, family: "ipv6" }).address
    : host;
}

/** Whether `message` carries MESSAGE-INTEGRITY or MESSAGE-INTEGRITY-SHA256. */
export function hasMessageIntegrity(message: Message): boolean {
  return (
    message.attributesKeys.includes("MESSAGE-INTEGRITY") ||
    message.attributesKeys.includes("MESSAGE-INTEGRITY-SHA256")
  );
}

/**
 * A long-term credential challenge (RFC 8489 §9.2.4): a 401 (Unauthenticated)
 * or 438 (Stale Nonce) error response without MESSAGE-INTEGRITY.
 */
export function isUnauthenticatedChallenge(message: Message): boolean {
  if (message.messageClass !== classes.ERROR || hasMessageIntegrity(message)) {
    return false;
  }
  const [errorCode] = message.getAttributeValue("ERROR-CODE") ?? [];
  return errorCode === 401 || errorCode === 438;
}

export class Transaction {
  private request: Message;
  private addr: Address;
  private protocol: Protocol;

  private timeoutDelay: number;
  private readonly retransmitInterval?: number;
  ended = false;
  private tries = 0;
  private readonly triesMax: number;
  private readonly onResponse = new Event<[Message, Address]>();
  private readonly onRequestSent?: (attempt: number) => void;
  private readonly signal?: AbortSignal;
  private readonly failOnSendError: boolean;
  /** Remote address this transaction was sent to; responses must match. */
  readonly expectedAddr: Address;
  /**
   * When set, protocol layers re-parse the wire response with this key so
   * MESSAGE-INTEGRITY failures are rejected before responseReceived. The one
   * exception is a TURN long-term credential challenge (unsigned 401/438),
   * which TurnProtocol passes to challengeReceived instead.
   */
  readonly integrityKey?: Buffer;
  /**
   * The key protocol layers sign and verify with: `integrityKey`, or its
   * prepared form when the options carry a matching one.
   * @internal
   */
  readonly verifyKey?: StunIntegrityKeyInput;
  private waitTimer?: ReturnType<typeof setTimeout>;
  private waitResolve?: () => void;
  private onAbort?: () => void;

  constructor(
    request: Message,
    addr: Address,
    protocol: Protocol,
    retransmissionsOrOptions?: number | TransactionRequestOptions,
    onRequestSent?: (attempt: number) => void,
  ) {
    this.request = request;
    this.addr = addr;
    this.protocol = protocol;
    const options = normalizeTransactionOptions(
      retransmissionsOrOptions,
      onRequestSent,
    );
    // responseTimeout is independent of retransmission count (RFC 7675 / 8445)
    this.timeoutDelay = options.responseTimeout ?? RETRY_RTO;
    this.retransmitInterval = options.retransmitInterval;
    // triesMax = initial send + retransmissions
    this.triesMax =
      this.retransmitInterval !== undefined
        ? Math.max(1, Math.ceil(this.timeoutDelay / this.retransmitInterval))
        : 1 + (options.retransmissions ?? RETRY_MAX);
    this.onRequestSent = options.onRequestSent;
    this.signal = options.signal;
    this.failOnSendError = options.failOnSendError ?? false;
    this.expectedAddr = addr;
    this.integrityKey = options.integrityKey;
    this.verifyKey = transactionIntegrityKey(options);
    // A retransmission repeats the first send (no new SPED round-robin).
    // Test: tests/sped/transaction-bytes.test.ts "再送は最初の serialize bytes を使い round-robin をやり直さない"
    request.fixBytes();
  }

  /**
   * Accept a matching authenticated non-error response from the expected
   * remote address. Wrong address, missing MESSAGE-INTEGRITY (when required),
   * or non-success class is rejected without completing the transaction
   * (wrong address / unauthenticated responses are ignored so we keep waiting).
   * An unsigned 401/438 challenge is not accepted here even for long-term
   * credentials; only challengeReceived takes it.
   */
  responseReceived = (message: Message, addr: Address) => {
    if (!this.accepts(addr)) {
      return;
    }

    // RFC 7675 authenticated consent: integrityKey requires MESSAGE-INTEGRITY
    // or MESSAGE-INTEGRITY-SHA256 (RFC 8489; with both, SHA-256 is the one
    // verified). Wire HMAC is verified by protocol layers via
    // parseMessage(data, key), which accepts either algorithm;
    // this presence check is defense-in-depth if responseReceived is called
    // with a constructed Message that skipped the wire re-parse path.
    if (this.integrityKey && !hasMessageIntegrity(message)) {
      log("ignore unauthenticated STUN response (MESSAGE-INTEGRITY required)");
      return;
    }

    if (message.messageClass === classes.RESPONSE) {
      this.onResponse.execute(message, addr);
      this.onResponse.complete();
    } else {
      // ERROR class or other non-success
      this.onResponse.error(new TransactionFailed(message, addr));
    }
  };

  /**
   * Fail the transaction with TransactionChallenge on a long-term credential
   * challenge: an unsigned 401/438 error response (RFC 8489 §9.2.4) to this
   * request's method, from the expected remote address. Any other message is
   * ignored. Only TurnProtocol calls this: short-term credential checks (ICE
   * connectivity checks, consent) have no challenge and keep requiring
   * MESSAGE-INTEGRITY through responseReceived.
   */
  challengeReceived = (message: Message, addr: Address) => {
    if (!this.accepts(addr)) {
      return;
    }
    if (
      !isUnauthenticatedChallenge(message) ||
      message.messageMethod !== this.request.messageMethod
    ) {
      log("ignore STUN response that is not a long-term credential challenge");
      return;
    }
    this.onResponse.error(new TransactionChallenge(message, addr));
  };

  /**
   * Fail the transaction with TransactionIntegrityViolation: a response from
   * the expected remote address failed MESSAGE-INTEGRITY validation on a
   * reliable transport, where it cannot be a retransmission race
   * (RFC 8489 §9.2.5).
   */
  integrityViolated = (addr: Address) => {
    if (!this.accepts(addr)) {
      return;
    }
    this.fail(new TransactionIntegrityViolation(addr));
  };

  /** Whether a response from `addr` may settle this transaction. */
  private accepts(addr: Address) {
    if (this.ended || this.onResponse.length === 0) {
      return false;
    }

    // RFC 7675 / ICE: only responses from the request's transport address.
    if (!addressEquals(this.expectedAddr, addr)) {
      log(
        "ignore STUN response from unexpected address",
        addr,
        "expected",
        this.expectedAddr,
      );
      return false;
    }
    return true;
  }

  run = async () => {
    try {
      if (this.signal?.aborted) {
        throw new TransactionTimeout();
      }
      this.attachAbortListener();
      this.retry().catch((e) => {
        log("retry failed", e);
      });
      const res = await this.onResponse.asPromise();
      return res;
    } catch (error) {
      throw error;
    } finally {
      this.cancel();
    }
  };

  private attachAbortListener() {
    if (!this.signal) {
      return;
    }
    this.onAbort = () => {
      this.failWithTimeout();
    };
    this.signal.addEventListener("abort", this.onAbort, { once: true });
  }

  private failWithTimeout() {
    this.fail(new TransactionTimeout());
  }

  /**
   * End the transaction with `error`: a `run()` still waiting for a response
   * rejects with it (e.g. the connection it was sent on closed).
   */
  fail(error: Error) {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.clearWait();
    if (this.onResponse.length > 0) {
      this.onResponse.error(error);
    }
  }

  private clearWait() {
    if (this.waitTimer !== undefined) {
      clearTimeout(this.waitTimer);
      this.waitTimer = undefined;
    }
    const resolve = this.waitResolve;
    this.waitResolve = undefined;
    resolve?.();
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.ended || this.signal?.aborted) {
        resolve();
        return;
      }
      this.waitResolve = resolve;
      this.waitTimer = setTimeout(() => {
        this.waitTimer = undefined;
        this.waitResolve = undefined;
        resolve();
      }, ms);
    });
  }

  private retry = async () => {
    while (this.tries < this.triesMax && !this.ended) {
      this.onRequestSent?.(this.tries);
      this.protocol.sendStun(this.request, this.addr).catch((e) => {
        log("send stun failed", e);
        if (this.failOnSendError) {
          this.fail(e);
        }
      });
      if (this.retransmitInterval !== undefined) {
        // timeoutDelay is what is left of the deadline.
        const interval = Math.min(this.retransmitInterval, this.timeoutDelay);
        await this.wait(interval);
        this.timeoutDelay -= interval;
      } else {
        await this.wait(this.timeoutDelay);
        this.timeoutDelay *= 2;
      }
      if (this.ended) {
        break;
      }
      this.tries++;
    }
    if (this.tries >= this.triesMax && !this.ended) {
      log(`retry failed times:${this.tries} maxLimit:${this.triesMax}`);
      this.failWithTimeout();
    }
  };

  /** Fail an in-flight wait so ICE restart does not apply a stale response. */
  abandon() {
    this.failWithTimeout();
  }

  /**
   * End the transaction. A `run()` still waiting for a response rejects with
   * `TransactionCancelled`, so whoever awaits it (and its timers) settles
   * instead of waiting forever on a closed protocol.
   */
  cancel() {
    // Most transactions have settled: no error (with its stack) for them.
    if (!this.ended) this.fail(new TransactionCancelled());
    this.ended = true;
    this.clearWait();
    if (this.signal && this.onAbort) {
      this.signal.removeEventListener("abort", this.onAbort);
      this.onAbort = undefined;
    }
    // TURN 401 / 438 retries re-sign the same Message.
    // Test: tests/ice/turn.test.ts "connects through local turn server over udp"
    this.request.releaseBytes();
  }
}

/**
 * Build Transaction options for Protocol.request, folding integrityKey into
 * options so response path can re-verify MESSAGE-INTEGRITY.
 */
export function buildTransactionOptions(
  integrityKey: Buffer | undefined,
  retransmissionsOrOptions?: number | TransactionRequestOptions,
  onRequestSent?: (attempt: number) => void,
): TransactionRequestOptions {
  const options = normalizeTransactionOptions(
    retransmissionsOrOptions,
    onRequestSent,
  );
  if (integrityKey && !options.integrityKey) {
    options.integrityKey = integrityKey;
  }
  return options;
}

/**
 * The key to sign a request and verify its responses with: the options'
 * `integrityKey`, or `preparedIntegrityKey` when it holds the same bytes (so
 * an external Protocol that forwards the options with another key still gets
 * its own key).
 * Test: tests/stun/preparedIntegrityKey.test.ts "the prepared key is used only when its bytes equal integrityKey"
 * @internal
 */
export function transactionIntegrityKey(options: {
  integrityKey?: Buffer;
  preparedIntegrityKey?: StunIntegrityKey;
}): StunIntegrityKeyInput | undefined {
  const { integrityKey, preparedIntegrityKey } = options;
  if (!integrityKey) return undefined;
  return preparedIntegrityKey?.bytes.equals(integrityKey)
    ? preparedIntegrityKey
    : integrityKey;
}
