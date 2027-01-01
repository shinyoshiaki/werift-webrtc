[**werift**](../README.md)

***

[werift](../globals.md) / SendQueueStats

# Type Alias: SendQueueStats

> **SendQueueStats** = `object`

Werift extension: state and counters of the paced (GCC) send queue.

## Properties

### bytes

> **bytes**: `number`

***

### drainMs

> **drainMs**: `number`

Time (ms) to send them at the pacing rate; 0 when nothing is paced.

***

### oldestWaitMs

> **oldestWaitMs**: `number`

How long the oldest of them has waited (ms).

***

### overflowBytes

> **overflowBytes**: `number`

***

### overflowPackets

> **overflowPackets**: `number`

Media and retransmissions dropped because the queue hit its memory guard.

***

### packets

> **packets**: `number`

Media packets and retransmissions waiting now.
