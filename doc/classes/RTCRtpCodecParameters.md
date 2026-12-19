[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpCodecParameters

# Class: RTCRtpCodecParameters

## Constructors

### Constructor

> **new RTCRtpCodecParameters**(`props`): `RTCRtpCodecParameters`

#### Parameters

##### props

`Pick`\<`RTCRtpCodecParameters`, `"clockRate"` \| `"mimeType"`\> & `Partial`\<`RTCRtpCodecParameters`\>

#### Returns

`RTCRtpCodecParameters`

## Properties

### channels?

> `optional` **channels?**: `number`

***

### clockRate

> **clockRate**: `number`

***

### direction

> **direction**: `"all"` \| `"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"` = `"all"`

Directions this codec may be used in when configured on a
`PeerConnection` (`PeerConfig.codecs`): `"all"` (default) for both
sending and receiving, `"sendrecv"` the same, `"sendonly"` only on a
transceiver that can send, `"recvonly"` only on a transceiver that can
receive, and `"inactive"` for neither. The transceiver's own direction
still applies.

***

### mimeType

> **mimeType**: `string`

***

### parameters?

> `optional` **parameters?**: `string`

***

### payloadType

> **payloadType**: `number`

When specifying a codec with a fixed payloadType such as PCMU,
it is necessary to set the correct PayloadType in RTCRtpCodecParameters in advance.

***

### rtcpFeedback

> **rtcpFeedback**: [`RTCPFB`](../type-aliases/RTCPFB.md)[] = `[]`

## Accessors

### contentType

#### Get Signature

> **get** **contentType**(): `string`

##### Returns

`string`

***

### name

#### Get Signature

> **get** **name**(): `string`

##### Returns

`string`

***

### str

#### Get Signature

> **get** **str**(): `string`

##### Returns

`string`
