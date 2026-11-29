[**werift**](../README.md)

***

[werift](../globals.md) / MAX\_PEER\_RSA\_KEY\_BITS

# Variable: MAX\_PEER\_RSA\_KEY\_BITS

> `const` **MAX\_PEER\_RSA\_KEY\_BITS**: `8192` = `8192`

Largest peer RSA modulus (bits) a DTLS signature (ServerKeyExchange,
CertificateVerify) is verified with, as Go's crypto/tls and pion/dtls
(GHSA-jp25-wc3w-p9xp): verifying with a larger key costs the CPU a peer
can make this side spend before any check fails.
