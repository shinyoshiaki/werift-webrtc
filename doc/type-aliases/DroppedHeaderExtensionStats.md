[**werift**](../README.md)

***

[werift](../globals.md) / DroppedHeaderExtensionStats

# Type Alias: DroppedHeaderExtensionStats

> **DroppedHeaderExtensionStats** = `object`

Header extension data an [RTCRtpSender](../classes/RTCRtpSender.md) did not send, by reason
(`getDroppedHeaderExtensionStats()`). Elements are counted at the first
send of a packet, not again for a NACK retransmission. The MID / RID / TWCC /
abs-send-time of the source are replaced by the sender's own, not dropped.

## Properties

### genericProfile

> **genericProfile**: `number`

Generic RFC 3550 profile blocks (`"standard"`).

***

### idCollision

> **idCollision**: `number`

Unnegotiated elements whose ID this connection uses (`"passthrough"`).

***

### notNegotiated

> **notNegotiated**: `number`

Elements this connection did not negotiate (`"standard"`).

***

### unsupportedForm

> **unsupportedForm**: `number`

Elements whose ID or length the header form cannot carry: one-byte for a
one-byte stream without `a=extmap-allow-mixed` in `"standard"`, else
two-byte.
