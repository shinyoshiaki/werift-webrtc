[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Av1Packetizer

# Class: Av1Packetizer

Packetize one AV1 access unit (OBU sequence) into RTP packets.
Packs OBU elements (W=1..3) and fragments them across packets with Z/Y bits.

Without explicit options, N=1 is sent for a temporal unit that has both a
shown key frame and a Sequence Header OBU. A stream whose key frames are not
shown (e.g. libaom `enable-keyframe-filtering=2`) needs `frameType: "key"`.

## Extends

- [`PacketizerBase`](PacketizerBase.md)\<[`Av1PacketizeOptions`](../type-aliases/Av1PacketizeOptions.md), `Buffer`\>

## Constructors

### Constructor

> **new Av1Packetizer**(`options?`): `Av1Packetizer`

#### Parameters

##### options?

[`Av1PacketizerOptions`](../type-aliases/Av1PacketizerOptions.md) = `{}`

#### Returns

`Av1Packetizer`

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

> **packetize**(`data`, `rtpTimestamp`, `options?`): [`RtpPacket`](RtpPacket.md)[]

#### Parameters

##### data

`Buffer`

##### rtpTimestamp

`number`

##### options?

[`Av1PacketizeOptions`](../type-aliases/Av1PacketizeOptions.md) = `{}`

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
