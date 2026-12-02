[**werift**](../README.md)

***

[werift](../globals.md) / DtlsKeyExchange

# Type Alias: DtlsKeyExchange

> **DtlsKeyExchange** = `"classic"` \| `"hybrid-preferred"` \| `"hybrid-required"`

DTLS 1.3 key exchange of `PeerConfig.dtls.keyExchange`.
- `"classic"` (default): X25519, then P-256 (ECDHE only, unchanged).
- `"hybrid-preferred"`: X25519MLKEM768 (post-quantum hybrid), falling back
  to X25519 / P-256 with a peer that does not support it.
- `"hybrid-required"`: X25519MLKEM768 only; a peer that does not support
  it fails the handshake (no silent fallback).
