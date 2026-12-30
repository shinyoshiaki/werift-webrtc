[**werift**](../README.md)

***

[werift](../globals.md) / RetransmissionHistoryOptions

# Type Alias: RetransmissionHistoryOptions

> **RetransmissionHistoryOptions** = `object`

Bounds of the sender's NACK retransmission history (werift extension).
Every bound is always enforced; omitted values take the defaults below.

## See

tests/pbt/retransmissionHistory/retransmissionHistoryProperty.test.ts

## Properties

### durationMs?

> `optional` **durationMs?**: `number`

A packet sent longer ago than this (ms) is not retransmitted.
Default: no age limit (only the packet / byte caps apply).

***

### maxBytes?

> `optional` **maxBytes?**: `number`

Max logical bytes kept: RTP header + every payload buffer an entry
holds (with RED, the RED payload and the payload before RED encoding).
A payload shared with other senders is counted by every sender. Default
unlimited, or 8 MiB when `durationMs` is set.

***

### maxPackets?

> `optional` **maxPackets?**: `number`

Max packets kept. Default 128, or 4096 when `durationMs` is set.
Clamped to 1..32768 (half the 16-bit sequence space).

***

### minRetransmitIntervalMs?

> `optional` **minRetransmitIntervalMs?**: `number`

A packet whose last retransmission was written less than this many ms
ago, or whose retransmission is still waiting to be written, is not
retransmitted again for a repeated NACK. Default 0 (always retransmit,
except while one waits in the paced send queue of GCC).

***

### minRetransmitIntervalRtt?

> `optional` **minRetransmitIntervalRtt?**: `number`

The same interval as a multiple of the round-trip time, e.g. 1. With a
measured RTT the longer of the two intervals applies; until the RTT is
measured (and after a transport change, until it is measured again) only
`minRetransmitIntervalMs` does. Default 0 (off).
