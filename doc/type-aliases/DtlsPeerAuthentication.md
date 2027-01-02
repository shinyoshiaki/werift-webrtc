[**werift**](../README.md)

***

[werift](../globals.md) / DtlsPeerAuthentication

# Type Alias: DtlsPeerAuthentication

> **DtlsPeerAuthentication** = `"classic"` \| `"ml-dsa-44"` \| `"ml-dsa-44-unsigned"` \| `"sdp-hpke-preferred"` \| `"sdp-hpke-required"`

**`Experimental`**

Peer authentication of `PeerConfig.dtls.experimentalPeerAuthentication`.

- `"classic"` (default): ECDSA / RSA certificate matched against the SDP
  `a=fingerprint` (unchanged).
- `"ml-dsa-44"`: the same with a self-signed ML-DSA-44 certificate.
- `"ml-dsa-44-unsigned"`: ML-DSA-44 key in an RFC 9925 unsigned certificate.
- `"sdp-hpke-preferred"`: keys from a KEM exchange in the offer / answer
  (SRTP and a DTLS external PSK, no certificate); `"classic"` with a peer
  whose first answer or offer does not use it.
- `"sdp-hpke-required"`: the same, rejecting a peer that does not use it.
