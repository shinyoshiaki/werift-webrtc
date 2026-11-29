[**werift**](../README.md)

***

[werift](../globals.md) / RetransmissionHistoryOptions

# Type Alias: RetransmissionHistoryOptions

> **RetransmissionHistoryOptions** = `object`

Bounds of the sender's NACK retransmission history (werift extension).
Every bound is always enforced; omitted values take the defaults below.

## See

tests/media/retransmissionHistory.test.ts

## Properties

### durationMs?

> `optional` **durationMs?**: `number`

A packet sent longer ago than this (ms) is not retransmitted.
Default: no age limit (only the packet / byte caps apply).

***

### maxBytes?

> `optional` **maxBytes?**: `number`

Max logical bytes kept (RTP header + payload of each packet; payloads
shared with other senders are counted by every sender). Default
unlimited, or 8 MiB when `durationMs` is set.

***

### maxPackets?

> `optional` **maxPackets?**: `number`

Max packets kept. Default 128, or 4096 when `durationMs` is set.
Clamped to 1..MAX\_RETRANSMISSION\_HISTORY\_PACKETS.

***

### minRetransmitIntervalMs?

> `optional` **minRetransmitIntervalMs?**: `number`

A packet whose last retransmission was written less than this many ms
ago, or whose retransmission is still waiting to be written, is not
retransmitted again for a repeated NACK. Default 0 (always retransmit).
