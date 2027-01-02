[**werift**](../README.md)

***

[werift](../globals.md) / RTCTransportStats

# Interface: RTCTransportStats

## Extends

- [`RTCStats`](RTCStats.md)

## Properties

### bytesReceived?

> `optional` **bytesReceived?**: `number`

***

### bytesSent?

> `optional` **bytesSent?**: `number`

***

### dtlsCipher?

> `optional` **dtlsCipher?**: `string`

***

### dtlsRole?

> `optional` **dtlsRole?**: [`RTCDtlsRole`](../type-aliases/RTCDtlsRole.md)

***

### dtlsState

> **dtlsState**: [`RTCDtlsTransportState`](../type-aliases/RTCDtlsTransportState.md)

***

### iceGeneration?

> `optional` **iceGeneration?**: `number`

***

### iceLocalUsernameFragment?

> `optional` **iceLocalUsernameFragment?**: `string`

***

### iceRestarts?

> `optional` **iceRestarts?**: `number`

***

### iceRole?

> `optional` **iceRole?**: [`RTCIceRole`](../type-aliases/RTCIceRole.md)

***

### iceState?

> `optional` **iceState?**: [`RTCIceTransportState`](../type-aliases/RTCIceTransportState.md)

***

### id

> **id**: `string`

#### Inherited from

[`RTCStats`](RTCStats.md).[`id`](RTCStats.md#id)

***

### localCertificateId?

> `optional` **localCertificateId?**: `string`

***

### packetsReceived?

> `optional` **packetsReceived?**: `number`

***

### packetsSent?

> `optional` **packetsSent?**: `number`

***

### remoteCertificateId?

> `optional` **remoteCertificateId?**: `string`

***

### rtcpTransportStatsId?

> `optional` **rtcpTransportStatsId?**: `string`

***

### selectedCandidatePairChanges?

> `optional` **selectedCandidatePairChanges?**: `number`

***

### selectedCandidatePairId?

> `optional` **selectedCandidatePairId?**: `string`

***

### srtpCipher?

> `optional` **srtpCipher?**: `string`

***

### timestamp

> **timestamp**: `number`

#### Inherited from

[`RTCStats`](RTCStats.md).[`timestamp`](RTCStats.md#timestamp)

***

### tlsVersion?

> `optional` **tlsVersion?**: `string`

***

### type

> **type**: `"transport"`

#### Overrides

[`RTCStats`](RTCStats.md).[`type`](RTCStats.md#type)

***

### warpCarrier?

> `optional` **warpCarrier?**: `"direct"` \| `"sped"`

***

### warpDtlsRetransmissions?

> `optional` **warpDtlsRetransmissions?**: `number`

***

### warpEarlyBufferedBytes?

> `optional` **warpEarlyBufferedBytes?**: `number`

***

### warpEarlyBufferedPackets?

> `optional` **warpEarlyBufferedPackets?**: `number`

***

### warpEarlyDroppedBytes?

> `optional` **warpEarlyDroppedBytes?**: `number`

***

### warpEarlyDroppedPackets?

> `optional` **warpEarlyDroppedPackets?**: `number`

***

### warpEarlyServerSendUsed?

> `optional` **warpEarlyServerSendUsed?**: `boolean`

WARP / SPED: the DTLS server sent data or media before the peer was authenticated. Never set by SDP HPKE.

***

### warpHandshakeRttMs?

> `optional` **warpHandshakeRttMs?**: `number`

***

### warpPeerAuthentication?

> `optional` **warpPeerAuthentication?**: `string`

**`Experimental`**

werift-specific, experimental: how the DTLS 1.3 peer was authenticated:
the signature scheme of its CertificateVerify (`"ecdsa_secp256r1_sha256"`,
`"rsa_pss_rsae_sha256"`, `"mldsa44"`), or `"psk"` with SDP HPKE.
Undefined on DTLS 1.2 and before authentication.

#### See

tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts "a pair connects with the expected authentication, or not at all"

***

### warpPreNominationSendUsed?

> `optional` **warpPreNominationSendUsed?**: `boolean`

WARP `sendBeforeNomination`: data or media left on a valid pair before ICE nomination.

***

### warpSpedRetransmissions?

> `optional` **warpSpedRetransmissions?**: `number`

***

### warpSpedState?

> `optional` **warpSpedState?**: `"disabled"` \| `"probing"` \| `"active"` \| `"fallback"`

***

### warpTlsGroup?

> `optional` **warpTlsGroup?**: `string`

werift-specific (webrtc-stats defines no key exchange group member):
the IANA TLS Supported Groups name of the negotiated DTLS key exchange
group, e.g. `"X25519MLKEM768"` (hybrid post-quantum, DTLS 1.3 with
`PeerConfig.dtls.keyExchange`), `"x25519"` or `"secp256r1"` (DTLS 1.3
key_share or DTLS 1.2 ECDHE curve). Undefined until the group is fixed.

#### See

 - tests/integrate/dtlsHybridKeyExchange.test.ts "hybrid-preferred peers negotiate X25519MLKEM768 and carry DataChannel and SRTP media"
 - tests/integrate/dtlsHybridKeyExchange.test.ts "a default DTLS 1.2 connection reports its ECDHE curve in warpTlsGroup"
