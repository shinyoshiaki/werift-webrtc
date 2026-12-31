[**werift**](../README.md)

***

[werift](../globals.md) / Dtls12HelloVerifyCookieContext

# Interface: Dtls12HelloVerifyCookieContext

What [Options.verifyHelloVerifyCookie](Options.md#verifyhelloverifycookie) gets with a cookie.

## Properties

### clientHello

> **clientHello**: `Buffer`

The ClientHello body as received (handshake header excluded, reassembled
when fragmented), a copy.

***

### peerKey

> **peerKey**: `string`

Peer the cookie must be bound to: `"ip:port"` of the ClientHello source,
or `"authenticated-single-peer"` with that
[Options.peerIdentityMode](Options.md#peeridentitymode) (WebRTC over ICE, where the address
may change between the two ClientHellos).

***

### remoteAddress?

> `optional` **remoteAddress?**: readonly \[`string`, `number`\]

Source of the ClientHello, when the transport reported one.
