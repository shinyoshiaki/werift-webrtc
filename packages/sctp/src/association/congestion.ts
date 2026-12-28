// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import { uint32Gte } from "../imports/commonSansIo";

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
