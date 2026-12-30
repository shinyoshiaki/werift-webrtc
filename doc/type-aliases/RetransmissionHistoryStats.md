[**werift**](../README.md)

***

[werift](../globals.md) / RetransmissionHistoryStats

# Type Alias: RetransmissionHistoryStats

> **RetransmissionHistoryStats** = `object`

Werift extension: counters of the sender's NACK retransmission history.

## Properties

### bytes

> **bytes**: `number`

Logical bytes currently kept.

***

### evictedByAge

> **evictedByAge**: `number`

***

### evictedByBytes

> **evictedByBytes**: `number`

***

### evictedByCount

> **evictedByCount**: `number`

***

### hits

> **hits**: `number`

NACKed sequence numbers found in the history.

***

### misses

> **misses**: `number`

NACKed sequence numbers not found (never sent, evicted, expired, cleared).

***

### packets

> **packets**: `number`

Packets currently kept.

***

### suppressed

> **suppressed**: `number`

NACKed sequence numbers found but skipped by `minRetransmitIntervalMs` / `minRetransmitIntervalRtt`, or because a retransmission still waited in the paced (GCC) send queue.
