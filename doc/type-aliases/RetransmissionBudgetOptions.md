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
a falling limit drops waiting retransmissions over the new burst) and new
media leaves the paced (GCC) send queue before them. The bytes
counted are the RTP header and payload of the retransmission, with the 2
bytes RTX adds, without the SRTP tag and the lower layers' headers.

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
