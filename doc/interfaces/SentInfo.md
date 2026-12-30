[**werift**](../README.md)

***

[werift](../globals.md) / SentInfo

# Interface: SentInfo

Sent RTP packet observation used as input to send-side BWE algorithms.
Transport-wide sequence numbers come from the shared DTLS transport clock.

## Properties

### isProbation?

> `optional` **isProbation?**: `boolean`

Optional flag for probe / probation packets used by some estimators (e.g. GCC).

***

### isRetransmission?

> `optional` **isRetransmission?**: `boolean`

True when this packet is an RTX / retransmission.

***

### priorUnackedBytes?

> `optional` **priorUnackedBytes?**: `number`

pin `SentPacket.prior_unacked_data` — untracked bytes attributed to
the next TWCC-tracked packet (RobustThroughputEstimator).

***

### probeClusterId?

> `optional` **probeClusterId?**: `number`

pin `PacedPacketInfo.probe_cluster_id` reserved **before** send.
ProbeController must attribute this packet to this cluster, not
whatever is current when the async send completes.

***

### sendingAtMs

> **sendingAtMs**: `number`

Send time in epoch milliseconds of the monotonic clock (`milliTime()`).
It does not follow a system clock correction: compare it with
`milliTime()`, not `Date.now()`.

***

### sentAtMs

> **sentAtMs**: `number`

When the send completed, on the same clock as [sendingAtMs](#sendingatms).

***

### size

> **size**: `number`

Packet size in bytes (on-wire after SRTP when measured by the sender).

***

### wideSeq

> **wideSeq**: `number`

Transport-wide sequence: monotonic extended value from
[RTCDtlsTransport.transportSequenceNumberExtended](../classes/RTCDtlsTransport.md#transportsequencenumberextended) (wire is low 16 bits).
