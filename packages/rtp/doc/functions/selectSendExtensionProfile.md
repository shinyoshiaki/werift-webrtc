[**werift-rtp**](../README.md)

***

[werift-rtp](../globals.md) / selectSendExtensionProfile

# Function: selectSendExtensionProfile()

> **selectSendExtensionProfile**(`current`, `extensions`, `streamUsesTwoByte`): [`ExtensionProfile`](../type-aliases/ExtensionProfile.md)

The header extension profile of an outgoing packet (RFC 8285 §4.1.2):
two-byte when the stream uses that form (see
[sendStreamNeedsTwoByteForm](sendStreamNeedsTwoByteForm.md)) or an element of this packet does not
fit the one-byte form (ID above 14, or 0 / more than 16 octets, as a
forwarded packet's extension may), else one-byte, which every receiver
supports. The second case mixes the forms in a one-byte stream: one-byte
cannot carry such an element at all, and RFC 8285 §6 allows the mix only
when the peer offered `a=extmap-allow-mixed`. A profile that is neither
form (RFC 3550 generic extension of a forwarded packet) is kept. A
two-byte profile's appbits (0x1001-0x100F) are kept: an input in that form
stays two-byte with the same profile, also when every element fits the
one-byte form.

## Parameters

### current

`number`

### extensions

[`Extension`](../type-aliases/Extension.md)[]

### streamUsesTwoByte

`boolean`

## Returns

[`ExtensionProfile`](../type-aliases/ExtensionProfile.md)

## See

tests/rtp/sendPath.test.ts "selectSendExtensionProfile: ID 15 以上か 16 octet を超える SDES を交渉したストリームは全パケットを two-byte にし、それ以外は one-byte のまま"
