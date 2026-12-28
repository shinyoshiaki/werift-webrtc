// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** How much may be in flight, and how long to wait for its SACK. */

import { uint32Gte } from "../imports/commonSansIo";
import type { SctpContext } from "./context";
// Classes that are only types here; scriptc compiles them only when loaded.
import "./context";

/** Association.Max.Retrans: expiries in a row that end the association. */
export const SCTP_MAX_ASSOCIATION_RETRANS = 10;
const SCTP_RTO_ALPHA = 1 / 8;
const SCTP_RTO_BETA = 1 / 4;
// RFC 9260 RTO.Initial/RTO.Min/RTO.Max defaults and bounds are in seconds.
export const SCTP_RTO_INITIAL = 3;
const SCTP_RTO_MIN = 1;
export const SCTP_RTO_MAX = 60;

/** The round-trip time and the retransmission timeout (RFC 9260 §6.3.1). */
export class RttEstimator {
  private srtt?: number;
  private rttvar?: number;
  /** In seconds. */
  rto = SCTP_RTO_INITIAL;

  private readonly context: SctpContext;

  constructor(context: SctpContext) {
    this.context = context;
  }

  updateRto(R: number) {
    if (!this.srtt) {
      this.rttvar = R / 2;
      this.srtt = R;
    } else {
      this.rttvar =
        (1 - SCTP_RTO_BETA) * this.rttvar! +
        SCTP_RTO_BETA * Math.abs(this.srtt - R);
      this.srtt = (1 - SCTP_RTO_ALPHA) * this.srtt + SCTP_RTO_ALPHA * R;
    }
    this.rto = Math.max(
      SCTP_RTO_MIN,
      Math.min(this.srtt + 4 * this.rttvar, SCTP_RTO_MAX),
    );
  }

  /**
   * When a timer of the current RTO (in seconds) started now is due. Whole
   * milliseconds, as a Node timer counts them.
   */
  rtoFromNow(now = this.context.monotonicNow()): number {
    return now + Math.floor(this.rto * 1000);
  }
}

/**
 * L of RFC 9260 §7.2.1: slow start grows cwnd by at most this many full
 * packets per SACK. 2 makes up for a peer that acknowledges every second
 * packet (cwnd still doubles per round trip); RFC 3465 §2.3 allows it except
 * in the slow start after a retransmission timeout, where L is 1.
 * Test: tests/sack.test.ts "slow start grows cwnd by two packets per SACK, by one after a T3 expiry"
 */
const SCTP_SLOW_START_ABC_LIMIT = 2;

/** The congestion window (RFC 9260 §7.2). Sizes are those of `bookSize`. */
export class CongestionControl {
  cwnd: number;
  fastRecoveryExit?: number;
  /** Fast Retransmit may send one chunk beyond cwnd. */
  fastRecoveryTransmit = false;
  partialBytesAcked = 0;
  /**
   * In the slow start that follows a T3 expiry, until cwnd passes ssthresh
   * or Fast Recovery starts (see {@link SCTP_SLOW_START_ABC_LIMIT}).
   */
  slowStartAfterTimeout = false;
  /** Slow start threshold. */
  ssthresh?: number;

  private readonly maxPayloadSize: number;

  constructor(maxPayloadSize: number) {
    this.maxPayloadSize = maxPayloadSize;
    this.cwnd = 3 * maxPayloadSize;
  }

  /** What one transmission may add to `flightSize`, whatever cwnd is. */
  burstLimit(flightSize: number): number {
    return (
      flightSize +
      (this.fastRecoveryExit !== undefined
        ? 2 * this.maxPayloadSize
        : 4 * this.maxPayloadSize)
    );
  }

  /**
   * After a SACK.
   * @param grow The SACK advanced the cumulative TSN while cwnd was fully used.
   * @param lossAt The highest TSN sent, when the SACK showed a loss.
   * @param isRetransmitPending Whether a chunk waits for its retransmission.
   */
  onSack(
    cumulativeTsn: number,
    ackedBytes: number,
    grow: boolean,
    lossAt: number | undefined,
    isRetransmitPending: boolean,
  ) {
    if (this.fastRecoveryExit === undefined) {
      if (grow) {
        if (this.cwnd <= this.ssthresh!) {
          const limit = this.slowStartAfterTimeout
            ? 1
            : SCTP_SLOW_START_ABC_LIMIT;
          this.cwnd += Math.min(ackedBytes, limit * this.maxPayloadSize);
          if (this.cwnd > this.ssthresh!) this.slowStartAfterTimeout = false;
        } else {
          this.partialBytesAcked += ackedBytes;
          if (this.partialBytesAcked >= this.cwnd) {
            this.partialBytesAcked -= this.cwnd;
            this.cwnd += this.maxPayloadSize;
          }
        }
      }
      if (lossAt !== undefined) {
        this.halveThreshold();
        this.cwnd = this.ssthresh!;
        this.partialBytesAcked = 0;
        this.slowStartAfterTimeout = false;
        this.fastRecoveryExit = lossAt;
        // The one-chunk cwnd allowance is for the Fast Retransmit (the oldest
        // chunk waiting for retransmission, RFC 9260 §7.2.4). With no chunk
        // waiting (e.g. every struck chunk was abandoned) it is not set, or it
        // would linger and let a later retransmission exceed cwnd.
        this.fastRecoveryTransmit = isRetransmitPending;
      }
    } else if (uint32Gte(cumulativeTsn, this.fastRecoveryExit)) {
      this.fastRecoveryExit = undefined;
    }
  }

  /** After a T3-rtx expiry (RFC 9260 §6.3.3 E1). */
  onTimeout() {
    this.fastRecoveryExit = undefined;
    this.partialBytesAcked = 0;
    this.halveThreshold();
    this.cwnd = this.maxPayloadSize;
    this.slowStartAfterTimeout = true;
  }

  private halveThreshold() {
    this.ssthresh = Math.max(
      Math.floor(this.cwnd / 2),
      4 * this.maxPayloadSize,
    );
  }
}
