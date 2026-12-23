[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / selectSendExtensionProfile

# Function: selectSendExtensionProfile()

> **selectSendExtensionProfile**(`current`, `extensions`, `streamUsesTwoByte`): `number`

The header extension profile of an outgoing packet (RFC 8285 §4.1.2):
two-byte when the stream uses that form (see
[sendStreamNeedsTwoByteForm](sendStreamNeedsTwoByteForm.md)) or an element of this packet does not
fit the one-byte form (ID above 14, or 0 / more than 16 octets, as a
forwarded packet's extension may), else one-byte, which every receiver
supports. The second case mixes the forms in a one-byte stream: one-byte
cannot carry such an element at all, and RFC 8285 §6 allows the mix only
when the peer offered `a=extmap-allow-mixed`. In its default
`"standard"` header extension mode, `RTCRtpSender` calls this only with
elements that fit the stream's form when mixing was not negotiated (it
keeps one form for the whole stream in that case). A profile that is
neither form (RFC 3550 generic extension of a forwarded packet) is kept by
this function; `RTCRtpSender` converts such a packet to the stream's RFC
8285 form before calling it in `"standard"` mode and sends it unchanged in
`"passthrough"` mode. A two-byte profile's appbits
(0x1001-0x100F) are kept: an input in that form stays two-byte with the
same profile, also when every element fits the one-byte form. The result
is a `number`, not `ExtensionProfile`: it may be such an appbits or
generic profile.

## Parameters

### current

`number`

### extensions

[`Extension`](../type-aliases/Extension.md)[]

### streamUsesTwoByte

`boolean`

## Returns

`number`

## See

tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ストリームが two-byte なら全パケットを two-byte にし、one-byte に収まらない要素は two-byte を選べる (extmap-allow-mixed で混在可)"
