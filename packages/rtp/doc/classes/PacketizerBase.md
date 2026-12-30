[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / PacketizerBase

# Abstract Class: PacketizerBase\<O, D\>

Shared RTP packet construction for package-local packetizers.
Sequence number increments by 1 (uint16 wrap) per packet.
Marker semantics are left to each codec (typically last packet of a frame;
telephone-event is the RFC 4733 exception: marker on the first event packet).

## Extended by

- [`Av1Packetizer`](Av1Packetizer.md)
- [`G722Packetizer`](G722Packetizer.md)
- [`H264Packetizer`](H264Packetizer.md)
- [`H265Packetizer`](H265Packetizer.md)
- [`AacHbrPacketizer`](AacHbrPacketizer.md)
- [`OpusPacketizer`](OpusPacketizer.md)
- [`TelephoneEventPacketizer`](TelephoneEventPacketizer.md)
- [`Vp8Packetizer`](Vp8Packetizer.md)
- [`Vp9Packetizer`](Vp9Packetizer.md)

## Type Parameters

### O

`O` = `undefined`

### D

`D` = `Buffer`

## Implements

- [`Packetizer`](../interfaces/Packetizer.md)\<`O`, `D`\>

## Constructors

### Constructor

> **new PacketizerBase**\<`O`, `D`\>(`options?`): `PacketizerBase`\<`O`, `D`\>

#### Parameters

##### options?

[`PacketizerBaseOptions`](../type-aliases/PacketizerBaseOptions.md) = `{}`

#### Returns

`PacketizerBase`\<`O`, `D`\>

## Properties

### maxPayloadSize

> `protected` `readonly` **maxPayloadSize**: `number`

***

### payloadType

> `protected` `readonly` **payloadType**: `number`

***

### sequenceNumber

> `protected` **sequenceNumber**: `number`

***

### ssrc

> `protected` `readonly` **ssrc**: `number`

## Methods

### buildPacket()

> `protected` **buildPacket**(`payload`, `timestamp`, `marker`): [`RtpPacket`](RtpPacket.md)

#### Parameters

##### payload

`Buffer`

##### timestamp

`number`

##### marker

`boolean`

#### Returns

[`RtpPacket`](RtpPacket.md)

***

### packetize()

> `abstract` **packetize**(`data`, `rtpTimestamp`, `options?`): [`RtpPacket`](RtpPacket.md)[]

#### Parameters

##### data

`D`

##### rtpTimestamp

`number`

##### options?

`O`

#### Returns

[`RtpPacket`](RtpPacket.md)[]

#### Implementation of

[`Packetizer`](../interfaces/Packetizer.md).[`packetize`](../interfaces/Packetizer.md#packetize)

***

### startTalkspurt()

> **startTalkspurt**(): `void`

Mark the next audio packet as the first of a talkspurt (e.g. after
silence suppression). The first packet of a new packetizer is also one.

#### Returns

`void`

***

### takeTalkspurtMarker()

> `protected` **takeTalkspurtMarker**(): `boolean`

Marker for audio packets: true once per talkspurt, false otherwise.

#### Returns

`boolean`
