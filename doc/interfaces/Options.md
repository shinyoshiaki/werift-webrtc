[**werift**](../README.md)

***

[werift](../globals.md) / Options

# Interface: Options

## Properties

### acceptPeerRestart?

> `optional` **acceptPeerRestart?**: `boolean`

DTLS 1.2 server only: accept a connected peer that starts a new
association on the same transport with an epoch-0 ClientHello (a peer
restart, RFC 6347 §4.2.8). Default `true`.

The ClientHello is answered with a stateless HelloVerifyRequest; only a
ClientHello with a valid cookie starts a successor handshake, kept apart
from the connected association, which goes on sending and receiving
until the successor completed with every check of a first handshake
(Finished, CertificateVerify, [verifyRemoteCertificate](#verifyremotecertificate)). Then the
association switches to the new keys and [DtlsSocket.onPeerRestart](../classes/DtlsSocket.md#onpeerrestart)
fires. A successor that fails or times out
([peerRestartTimeoutMs](#peerrestarttimeoutms)) is dropped without touching the connected
association (no onError / onClose). `false` ignores such a ClientHello
(the behavior of v0.28.0 – v0.29.4). DTLS 1.3 and the client role never
accept a peer restart.

#### See

tests/e2e/self12_post_hs_epoch0_handshake.test.ts "acceptPeerRestart: false ignores a peer restart"

***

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

### cipherSuites?

> `optional` **cipherSuites?**: readonly [`CipherSuites`](../type-aliases/CipherSuites.md)[]

DTLS 1.2 cipher suites in preference order. Default `CipherSuiteList`:
AES-128-GCM, then ChaCha20-Poly1305
(`0xC02B`, `0xC02F`, `0xCCA9`, `0xCCA8`). Entries must be distinct
suites of that list, otherwise the constructor throws.

- Client: the ClientHello offers these suites in this order (after
  `TLS_AES_128_GCM_SHA256` in a dual-version ClientHello), and a
  ServerHello selecting another suite fails with illegal_parameter.
- Server: picks the first of these that authenticates with its
  certificate's key type and that the client offers; the client's order
  is not consulted. No match fails the handshake.

DTLS 1.3 ignores it (its only suite is `TLS_AES_128_GCM_SHA256`).

#### See

 - tests/e2e/self12_cipher_suites.test.ts "cipherSuites %s × %s negotiates %s"
 - tests/handshake/server_cipher_suite.test.ts "cipherSuites %j is rejected in the constructor"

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

### keyShareGroups?

> `optional` **keyShareGroups?**: readonly [`Dtls13NamedGroups`](../type-aliases/Dtls13NamedGroups.md)[]

DTLS 1.3 client: the groups whose key shares the first ClientHello
carries, a subsequence of `namedGroups` in its order (RFC 8446 §4.2.8);
otherwise the constructor throws. Default: see `namedGroups`. A
`DtlsServer` only validates it.

#### See

 - tests/e2e/self13_hybrid.test.ts "keyShareGroups [X25519MLKEM768, X25519] sends both shares and needs no HelloRetryRequest"
 - tests/pbt/keyShareGroups/keyShareGroupsProperty.test.ts
 - tests/e2e/self13_hybrid.test.ts "keyShareGroups without DTLS 1.3 in protocolVersions throws in the constructor"

***

### maxEarlyAppDataBytes?

> `optional` **maxEarlyAppDataBytes?**: `number`

Max bytes of epoch-3 application data buffered before `onConnect`.
Default 256 KiB. Raise together with `maxEarlyAppDataRecords`, or pass
`EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
byte cap (the 2 s retention still applies). Also caps the DTLS 1.2 hold.

***

### maxEarlyAppDataRecords?

> `optional` **maxEarlyAppDataRecords?**: `number`

Max epoch-3 application-data records buffered before `onConnect`
(UDP reorder / 0.5-RTT early server data).
Default 256 — sized for WebRTC DataChannel (64 KiB `maxMessageSize`
plus SCTP control and reorder burst).
Pass `EARLY_APP_DATA_UNLIMITED` (`Infinity`) for trusted P2P with no record /
byte cap (the 2 s retention still applies). Also caps DTLS 1.2 data held
until the peer's Finished verified.

#### See

tests/e2e/self12_peer_auth_finished.test.ts "the hold before the server Finished is bounded by maxEarlyAppDataRecords / maxEarlyAppDataBytes"

***

### mtu?

> `optional` **mtu?**: `number`

Max UDP payload (bytes) of a handshake datagram (default 1200, capped to
65507). DTLS 1.2: an integer of at least 60, else the constructor throws;
the ClientHello / HelloVerifyRequest are never fragmented, and only
handshake flights follow it (application data and alerts are one record
each).

#### See

 - tests/e2e/self12_peer_auth_boundaries.test.ts "mtu below the unfragmented HelloVerifyRequest (59) is rejected before sending"
 - tests/e2e/self12_peer_auth_matrix.test.ts "mtu=70000 is capped to the UDP maximum payload (65507) with a certificate over 16 KiB"
 - tests/pbt/recordPacking/recordPackingProperty.test.ts "DTLS 1.2 flight records packed into datagrams (property)"

***

### namedGroups?

> `optional` **namedGroups?**: readonly [`Dtls13NamedGroups`](../type-aliases/Dtls13NamedGroups.md)[]

DTLS 1.3 named groups preference order (key_share). DTLS 1.2 ignores it.
Default: X25519 then P-256 (`[NamedCurveAlgorithm.x25519_29,
NamedCurveAlgorithm.secp256r1_23]`). Use `[NamedCurveAlgorithm.secp256r1_23]`
for P-256 only.

Hybrid post-quantum key exchange (opt-in, DTLS 1.3 only):
- preferred: `[HybridNamedGroup.X25519MLKEM768, NamedCurveAlgorithm.x25519_29,
  NamedCurveAlgorithm.secp256r1_23]` — the client sends only an X25519
  share; a server that prefers the hybrid group asks for it with a
  HelloRetryRequest. `keyShareGroups` changes the shares sent.
- required: `[HybridNamedGroup.X25519MLKEM768]` — a peer without hybrid
  support fails with handshake_failure (never a silent ECDHE fallback).

Only the key exchange is post-quantum; certificates, CertificateVerify and
fingerprints stay RSA / ECDSA. A ClientHello with the hybrid share
(~1.5 KB) and the hybrid ServerHello (~1.2 KB) span several datagrams.
X25519MLKEM768 needs ML-KEM-768 in `node:crypto` (Node.js 24.7+ with
OpenSSL 3.5+); on other runtimes, and without DTLS 1.3 in
`protocolVersions` (or with a hybrid-only list next to DTLS 1.2), the constructor throws. Check
`isX25519MLKEM768Supported()` to build the list. `negotiatedGroup` reports
the group in use.

#### See

 - tests/e2e/self13_hybrid.test.ts "client hybrid required × classic server fails with handshake_failure"
 - tests/e2e/self13_hybrid.test.ts "both hybrid preferred: X25519MLKEM768 is negotiated and application data round-trips"
 - tests/e2e/self13_hybrid.test.ts "client hybrid preferred × classic server: X25519 share from the first ClientHello, no HRR"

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

### peerRestartTimeoutMs?

> `optional` **peerRestartTimeoutMs?**: `number`

DTLS 1.2 server only: how long (ms) a peer-restart successor handshake may
take before it is dropped (default 30000). See [acceptPeerRestart](#acceptpeerrestart).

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

Key type of [cert](#cert) / [key](#key): `{ hash: HashAlgorithm.sha256_4,
signature: SignatureAlgorithm.rsa_1 }` or `ecdsa_3`. The certificate is
loaded only when all three are set.

***

### srtpProfiles?

> `optional` **srtpProfiles?**: (`1` \| `7`)[]

***

### transport

> **transport**: [`Transport`](Transport.md)

***

### verifyHelloVerifyCookie?

> `optional` **verifyHelloVerifyCookie?**: (`cookie`, `context`) => `boolean`

DTLS 1.2 server only (a `DtlsClient` only validates it): an external
listener answers ClientHellos with its own HelloVerifyRequest (RFC 6347
§4.2.1) and hands only the cookie-bearing ClientHello to this server,
which asks this function whether to accept the cookie. Setting it selects
that mode: the server never sends a HelloVerifyRequest and neither mints
nor verifies a cookie of its own. It is address validation only;
certificates and fingerprints are verified as without it.

- Called synchronously for every ClientHello with a non-empty cookie,
  until one it accepted is committed. Only `true` accepts; `false`, a
  throw, a Promise (an `async` function; its rejection is caught) or
  another truthy value rejects. `cookie` and `context.clientHello` are
  copies. A ClientHello handed to this server from inside the function is
  dropped.
- `true` alone does not commit: an accepted ClientHello that shares no
  cipher suite, curve, signature algorithm or SRTP profile with this
  server (or a server without a loaded certificate, see
  [signatureHash](#signaturehash)) fails the negotiation. With the
  `"datagram-address"` [peerIdentityMode](#peeridentitymode) the server then sends
  nothing, reports no error and keeps waiting, so a retransmission of
  that ClientHello calls this function again (relevant for one that
  counts or consumes cookies). With `"unpinned"` and
  `"authenticated-single-peer"` the server ends with a
  `handshake_failure` alert and `onError`.
- Bind the cookie to `context.peerKey` (or `context.remoteAddress`): reject
  a cookie the listener issued to another source.
- Bind it to the ClientHello parameters: the cookie-bearing ClientHello
  repeats the first one except the cookie and possibly `random`, so mint
  and verify over the same normalization, e.g.
  `normalizeDtls12ClientHelloForCookie`.
- Expiry and key rotation are the verifier's: check an issue time it put
  in the cookie (allowing for the delay until the listener hands the
  ClientHello over), and accept the previous key for a while after a
  rotation.
- A retransmission of the committed ClientHello (same `peerKey`, cookie and
  bytes) is answered with the cached server flight without calling it
  again, so a single-use or short-lived cookie does not stop it. Any other
  ClientHello after that is dropped without calling it or answering it,
  whatever version it offers and also when it does not parse, and one that
  differs only in the cookie: the handshake hash covers the cookie, so
  the committed handshake fails with a client that moved on to another
  one. Answer a repeated first ClientHello with the same cookie where
  possible (e.g. a coarse issue time).
- Until one is committed, a ClientHello without a cookie, with a rejected
  cookie, without a common protocol version or that does not parse is
  dropped in every [peerIdentityMode](#peeridentitymode), and so is a plaintext alert:
  no HelloVerifyRequest, no alert, no association state, no address pin,
  no server flight, and the server is not closed (a forged ClientHello
  cannot end the association waiting for the genuine one). Dropping a
  server that never connects (a timeout) is up to the application.
- Hand the cookie-bearing ClientHello datagram to the server's transport
  as `transport.onData(data, [address, port])`. Its record number is
  kept: the server's epoch-0 records continue after it.
- A peer restart ([acceptPeerRestart](#acceptpeerrestart)) is handled the same way: a
  ClientHello without a cookie after connect is dropped (the listener
  answers it), one with a cookie is passed to this function. Copies of
  an accepted one are not while its restart handshake is pending; after
  that handshake failed or timed out they are again.

With `protocolVersions: [V1_3]` the constructor throws. A dual-stack
server (`[V1_3, V1_2]`) applies it only to a ClientHello that selects
DTLS 1.2; one that selects DTLS 1.3 is validated by
[addressValidation](#addressvalidation). The listener must therefore answer only a
DTLS 1.2 ClientHello (no DTLS 1.3 in `supported_versions`) with a
HelloVerifyRequest, and pass a DTLS 1.3 one to the server as it is. Until
a ClientHello was committed, one that selects DTLS 1.3 moves the server to
DTLS 1.3 for good, so give it only datagrams of one source.

#### Parameters

##### cookie

`Buffer`

##### context

[`Dtls12HelloVerifyCookieContext`](Dtls12HelloVerifyCookieContext.md)

#### Returns

`boolean`

#### See

 - tests/e2e/self12_external_cookie_verifier.test.ts "a DtlsClient connects through an external HelloVerifyRequest listener and exchanges application data"
 - tests/e2e/self12_external_cookie_verifier.test.ts "a ClientHello the verifier does not accept with true changes nothing (%s)"
 - tests/e2e/self12_external_cookie_verifier.test.ts "a CH2 retransmission resends the cached Flight4 without calling a single-use verifier again"
 - tests/e2e/self12_external_cookie_verifier.test.ts "an accepted ClientHello whose negotiation fails is not committed ($mode)"
 - tests/e2e/readme_examples.test.ts "the external HelloVerifyRequest listener example of the README connects a DtlsClient"

***

### verifyRemoteCertificate?

> `optional` **verifyRemoteCertificate?**: (`certificate`) => `boolean`

Verify the peer certificate (DER) during the handshake. Returning false
or throwing aborts the handshake with a fatal bad_certificate alert, so
the peer learns the failure before it considers the connection
established: the client checks the server certificate before sending
flight 5, the server checks the client certificate before sending its
Finished. onError receives a [DtlsAlertError](../classes/DtlsAlertError.md) with
`source: "local"`. Called once per handshake; not called for an empty
DTLS 1.2 peer Certificate.

#### Parameters

##### certificate

`Buffer`

#### Returns

`boolean`

#### See

 - tests/e2e/self12_peer_auth_compat.test.ts "each role asks its verifier once although every flight arrives twice"
 - tests/e2e/self12_peer_auth_signature.test.ts "an empty server Certificate fails with handshake_failure, with and without a verifier (verifier: %s)"
