[**werift**](../README.md)

***

[werift](../globals.md) / NegotiatedCodecs

# Type Alias: NegotiatedCodecs

> **NegotiatedCodecs** = `object`

The codecs one m-line of a description negotiates, split by use.
- `send`: what the sender may send with, in the remote description's
  order (the first non-RTX codec is the send codec).
- `receive`: what the receiver, the router and the depacketizer accept.

Both are the remote description's codec objects (its payload types, fmtp
and rtcp-fb). Outside a remote answer / pranswer they are the same array.

## Properties

### receive

> **receive**: [`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)[]

***

### send

> **send**: [`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)[]
