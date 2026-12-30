[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / RedHandler

# Class: RedHandler

## Constructors

### Constructor

> **new RedHandler**(): `RedHandler`

#### Returns

`RedHandler`

## Methods

### push()

> **push**(`red`, `base`, `accepts?`): [`RtpPacket`](RtpPacket.md)[]

The blocks of `red` as RTP packets, without those already returned for
their sequence number. A block whose payload type `accepts` refuses is
skipped and does not use up its sequence number.

RED keeps no header fields of a redundant block but its payload type and
timestamp (RFC 2198 §3, §4), so the header extensions of `base` go to the
packet of the primary (last) block only.

#### Parameters

##### red

[`Red`](Red.md)

##### base

[`RtpPacket`](RtpPacket.md)

##### accepts?

(`payloadType`) => `boolean`

#### Returns

[`RtpPacket`](RtpPacket.md)[]

#### See

tests/rtp/red/handler.test.ts "主 block のパケットは RED パケットの extension profile と拡張を引き継ぎ、冗長 block には付かない"
