[**werift**](../README.md)

***

[werift](../globals.md) / MAX\_PEER\_RSA\_KEY\_BITS

# Variable: MAX\_PEER\_RSA\_KEY\_BITS

> `const` **MAX\_PEER\_RSA\_KEY\_BITS**: `8192` = `8192`

Largest peer RSA modulus (bits) a DTLS signature is verified with (as Go's
crypto/tls and pion/dtls): a larger key would let a peer make this side
spend CPU before any check fails.

## See

tests/e2e/self12_peer_auth_signature.test.ts "a peer RSA key over 8192 bits is refused before its signature is verified"
