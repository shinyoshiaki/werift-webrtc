[**werift**](../README.md)

***

[werift](../globals.md) / TwccPacketFeedback

# Interface: TwccPacketFeedback

One sent packet matched against a TWCC feedback.

## Properties

### correction

> **correction**: `boolean`

True when this entry repeats or corrects an earlier report of the packet:
it was reported as not received, or it is [late](#late) in a feedback that
was not itself reordered (then the earlier report did not arrive).

***

### extSeq

> **extSeq**: `number`

Extended (unwrapped) transport-wide sequence number.

***

### late

> **late**: `boolean`

True when an earlier feedback already reported up to or past this packet.

***

### received

> **received**: `boolean`

False when this feedback reports the packet as not received.

***

### recvMs?

> `optional` **recvMs?**: `number`

Receive time in ms on a continuous timeline (24-bit reference_time
unwrapped). `undefined` when lost or reported without a receive delta.

***

### sent

> **sent**: [`SentInfo`](SentInfo.md)

Observation recorded when the packet was sent.
