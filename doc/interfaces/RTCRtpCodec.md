[**werift**](../README.md)

***

[werift](../globals.md) / RTCRtpCodec

# Interface: RTCRtpCodec

W3C webrtc-pc `RTCRtpCodec` dictionary, the form a browser application
passes to `setCodecPreferences()` (for example an entry of
`RTCRtpSender.getCapabilities()` in a browser): no payload type and no
RTCP feedback.

## Extended by

- [`RTCRtpCodecDictionary`](RTCRtpCodecDictionary.md)

## Properties

### channels?

> `optional` **channels?**: `number`

Audio channels, when the codec has them.

***

### clockRate

> **clockRate**: `number`

***

### mimeType

> **mimeType**: `string`

`type/subtype`, for example `video/VP8`.

***

### sdpFmtpLine?

> `optional` **sdpFmtpLine?**: `string`

The `a=fmtp` parameters, without `a=fmtp:<pt> `.
