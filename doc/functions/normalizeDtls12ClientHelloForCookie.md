[**werift**](../README.md)

***

[werift](../globals.md) / normalizeDtls12ClientHelloForCookie

# Function: normalizeDtls12ClientHelloForCookie()

> **normalizeDtls12ClientHelloForCookie**(`clientHello`): `Buffer`

A DTLS 1.2 ClientHello body (handshake header excluded) with its cookie
emptied and its `random` zeroed: the bytes the first ClientHello and the
cookie-bearing one share (RFC 6347 §4.2.1; some clients send a new random
with the cookie). An external HelloVerifyRequest listener can bind its
cookie to them when it mints the cookie and compare them when
`Options.verifyHelloVerifyCookie` checks it. Every other byte is kept as
received, so ClientHellos that differ anywhere else stay different.
werift's own cookie leaves out the same two fields. Throws when
`clientHello` does not parse.

## Parameters

### clientHello

`Buffer`

## Returns

`Buffer`

## See

tests/e2e/self12_external_cookie_verifier.test.ts "normalizeDtls12ClientHelloForCookie maps the first and the cookie-bearing ClientHello to the same bytes"
