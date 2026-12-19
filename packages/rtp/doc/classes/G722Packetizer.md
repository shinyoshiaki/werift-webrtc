[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / G722Packetizer

# Class: G722Packetizer

Shared RTP packet construction for package-local packetizers.
Sequence number increments by 1 (uint16 wrap) per packet.
Marker semantics are left to each codec (typically last packet of a frame;
telephone-event is the RFC 4733 exception: marker on the first event packet).

## Extends

- [`PacketizerBase`](PacketizerBase.md)\<`unknown`, `Buffer`\>

## Constructors

### Constructor

> **new G722Packetizer**(`options?`): `G722Packetizer`

#### Parameters

##### options?

[`G722PacketizerOptions`](../type-aliases/G722PacketizerOptions.md) = `{}`

#### Returns

`G722Packetizer`

#### Overrides

[`PacketizerBase`](PacketizerBase.md).[`constructor`](PacketizerBase.md#constructor)

## Properties

### maxPayloadSize

> `protected` `readonly` **maxPayloadSize**: `number`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`maxPayloadSize`](PacketizerBase.md#maxpayloadsize)

***

### payloadType

> `protected` `readonly` **payloadType**: `number`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`payloadType`](PacketizerBase.md#payloadtype)

***

### sequenceNumber

> `protected` **sequenceNumber**: `number`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`sequenceNumber`](PacketizerBase.md#sequencenumber)

***

### ssrc

> `protected` `readonly` **ssrc**: `number`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`ssrc`](PacketizerBase.md#ssrc)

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

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`buildPacket`](PacketizerBase.md#buildpacket)

***

### packetize()

> **packetize**(`data`, `rtpTimestamp`, `_options?`): [`RtpPacket`](RtpPacket.md)[]

#### Parameters

##### data

`Buffer`

##### rtpTimestamp

`number`

##### \_options?

`unknown`

#### Returns

[`RtpPacket`](RtpPacket.md)[]

#### Overrides

[`PacketizerBase`](PacketizerBase.md).[`packetize`](PacketizerBase.md#packetize)

***

### startTalkspurt()

> **startTalkspurt**(): `void`

Mark the next audio packet as the first of a talkspurt (e.g. after
silence suppression). The first packet of a new packetizer is also one.

#### Returns

`void`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`startTalkspurt`](PacketizerBase.md#starttalkspurt)

***

### takeTalkspurtMarker()

> `protected` **takeTalkspurtMarker**(): `boolean`

Marker for audio packets: true once per talkspurt, false otherwise.

#### Returns

`boolean`

#### Inherited from

[`PacketizerBase`](PacketizerBase.md).[`takeTalkspurtMarker`](PacketizerBase.md#taketalkspurtmarker)
