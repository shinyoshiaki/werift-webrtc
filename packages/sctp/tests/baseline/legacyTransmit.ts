import { SctpSendResult } from "../../src";
import type { SCTP } from "./sctp";

// # oracle of the chunk-per-packet transmit (before bundling)

const legacyLog = (..._args: unknown[]) => {};

/**
 * `SCTP.transmitOnce` as it was before bundling (each chunk its own packet,
 * sent and awaited one by one; FORWARD-TSN in a packet of its own first),
 * copied verbatim apart from `this` and the logger. The oracle the bundling
 * comparison runs against: `installLegacyTransmit` puts it on an instance.
 */
async function legacyTransmitOnce(this: any): Promise<void> {
  if (this.isStopped) return;
  // """
  // Transmit outbound data.
  // """

  // # send FORWARD TSN
  // Never to a peer without PR-SCTP (RFC 3758 §3.3), e.g. one that stopped
  // announcing it on a restart after this FORWARD-TSN was built.
  if (
    this.forwardTsnChunk &&
    this.forwardTsnPending &&
    this.remotePartialReliability
  ) {
    this.forwardTsnPending = false;
    await this.sendChunk(this.forwardTsnChunk).catch((err: Error) => {
      legacyLog("send forwardTsn failed", err.message);
    });

    if (!this.timer3Handle) {
      this.timer3Start();
    }
  }

  const burstSize =
    this.fastRecoveryExit != undefined
      ? 2 * this.maxPayloadSize
      : 4 * this.maxPayloadSize;
  const cwnd = Math.min(this.flightSize + burstSize, this.cwnd);

  // Set when expired data is abandoned here, so the FORWARD-TSN goes out.
  let abandoned = false;
  let retransmitEarliest = true;
  if (this.retransmitCount > 0) {
    for (const dataChunk of this.sentQueue) {
      if (dataChunk.retransmit && (dataChunk.acked || dataChunk.abandoned)) {
        // Acked or abandoned after being marked; nothing to resend.
        this.setRetransmitPending(dataChunk, false);
      }
      if (dataChunk.retransmit) {
        // The lifetime may have run out while the chunk waited for cwnd.
        if (this.isExpired(dataChunk) && this.maybeAbandon(dataChunk)) {
          abandoned = true;
          continue;
        }
        if (this.fastRecoveryTransmit) {
          this.fastRecoveryTransmit = false;
        } else if (this.flightSize >= cwnd) {
          break;
        }
        this.flightSizeIncrease(dataChunk);

        dataChunk.misses = 0;
        this.setRetransmitPending(dataChunk, false);
        dataChunk.reneged = false;
        dataChunk.sentCount++;
        await this.sendChunk(dataChunk).catch((err: Error) => {
          legacyLog("send data failed", err.message);
        });

        if (retransmitEarliest) {
          this.timer3Restart();
        }
      }
      retransmitEarliest = false;
    }
  }
  // Nothing is left to resend (for example it expired while waiting for
  // cwnd), so the Fast Retransmit allowance must not outlive it.
  if (this.retransmitCount === 0) this.fastRecoveryTransmit = false;

  // Drain queued outbound DATA; retransmission pacing is controlled by RTO/T3.
  while (this.outboundQueue.length > 0) {
    const chunk = this.outboundQueue.peek()!;
    // A message that expired while waiting for cwnd/rwnd is never sent; its
    // TSNs are already assigned, so it is abandoned and skipped by FORWARD-TSN.
    // A message the expiry timer already abandoned in place goes the same way.
    if (chunk.abandoned || this.isExpired(chunk)) {
      this.outboundQueue.shift();
      this.sentQueue.push(chunk);
      this.resolveSendWaiters(chunk, SctpSendResult.abandoned);
      this.abandonMessage(this.sentQueue.length - 1);
      abandoned = true;
      continue;
    }
    if (this.flightSize >= cwnd || this.peerRwnd <= 0) {
      break;
    }
    if (chunk.bookSize > this.peerRwnd && this.flightSize > 0) {
      break;
    }
    this.outboundQueue.shift();

    this.sentQueue.push(chunk);
    this.resolveSendWaiters(chunk, SctpSendResult.sent);
    this.flightSizeIncrease(chunk);

    // # update counters
    chunk.sentCount++;
    chunk.sentTime = Date.now() / 1000;

    await this.sendChunk(chunk).catch((err: Error) => {
      legacyLog("send data outboundQueue failed", err.message);
    });
    if (!this.timer3Handle) {
      this.timer3Start();
    }
  }
  if (abandoned) {
    this.updateAdvancedPeerAckPoint();
    // Send the FORWARD-TSN in the next round of transmit().
    if (this.forwardTsnPending) this.transmitRequested = true;
  }
  if (this.outboundQueue.length === 0) this.outboundExpiryCancel();
  this.flush.execute();
}

/** Arrange: makes `sctp` transmit as before bundling (`legacyTransmitOnce`). */
export const installLegacyTransmit = (sctp: SCTP) => {
  (sctp as any).transmitOnce = legacyTransmitOnce;
};
