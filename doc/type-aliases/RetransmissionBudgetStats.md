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
`maxBitrateBps`). One dropped or failed afterwards stays counted here,
though its bytes return to the budget.

***

### droppedBytes

> **droppedBytes**: `number`

***

### droppedPackets

> **droppedPackets**: `number`

Retransmissions dropped because they exceeded the budget.

***

### expiredPackets

> **expiredPackets**: `number`

Retransmissions dropped by `maxPacketAgeMs`.

***

### limitBps

> **limitBps**: `number` \| `undefined`

The limit in effect now (bps), or undefined when unlimited.
