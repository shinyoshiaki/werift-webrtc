[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / dePacketizeRtpPackets

# Function: dePacketizeRtpPackets()

> **dePacketizeRtpPackets**(`codec`, `packets`, `frameFragmentBuffer?`, `log?`): `object`

## Parameters

### codec

[`DepacketizerCodec`](../type-aliases/DepacketizerCodec.md)

### packets

[`RtpPacket`](../classes/RtpPacket.md)[]

### frameFragmentBuffer?

`Buffer`\<`ArrayBufferLike`\>

### log?

`Log`

## Returns

`object`

### data

> **data**: `Buffer`

### frameFragmentBuffer?

> `optional` **frameFragmentBuffer?**: `Buffer`\<`ArrayBufferLike`\>

### isKeyframe

> **isKeyframe**: `boolean`

### sequence

> **sequence**: `number`

### timestamp

> **timestamp**: `number`
