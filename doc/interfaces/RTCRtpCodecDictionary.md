[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpCodecDictionary

# Interface: RTCRtpCodecDictionary

W3C webrtc-pc `RTCRtpCodecParameters` dictionary, an entry of
`RTCRtpSender.getParameters().codecs`. werift's
[RTCRtpCodecParameters](../classes/RTCRtpCodecParameters.md) class is its internal codec form; this is
the plain dictionary it returns to applications.

## Extends

- [`RTCRtpCodec`](RTCRtpCodec.md)

## Properties

### channels?

> `optional` **channels?**: `number`

Audio channels, when the codec has them.

#### Inherited from

[`RTCRtpCodec`](RTCRtpCodec.md).[`channels`](RTCRtpCodec.md#channels)

***

### clockRate

> **clockRate**: `number`

#### Inherited from

[`RTCRtpCodec`](RTCRtpCodec.md).[`clockRate`](RTCRtpCodec.md#clockrate)

***

### mimeType

> **mimeType**: `string`

`type/subtype`, for example `video/VP8`.

#### Inherited from

[`RTCRtpCodec`](RTCRtpCodec.md).[`mimeType`](RTCRtpCodec.md#mimetype)

***

### payloadType

> **payloadType**: `number`

***

### sdpFmtpLine?

> `optional` **sdpFmtpLine?**: `string`

The `a=fmtp` parameters, without `a=fmtp:<pt> `.

#### Inherited from

[`RTCRtpCodec`](RTCRtpCodec.md).[`sdpFmtpLine`](RTCRtpCodec.md#sdpfmtpline)
