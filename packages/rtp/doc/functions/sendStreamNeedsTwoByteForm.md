[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / sendStreamNeedsTwoByteForm

# Function: sendStreamNeedsTwoByteForm()

> **sendStreamNeedsTwoByteForm**(`negotiated`, `ids`): `boolean`

Whether a sender's RTP stream uses the two-byte header extension form
(RFC 8285 §4.3) for every packet: a negotiated ID is above 14, or the
MID / RID / repaired RID it writes is longer than the 16 octets one-byte
elements carry. The elements werift writes itself then never need a
different form, so a stream of such a sender, or of a sender whose
negotiated elements all fit the one-byte form, keeps one form and does not
depend on the peer's `a=extmap-allow-mixed` (RFC 8285 §4.1.2, §6).
`RTCRtpSender` (in its default `"standard"` header extension mode) also
tracks the negotiated `a=extmap-allow-mixed`: with it,
a forwarded packet whose element does not fit one-byte may alone use the
two-byte form (see [selectSendExtensionProfile](selectSendExtensionProfile.md)); without it the
stream keeps one form, and forwarded elements outside that form are
omitted instead of mixing the forms. Its `"passthrough"` mode keeps such
elements by sending their packet in the two-byte form regardless.

## Parameters

### negotiated

[`NegotiatedHeaderExtension`](../type-aliases/NegotiatedHeaderExtension.md)[]

### ids

[`SendStreamIds`](../type-aliases/SendStreamIds.md)

## Returns

`boolean`

## See

tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)"
