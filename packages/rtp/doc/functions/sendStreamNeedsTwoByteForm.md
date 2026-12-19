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
depend on the peer's `a=extmap-allow-mixed` (RFC 8285 §4.1.2, §6). The
form is still chosen per packet: in a one-byte stream, a packet carrying a
forwarded element the one-byte form cannot hold is sent in the two-byte
form (see [selectSendExtensionProfile](selectSendExtensionProfile.md)), so a forwarding stream can
mix the forms even when the peer did not offer `a=extmap-allow-mixed`.

## Parameters

### negotiated

[`NegotiatedHeaderExtension`](../type-aliases/NegotiatedHeaderExtension.md)[]

### ids

[`SendStreamIds`](../type-aliases/SendStreamIds.md)

## Returns

`boolean`

## See

tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ID 15 以上か 16 octet を超える SDES を交渉したストリームは全パケットを two-byte にし、それ以外は one-byte のまま"
