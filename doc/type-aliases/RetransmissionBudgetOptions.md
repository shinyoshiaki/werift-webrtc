[**werift**](../README.md)

***

[werift](../globals.md) / RetransmissionBudgetOptions

# Type Alias: RetransmissionBudgetOptions

> **RetransmissionBudgetOptions** = `object`

Send-side limits of NACK retransmissions (werift extension). Every value is
off by default, and an invalid one (NaN, ±Infinity, 0, negative, not a
number) counts as omitted.

With `bitrateRatio` or `maxBitrateBps` the retransmissions of one sender are
limited by a token bucket (burst: 500 ms of the limit, at least one packet;
a falling limit drops waiting retransmissions over the new burst), and
`priority` decides the order of the paced (GCC) send queue. The bytes counted
are the RTP header and payload of the retransmission, with the 2 bytes RTX
adds, without the SRTP tag and the lower layers' headers.

## See

tests/media/retransmissionBudget.test.ts

## Properties

### bitrateRatio?

> `optional` **bitrateRatio?**: `number`

Limit as a share of the estimator's `availableBitrate`, e.g. 0.2. While
there is no estimate (0) this value alone does not limit.

***

### maxBitrateBps?

> `optional` **maxBitrateBps?**: `number`

Absolute limit (bps), also in effect while there is no estimate. With
`bitrateRatio`, the smaller limit applies.

***

### maxPacketAgeMs?

> `optional` **maxPacketAgeMs?**: `number`

A retransmission is dropped once this many ms passed since its packet was
first sent, also while it waits in the send queue or for pacing. Alone it
does not change the send order.

***

### priority?

> `optional` **priority?**: `"media"` \| `"retransmission"`

What leaves the paced (GCC) send queue first when a bitrate limit is set;
without one the queue keeps the arrival order. Estimators without pacing
(lightweight, disabled) have no queue, so it has no effect there.
- `"retransmission"` (default): retransmissions, as libwebrtc does for
  video. Lost packets arrive sooner, so more frames can be decoded in time;
  new media waits for about the time the pacer needs for the burst of the
  limit (about 100 ms with `bitrateRatio: 0.2`). While the limit does not
  apply (`bitrateRatio` alone without an estimate) the queue keeps the
  arrival order.
- `"media"`: new media, for the lowest send delay. Retransmissions wait as
  long as media fills the pacer, and may expire there.

Another value counts as omitted.
