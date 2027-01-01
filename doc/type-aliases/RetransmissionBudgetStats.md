[**werift**](../README.md)

***

[werift](../globals.md) / RetransmissionBudgetStats

# Type Alias: RetransmissionBudgetStats

> **RetransmissionBudgetStats** = `object`

Werift extension: counters of the sender's retransmission budget.

## Properties

### allowedBytes

> **allowedBytes**: `number`

***

### allowedPackets

> **allowedPackets**: `number`

Retransmissions the budget let through (0 without `bitrateRatio` /
`maxBitrateBps`). One that is not written after all stays counted here
and is also counted by its reason below; its bytes return to the budget.

***

### discardedPackets

> **discardedPackets**: `number`

Retransmissions not written for another reason: an overflow of the send
queue, a failed write, a source switch, a renegotiation, an estimator or transport
swap, or stop. Counted without any limit too.

***

### droppedBytes

> **droppedBytes**: `number`

***

### droppedPackets

> **droppedPackets**: `number`

Retransmissions dropped because they exceeded the budget: when the NACK
arrived, or while they waited because the limit fell.

***

### expiredPackets

> **expiredPackets**: `number`

Retransmissions dropped by `maxPacketAgeMs`.

***

### limitBps

> **limitBps**: `number` \| `undefined`

The limit in effect now (bps), or undefined when unlimited.
