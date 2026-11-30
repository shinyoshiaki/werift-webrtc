[**werift**](../README.md)

***

[werift](../globals.md) / Options

# Interface: Options

## Properties

### addressValidation?

> `optional` **addressValidation?**: `"dtls-cookie"` \| `"ice-authenticated"` \| `"none"`

Address validation policy for the server.
Default for generic DTLS: `"dtls-cookie"`.
WebRTC ICE-authenticated peers use `"ice-authenticated"` (Epic 2/3).

***

### cert?

> `optional` **cert?**: `string`

***

### certificateRequest?

> `optional` **certificateRequest?**: `boolean`

***

### extendedMasterSecret?

> `optional` **extendedMasterSecret?**: `boolean`

***

### handshakeValidation?

> `optional` **handshakeValidation?**: [`HandshakeValidation`](../enumerations/HandshakeValidation.md)

How strictly the DTLS 1.2 path validates handshake messages. Default
`"lenient"` (the behavior before the strict checks); `"standard"` is
RFC-strict. See [HandshakeValidation](../enumerations/HandshakeValidation.md). The DTLS 1.3 engine always
validates strictly.

***

### key?

> `optional` **key?**: `string`

***

### maxEarlyAppDataBytes?

> `optional` **maxEarlyAppDataBytes?**: `number`

Max bytes of epoch-3 application data buffered before `onConnect`.
Default 256 KiB. Raise together with `maxEarlyAppDataRecords`, or pass
`EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
byte cap (the 2 s retention still applies). Also caps the DTLS 1.2
pre-`onConnect` hold (see `maxEarlyAppDataRecords`).

***

### maxEarlyAppDataRecords?

> `optional` **maxEarlyAppDataRecords?**: `number`

Max epoch-3 application-data records buffered before `onConnect`
(UDP reorder / 0.5-RTT early server data).
Default 256 — sized for WebRTC DataChannel (64 KiB `maxMessageSize`
plus SCTP control and reorder burst).
Pass `EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
byte cap (the 2 s retention still applies).
DTLS 1.2 applies the same cap to epoch-1 application data that arrives
before the peer's Finished was verified: it is delivered right after
`onConnect`, or dropped when the handshake fails or after the same 2 s
retention.

***

### mtu?

> `optional` **mtu?**: `number`

Max UDP payload (bytes) of a handshake datagram. DTLS 1.3: carrier MTU
hint for handshake fragmentation. DTLS 1.2: handshake messages are
fragmented so each record fits (and no plaintext record exceeds 2^14
bytes), and the records of a whole flight are packed together into
datagrams of at most this size (the ChangeCipherSpec always travels with
the Finished when both fit).
Default 1200; a larger value than a UDP datagram carries (65507) is
capped to it. With DTLS 1.2 offered it must be an integer of at least 60
(the unfragmented HelloVerifyRequest); a smaller value throws from the
constructor. The cookie exchange (ClientHello, HelloVerifyRequest) is
never fragmented, so a stateless server such as OpenSSL's
`DTLSv1_listen()` gets the whole ClientHello: with an `mtu` below its
size, that datagram is larger than `mtu`. Only handshake flights follow it:
application data (`send()`) and alerts are one record each, sent as they
are, so the application keeps its own messages within the path MTU
(SCTP over DTLS does).

***

### namedGroups?

> `optional` **namedGroups?**: readonly [`NamedCurveAlgorithms`](../type-aliases/NamedCurveAlgorithms.md)[]

DTLS 1.3 named groups preference order (key_share).
Default: X25519 then P-256. Use `[NamedCurveAlgorithm.secp256r1_23]` for P-256 only.

***

### peerIdentityMode?

> `optional` **peerIdentityMode?**: [`PeerIdentityMode`](../type-aliases/PeerIdentityMode.md)

Peer-identity policy for association TX/RX lifecycle.
Default (when omitted): inferred as `"authenticated-single-peer"` when
`transport.peerAuthenticated` or `addressValidation: "ice-authenticated"`;
otherwise `"datagram-address"` when `protocolVersions` offers DTLS 1.3,
and `"unpinned"` (no address pin, the DTLS 1.2 behavior before it) for a
DTLS 1.2-only association. Set `"datagram-address"` to opt a DTLS 1.2
association into the address pin.

Prefer setting this explicitly for custom carriers / ICE so call sites do
not depend on inference.

***

### protocolVersions?

> `optional` **protocolVersions?**: readonly [`DtlsVersion`](../enumerations/DtlsVersion.md)[]

Protocol versions in **preference order** (first = highest priority).
Default: `[DtlsVersion.V1_2]` (backward compatible).
DTLS 1.3 requires explicit opt-in.

Supported configurations:
- `[V1_2]` — DTLS 1.2 only (default)
- `[V1_3]` — DTLS 1.3 only
- `[V1_3, V1_2]` — prefer DTLS 1.3; fall back to 1.2-only peers

`[V1_2, V1_3]` is normalized to `[V1_3, V1_2]`. A 1.2-first dual is not
viable under RFC 8446/9147 downgrade protection (DOWNGRD): dual×dual peers
cannot complete a deliberate 1.2 selection without aborting.

Both roles use the same association version-selection semantics:
first local preference that appears in the peer's supported set.
ClientHello `supported_versions` is advertised in this order.

***

### signatureHash?

> `optional` **signatureHash?**: [`SignatureHash`](../type-aliases/SignatureHash.md)

***

### srtpProfiles?

> `optional` **srtpProfiles?**: (`1` \| `7`)[]

***

### transport

> **transport**: [`Transport`](Transport.md)

***

### verifyRemoteCertificate?

> `optional` **verifyRemoteCertificate?**: (`certificate`) => `boolean`

Verify the peer certificate (DER) during the handshake. Returning false
or throwing aborts the handshake with a fatal bad_certificate alert, so
the peer learns the failure before it considers the connection
established: the client checks the server certificate before sending
flight 5, the server checks the client certificate before sending its
Finished. onError receives a [DtlsAlertError](../classes/DtlsAlertError.md) with
`source: "local"`. Called once per handshake for the adopted
certificate: a retransmitted Certificate does not call it again. An
empty DTLS 1.2 peer Certificate does not call it: it fails with
handshake_failure, as without a verifier.

#### Parameters

##### certificate

`Buffer`

#### Returns

`boolean`
