[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / Packetizer

# Interface: Packetizer\<O, D\>

Codec-agnostic packetizer contract. Extra args live on concrete types.

## Type Parameters

### O

`O` = `undefined`

### D

`D` = `Buffer`

## Methods

### packetize()

> **packetize**(`data`, `rtpTimestamp`, `options?`): [`RtpPacket`](../classes/RtpPacket.md)[]

#### Parameters

##### data

`D`

##### rtpTimestamp

`number`

##### options?

`O`

#### Returns

[`RtpPacket`](../classes/RtpPacket.md)[]
