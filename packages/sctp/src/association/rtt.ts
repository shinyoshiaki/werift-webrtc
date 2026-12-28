// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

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
