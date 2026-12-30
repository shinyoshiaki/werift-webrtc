[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpSenderOptions

# Type Alias: RTCRtpSenderOptions

> **RTCRtpSenderOptions** = `object`

## Properties

### bandwidthEstimator?

> `optional` **bandwidthEstimator?**: [`BandwidthEstimator`](../interfaces/BandwidthEstimator.md)

Initial send-side bandwidth estimator. When omitted, the default is
[LightweightBandwidthEstimator](../classes/LightweightBandwidthEstimator.md). [RTCPeerConnection](../classes/RTCPeerConnection.md) passes the
instance created from [PeerConfig.bandwidthEstimator](../interfaces/PeerConfig.md#bandwidthestimator).

***

### pendingRtp?

> `optional` **pendingRtp?**: `boolean` \| [`PendingRtpOptions`](PendingRtpOptions.md)

Pending RTP cache. Disabled by default. Pass `true` or `{ maxLength }` to enable.

***

### retransmissionBudget?

> `optional` **retransmissionBudget?**: [`RetransmissionBudgetOptions`](RetransmissionBudgetOptions.md)

Bitrate and age limits of NACK retransmissions (werift extension).
Default: no limit, retransmissions and media are sent in order.

#### See

tests/media/retransmissionBudget.test.ts

***

### retransmissionHistory?

> `optional` **retransmissionHistory?**: [`RetransmissionHistoryOptions`](RetransmissionHistoryOptions.md)

Bounds of the NACK retransmission history (werift extension). Default:
the last 128 media packets, no age limit.

#### See

tests/media/retransmissionHistory.test.ts

***

### rtpHeaderExtensionMode?

> `optional` **rtpHeaderExtensionMode?**: [`RtpHeaderExtensionMode`](RtpHeaderExtensionMode.md)

How the header extensions of given packets are sent. Default
`"standard"`. See [RtpHeaderExtensionMode](RtpHeaderExtensionMode.md).

#### See

tests/media/rtpSender.test.ts "passthrough モードでは extmap-allow-mixed 未交渉でも one-byte に収まらない転送要素を残し、そのパケットだけ two-byte にする"

***

### sendQueue?

> `optional` **sendQueue?**: [`SendQueueOptions`](SendQueueOptions.md)

Limits of the paced (GCC) send queue (werift extension).

#### See

tests/media/sendQueue.test.ts
