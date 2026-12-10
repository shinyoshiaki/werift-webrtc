[**werift**](../README.md)

***

[werift](../globals.md) / DtlsHybridKeyShares

# Type Alias: DtlsHybridKeyShares

> **DtlsHybridKeyShares** = `"auto"` \| `"hybrid-and-x25519"`

The first-ClientHello key shares of `"hybrid-preferred"` as DTLS client
(`PeerConfig.dtls.hybridKeyShares`).
- `"auto"` (default): X25519 only (a server that prefers the hybrid group
  asks for it with a HelloRetryRequest), or X25519MLKEM768 + X25519 over
  SPED with a peer that advertises SPED.
- `"hybrid-and-x25519"`: always X25519MLKEM768 + X25519 (no HelloRetryRequest
  with a hybrid-preferring server; the ClientHello is fragmented).
