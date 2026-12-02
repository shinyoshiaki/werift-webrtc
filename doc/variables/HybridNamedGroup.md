[**werift**](../README.md)

***

[werift](../globals.md) / HybridNamedGroup

# Variable: HybridNamedGroup

> `const` **HybridNamedGroup**: `object`

DTLS 1.3-only hybrid post-quantum key exchange groups (TLS NamedGroup
codepoints). Kept out of [NamedCurveAlgorithm](NamedCurveAlgorithm.md) so the DTLS 1.2
`supported_elliptic_curves` list and curve selection never see them.

- `X25519MLKEM768` (0x11EC): ML-KEM-768 ‖ X25519 hybrid
  (draft-ietf-tls-ecdhe-mlkem; IANA TLS Supported Groups registry, value 4588).
  Needs ML-KEM-768 in `node:crypto` (Node.js 24.7+ with OpenSSL 3.5+); see
  `isX25519MLKEM768Supported()`.

Only the key exchange is post-quantum: certificates, CertificateVerify and
the SDP fingerprint stay RSA / ECDSA.

## Type Declaration

### X25519MLKEM768

> `readonly` **X25519MLKEM768**: `4588` = `0x11ec`
