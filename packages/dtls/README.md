DTLS 1.2 / 1.3 server/client implementation for TypeScript (Node.js).

**Default protocol is DTLS 1.2** for backward compatibility. DTLS 1.3 is an explicit opt-in via `protocolVersions`.

# Example (DTLS 1.2 default)

```typescript
import { createSocket, type Socket } from "node:dgram";
import {
  CipherContext,
  DtlsClient,
  DtlsServer,
  type DtlsSocketOptions,
  HashAlgorithm,
  SignatureAlgorithm,
} from "werift-dtls";

type Transport = DtlsSocketOptions["transport"];

// DTLS over a dgram socket: to `peer`, or (server) to the last sender.
const udpTransport = (socket: Socket, peer?: [string, number]): Transport => {
  let lastSender: [string, number] | undefined;
  const transport: Transport = {
    type: "udp",
    get address() {
      return socket.address();
    },
    closed: false,
    onData: () => {}, // set by DtlsServer / DtlsClient
    send: (data, address) =>
      new Promise((resolve, reject) => {
        const [host, port] = address ?? peer ?? lastSender!;
        socket.send(data, port, host, (error) => (error ? reject(error) : resolve()));
      }),
    close: async () => {
      if (transport.closed) return;
      transport.closed = true;
      socket.close();
    },
  };
  socket.on("message", (data, { address, port }) => {
    lastSender = [address, port];
    transport.onData(data, lastSender);
  });
  return transport;
};

const port = 55557;

const socket = createSocket("udp4");
socket.bind(port);

// `cert` / `key` (PEM) are used only together with `signatureHash`, which names the key type.
const { certPem, keyPem, signatureHash } = await CipherContext.createSelfSignedCertificateWithKey({
  hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.ecdsa_3, // or rsa_1
});

const server = new DtlsServer({
  cert: certPem,
  key: keyPem,
  signatureHash,
  transport: udpTransport(socket),
});

const client = new DtlsClient({
  transport: udpTransport(createSocket("udp4"), ["127.0.0.1", port]),
});

server.onData.subscribe((data) => {
  console.log(data.toString());
});

client.onConnect.subscribe(() => {
  client.send(Buffer.from("ping"));
});
client.onData.subscribe((data) => {
  console.log(data.toString());
});

client.connect();
```

For a certificate of your own, pass its PEM files as `cert` / `key` and `signatureHash: { hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.rsa_1 }` for an RSA key or `SignatureAlgorithm.ecdsa_3` for an ECDSA one. Without `signatureHash` the certificate is not loaded and a DTLS 1.2 server fails every handshake: with a `handshake_failure` alert, or without an answer with `peerIdentityMode: "datagram-address"`.

# DTLS 1.3 (opt-in)

```typescript
import { DtlsClient, DtlsServer, DtlsVersion } from "werift-dtls";

// Certificate and transports as in the DTLS 1.2 example
const common = {
  cert: certPem,
  key: keyPem,
  signatureHash,
  // Preference order. Default when omitted: [DtlsVersion.V1_2]
  protocolVersions: [DtlsVersion.V1_3],
  // Optional: [DtlsVersion.V1_3, DtlsVersion.V1_2] for fallback
};

const server = new DtlsServer({ transport: serverTransport, ...common });
const client = new DtlsClient({ transport: clientTransport, ...common });

client.onConnect.subscribe(() => client.send(Buffer.from("hello-1.3")));
await client.connect();
```

| `protocolVersions` | Behavior                                               |
| ------------------ | ------------------------------------------------------ |
| omitted / `[V1_2]` | DTLS 1.2 only (default, WebRTC-safe)                   |
| `[V1_3]`           | DTLS 1.3 only (`TLS_AES_128_GCM_SHA256`, X25519/P-256) |
| `[V1_3, V1_2]`     | Prefer 1.3; fall back to 1.2 if peer is 1.2-only       |

| `addressValidation`              | Behavior (DTLS 1.3 server)                                              |
| -------------------------------- | ----------------------------------------------------------------------- |
| `"dtls-cookie"` (default)        | HRR + TLS cookie before amplifying server flight; 3× anti-amplification |
| `"ice-authenticated"` / `"none"` | Skip cookie (path already trusted / tests)                              |

Mismatch **1.3-only × 1.2-only** fails with `ProtocolVersionError` / `protocol_version` alert (not a silent timeout).

`certificateRequest: true` enables TLS 1.3 mutual authentication (CertificateRequest + client Certificate / CertificateVerify).

`namedGroups` selects DTLS 1.3 key_share preference (e.g. `[NamedCurveAlgorithm.secp256r1_23]` for P-256 only; default `[x25519_29, secp256r1_23]`). `mtu` controls handshake fragmentation.

## Hybrid post-quantum key exchange (X25519MLKEM768, opt-in)

DTLS 1.3 can establish its keys with the hybrid group **X25519MLKEM768** (NamedGroup `0x11EC`, RFC 10024; IANA TLS Supported Groups value 4588, DTLS-OK). The key schedule input is the ML-KEM-768 shared secret followed by the X25519 shared secret (64 bytes), so traffic stays confidential as long as either of them holds. This protects recorded traffic against later decryption by a quantum computer ("harvest now, decrypt later").

```typescript
import {
  DtlsClient,
  DtlsVersion,
  HybridNamedGroup,
  NamedCurveAlgorithm,
  isX25519MLKEM768Supported,
} from "werift-dtls";

const client = new DtlsClient({
  transport,
  protocolVersions: [DtlsVersion.V1_3],
  // Preferred: hybrid first, X25519 / P-256 as fallback for classic peers
  namedGroups: isX25519MLKEM768Supported()
    ? [
        HybridNamedGroup.X25519MLKEM768,
        NamedCurveAlgorithm.x25519_29,
        NamedCurveAlgorithm.secp256r1_23,
      ]
    : [NamedCurveAlgorithm.x25519_29, NamedCurveAlgorithm.secp256r1_23],
});
await client.connect();
client.negotiatedGroup; // 0x11ec (X25519MLKEM768), or 29 (X25519) with a classic peer
```

| `namedGroups`                               | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| omitted / `[x25519_29, secp256r1_23]`       | Classic ECDHE only (default, unchanged)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `[X25519MLKEM768, x25519_29, secp256r1_23]` | **Preferred**: the client lists X25519MLKEM768 first but sends only an X25519 key_share, so its first ClientHello is one datagram (~250 bytes). A server that prefers the hybrid group asks for it with a HelloRetryRequest (one more round trip); a server without hybrid support picks X25519 without one. `keyShareGroups: [X25519MLKEM768, x25519_29]` sends both shares instead (no HelloRetryRequest, ~1.5 KB first ClientHello)                                              |
| `[X25519MLKEM768]`                          | **Required**: a peer without hybrid support fails with `handshake_failure`; never a silent fallback to ECDHE. `protocolVersions` must not contain `DtlsVersion.V1_2` (the constructor throws), because a DTLS 1.2 peer would otherwise connect with ECDHE depending on the DTLS role. Its first ClientHello carries the ~1.5 KB hybrid share and is fragmented at the default `mtu`, so a server that refuses a fragmented first ClientHello (wolfSSL by default) cannot be reached |
- **Server selection** follows the server's `namedGroups` order among the groups the client sent a share for. When the server ranks X25519MLKEM768 above the share it got and the client lists it in `supported_groups` without a share (e.g. Firefox's default, see `tests/e2e/boringssl/README.md`), the server asks for it with a HelloRetryRequest instead of settling for ECDHE. Between classic groups the server's order decides too (a client that sends both an X25519 and a P-256 share gets the group the server ranks first); a client that sends a single share gets that group, as before.
- **Validation**: a key_share whose length does not match the direction (client 1216 bytes = ML-KEM-768 encapsulation key 1184 ‖ X25519 32, server 1120 bytes = ciphertext 1088 ‖ X25519 32), an encapsulation key that fails the FIPS 203 modulus check, or an all-zero / low-order X25519 half is rejected with `illegal_parameter`. A tampered ciphertext of the right length makes ML-KEM's implicit rejection yield a different secret, so the handshake fails at Finished. Each ClientHello gets a fresh ML-KEM key pair (also after a HelloRetryRequest); key pairs are dropped once the handshake secret is derived. With `addressValidation: "dtls-cookie"`, the server encapsulates only for the ClientHello that carries a valid cookie.
- **Observing the result**: `negotiatedGroup` on `DtlsClient` / `DtlsServer` (`DtlsSocket`) returns the group of the key exchange (`0x11ec`, `29`, `23`; for DTLS 1.2 the ECDHE curve), and is kept after close.
- **Only the key exchange is post-quantum.** Certificates, CertificateVerify signatures and the SDP / fingerprint authentication stay RSA / ECDSA, so an active attacker with a quantum computer at connection time is not stopped; this is not "quantum-safe DTLS".
- **Runtime**: ML-KEM-768 comes from `node:crypto` only (no extra dependency): Node.js 24.7+ built with OpenSSL 3.5+ (the CI runs Node.js 24 / 26). On Node.js 22, or on a Node.js linked to an older OpenSSL, `isX25519MLKEM768Supported()` returns `false`, and passing X25519MLKEM768 in `namedGroups` makes the `DtlsClient` / `DtlsServer` constructor throw instead of dropping the group silently. It also throws when `protocolVersions` has no DTLS 1.3, or when a hybrid-only list (required) is combined with DTLS 1.2: a DTLS 1.2-only ClientHello never advertises the hybrid group (its `supported_elliptic_curves` stay X25519 / P-256), and a DTLS 1.2 handshake never uses it.
- **Size**: a ClientHello with the hybrid share is about 1.5 KB (the required mode's first ClientHello, the preferred mode's ClientHello after a HelloRetryRequest, or two shares with `keyShareGroups`) and the hybrid ServerHello about 1.2 KB, so at the default `mtu` (1200) they span two datagrams, and at a smaller `mtu` they are fragmented further (reassembly, partial ACK and retransmission work as for any fragmented flight). The preferred mode's first ClientHello (X25519 share only) is one datagram, also for servers that refuse a fragmented first ClientHello (wolfSSL without `WOLFSSL_DTLS_CH_FRAG`). The ClientHello after a HelloRetryRequest places the cookie right after `supported_versions` and before `key_share`, so at the default `mtu` both are in its first fragment: a stateless cookie server that verifies the cookie from the first fragment of a fragmented ClientHello (wolfSSL with `WOLFSSL_DTLS_CH_FRAG`, wolfSSL issue #11697) can accept the hybrid ClientHello after its own HelloRetryRequest (modelled in `tests/e2e/self13_hybrid.test.ts` "a stateless cookie server that verifies the cookie from the first ClientHello fragment"; not run against a real wolfSSL). Whether wolfSSL without `WOLFSSL_DTLS_CH_FRAG` accepts that fragmented second ClientHello is unverified. A dual-stack client (`[V1_3, V1_2]`) sends the same ClientHello (X25519MLKEM768 first in `supported_groups`), which a DTLS 1.2-only server ignores and answers with X25519 / P-256; DTLS 1.2 never selects the hybrid group. When a `werift` handshake actually runs over SPED (DTLS-in-STUN), SPED carries the HelloRetryRequest and the fragmented ClientHello / ServerHello under its 1200-byte limit; after a fallback to direct DTLS or on a relay / TURN pair they are ordinary datagrams. `werift` with `sped: true` sets `keyShareGroups` to both shares when the remote description advertises SPED, to save the HelloRetryRequest round trip, so on a relay pair that two-share first ClientHello goes through TURN fragmented (each datagram at most 1200 bytes).
- **Dual-stack and HelloVerifyRequest**: when a dual-stack client (`[V1_3, V1_2]`) is answered by a DTLS 1.2 server with a HelloVerifyRequest, the ClientHello it resends with the cookie follows the DTLS 1.2 rule (a ClientHello is not fragmented). With the preferred mode's X25519 share it is one datagram of about 0.2 KB (185 bytes measured), which fits the default `mtu` (1200); with a smaller `mtu` it is still sent as that one datagram, above `mtu`, because a DTLS 1.2 ClientHello is never fragmented. With `keyShareGroups` that includes the hybrid group it is one datagram of about 1.4 KB, above the default `mtu`, and is IP-fragmented on a smaller path (e.g. 1280-byte tunnels) (`tests/e2e/self13_hybrid.test.ts` "dual-stack hybrid-preferred client × DTLS 1.2 cookie server: the cookie ClientHello is one unfragmented datagram of about 0.2 KB at %s").
- **Dual-stack cookie ClientHello `message_seq`**: the ClientHello a dual-stack client (`[V1_3, V1_2]`) resends with a DTLS 1.2 HelloVerifyRequest cookie has `message_seq` 1 (RFC 6347 §4.2.2) on every path, as strict DTLS 1.2 servers require: pion/dtls (v2 / v3) ignores a cookie ClientHello with `message_seq` 0, and OpenSSL's `DTLSv1_listen()` continues every handshake at `message_seq` 1 (`tests/e2e/self12_dual_cookie_message_seq.test.ts`, `tests/e2e/self12_openssl_record_recovery.test.ts`, `tests/e2e/pion/`, `npm run test:pion:docker`). **Security risk on raw UDP** (`peerIdentityMode: "datagram-address"`, the default): the HelloVerifyRequest is unauthenticated. An attacker that can send the client UDP datagrams with the server's address as source (on-path, or off-path on a network that does not filter spoofed source addresses) and gets a forged HelloVerifyRequest to the client before a DTLS 1.3 server's ServerHello makes the client send that server a `message_seq` 1 cookie ClientHello after its ServerHello. A BoringSSL-like DTLS 1.3 server then aborts the handshake (`EXCESS_HANDSHAKE_DATA`, `tests/e2e/boringssl/interop.test.ts`); werift's own DTLS 1.3 server drops that ClientHello and completes. v0.29.4 kept `message_seq` 0 on raw UDP to avoid this, but then pion/dtls and `DTLSv1_listen()` never completed the handshake; werift now favors interoperability and documents the risk. Over ICE (`"authenticated-single-peer"`) a forged HelloVerifyRequest does not reach the client, and a DTLS 1.2-only client (`[V1_2]`) has no DTLS 1.3 handshake to lose.
- **Interop**: BoringSSL in both directions; Chromium 159 and Chrome 158 negotiate it with werift as DTLS client and server, Firefox 159 with werift as DTLS server. With Firefox as DTLS server (werift as client), `"hybrid-preferred"` ends with X25519: NSS uses a group the client sent a share for, and Firefox 158+ ranks X25519 first; use a hybrid-only `namedGroups` (`"hybrid-required"` in `werift`) when that direction must be post-quantum too (browser E2E in `e2e/tests/dtls/hybridKeyExchange.test.ts` and `e2e/tests/datachannel/hybridKeyExchange.test.ts`); details and browser defaults: `tests/e2e/boringssl/README.md`.

Peer authentication stays ECDSA / RSA. ML-DSA-44 certificates and external PSKs (without a certificate) exist only as internal, experimental options for `werift`'s `dtls.experimentalPeerAuthentication`; `DtlsClient` / `DtlsServer` do not offer them, and the default `signature_algorithms` do not contain ML-DSA. `isMlDsa44Supported()` tells whether the runtime has ML-DSA. See `docs/security/post-quantum-peer-authentication.md`.

`maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` bound epoch-3 application data buffered before `onConnect` (UDP reorder and 0.5-RTT). Defaults are 256 records / 256 KiB — sized for WebRTC DataChannel (`maxMessageSize` 64 KiB plus SCTP control). Raise both for larger messages, or set `EARLY_APP_DATA_UNLIMITED` (`Infinity`) on trusted P2P paths (no hidden ceiling).

## Association lifecycle (1.2 / 1.3 / dual)

Encrypted TLS renegotiation is not supported. A DTLS 1.2 server does accept a **peer restart** (RFC 6347 §4.2.8): the connected peer starting a new association on the same transport with an epoch-0 ClientHello (e.g. a browser or device that lost its DTLS state; `acceptPeerRestart`, default `true`):

- A ClientHello without a valid cookie is answered with a stateless HelloVerifyRequest (epoch 0, echoing the ClientHello's record number) and changes nothing of the connected association. A ClientHello from another source than the association's peer is ignored (a pinned address drops it before parsing).
- A ClientHello the peer fragments (RFC 6347 §4.2.3) is reassembled first, within bounds: one message at a time, at most 8,192 bytes, dropped 10 s after its first fragment; reordered and duplicate fragments are tolerated, and only the association's peer can occupy the buffer; a whole ClientHello of another `message_seq` (e.g. a retransmitted first one) leaves it in place. Cookie handling then applies to the whole ClientHello.
- A ClientHello with a valid cookie starts one successor handshake, run apart from the connected association; a new valid ClientHello replaces it, a copy of its ClientHello is a retransmission. A delayed copy of the ClientHello of the connected association, or of the last four associations a restart replaced, is ignored (no HelloVerifyRequest, no successor), even with a cookie that still verifies. Until it completes, the connected association keeps sending and receiving with its keys; the successor gets the epoch-0 records and the records that decrypt with its keys.
- The association switches only when the successor completed with every check of a first handshake (the client Finished, CertificateVerify with `certificateRequest`, `verifyRemoteCertificate`). Then the old keys are discarded, the keys, record numbers, `remoteCertificate`, `exportKeyingMaterial()` and SRTP profile are the new association's, `onPeerRestart` fires once (`onConnect` does not fire again), and application data the successor held until its peer was authenticated is delivered.
- A successor that fails (an alert, a bad Finished / CertificateVerify, a rejected certificate), stalls past `peerRestartTimeoutMs` (default 30 s), or whose ICE RX generation changed is dropped: the connected association has no `onError` / `onClose` and keeps working. Its alerts go to the peer's new handshake only.
- Not accepted: after the association ended, on DTLS 1.3 (also a dual-stack association that selected 1.3), on the client, a ClientHello that selects DTLS 1.3, and with `acceptPeerRestart: false` (the v0.28.0 – v0.29.4 behavior: ignored). Other post-handshake epoch-0 handshake records are dropped.

`werift`'s `RTCDtlsTransport` passes its `a=fingerprint` check as `verifyRemoteCertificate`, so a restart with a certificate that does not match the remote description is never switched to; after a switch it re-keys SRTP / SRTCP, and when the new association negotiated no SRTP profile while media keys were in use, the transport fails (`error` event, `dtls-failure`) instead of staying `connected` without media.

One `DtlsClient` / `DtlsServer` instance is a **single association**. After any terminal transition the socket is not reusable:

| Terminal cause                  | Events                        | `send`                            | exporter / `remoteCertificate` / `connect` |
| ------------------------------- | ----------------------------- | --------------------------------- | ------------------------------------------ |
| Local `close()`                 | `onClose` once                | Dropped (resolves, sends nothing) | Rejected (`DTLS association is closed`)    |
| Peer `close_notify`             | `onClose` once (no `onError`) | Dropped                           | Rejected                                   |
| Fatal alert / handshake failure | `onError` once (no `onClose`) | Dropped                           | Rejected                                   |

`onClose` reports a close (close_notify or a local `close()`) only; a fatal alert or another fatal error ends the association with `onError` alone, for DTLS 1.2, 1.3 and dual alike. After this side sent a fatal alert, the association ends at the next local `close()`: until then `remoteCertificate` and the exporter stay readable (for example in the `onError` listener; with DTLS 1.3 from the selected engine, which a dual-stack client keeps until `close()`), and that `close()` fires `onClose` once, for `DtlsClient` (also dual-stack) and `DtlsServer`, DTLS 1.2 and 1.3 alike.

Other warning alerts keep the association open. Create a **new** client/server for a new handshake.

`peerIdentityMode` selects how the association identifies its peer:

| `peerIdentityMode`            | Default when                                                                               | Behavior                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"unpinned"`                  | DTLS 1.2 only (`protocolVersions` without `"1.3"`)                                         | No address pin: datagrams from any source are processed and TX follows the transport's last remote address (`rinfo`), as before the association pin. DTLS 1.2 only; a DTLS 1.3 association always pins.                                                                                                                                                                                    |
| `"datagram-address"`          | `protocolVersions` offers `"1.3"`                                                          | Opt-in for DTLS 1.2. Outbound **and inbound** traffic use an **association-owned peer pin**, not the last UDP `rinfo` alone: after cookie verification (server) or `connect()` (client), non-pin peers are dropped on RX and cannot redirect TX. **Before the pin** the association ignores unauthenticated alerts and malformed handshake errors without teardown (per-source drop only). |
| `"authenticated-single-peer"` | `addressValidation: "ice-authenticated"` / `transport.peerAuthenticated` (WebRTC over ICE) | The transport path is the peer. Addressless or changed 5-tuples are not dropped, and neither the DTLS 1.2 HelloVerifyRequest cookie nor the DTLS 1.3 HelloRetryRequest cookie is bound to an address (the ICE nominated pair may move between the two ClientHellos).                                                                                                                                                                     |

The DTLS 1.2 HelloVerifyRequest cookie is an HMAC over the peer binding above and the ClientHello parameters except `random` and the cookie, valid for 60 s and at most 32 bytes (NSS / Firefox rejects a longer one with `decode_error`, keeping the RFC 4347 `cookie<0..32>` bound). Once this side advanced its write epoch, only AEAD-protected (epoch > 0) records are accepted, except a plaintext alert before the handshake completed (e.g. the server's `bad_certificate` answering the client's Flight5).

DTLS 1.3: pure/dual **server** association owns UDP and `carrier.inject` (same dispatcher), forwarding to the engine via `injectDatagram`. Epoch-0 alerts are processed only from an already-associated peer and only before protected keys; unassociated sources cannot fatal/close the listener. Post-handshake epoch-0 handshake/alert/ACK are dropped without state change. Local/peer close uses synchronous terminal (`onClosing` / `associationTornDown`) before async `close_notify`. `renegotiation()` is rejected after terminal close. A retransmitted DTLS 1.3 flight re-protects its pending handshake data under new record numbers (RFC 9147 §5.2), since the receiver drops a record number it already received (§4.5.1); an ACK of any number a record was sent under acknowledges it. Before the cookie exchange an address-identified server (`"datagram-address"`) reassembles each source's epoch-0 ClientHello on its own, so concurrent connection attempts do not merge or replace each other's fragments.

Generated Public API docs (`doc/classes/DtlsClient.md`, `DtlsServer.md`, `DtlsSocket.md`) are produced by root `npm run doc` and verified by `npm run doc:check` (part of `npm run ci`). After Public API or lifecycle changes, regenerate and commit `doc/` so the gate stays green (also part of root `npm run ci` / `doc:check`).

BoringSSL DTLS 1.3 interop (P0): see `tests/e2e/boringssl/README.md`. Canonical pin and C source live in `tools/boringssl-dtls13/`. CI job `dtls13-boringssl` runs `tests/e2e/boringssl/fetch-and-build-boringssl.sh` (wrapper) against that pin and fails on pin/harness mismatch (`WERIFT_REQUIRE_BORINGSSL=1`). When host git cannot clone BoringSSL, `npm run test:boringssl:docker` builds `werift-dtls-boringssl-e2e` and runs the same tests inside the image.

# Alerts

`DtlsSocket` (`DtlsClient` / `DtlsServer`) sends and receives DTLS 1.2 alerts (RFC 5246 §7.2).

```typescript
import { AlertDesc, AlertLevel, DtlsAlertError } from "werift-dtls";

// Close the connection: send close_notify, then close the transport once it
// has been sent (at most `timeoutMs`, default `DtlsSocket.AlertSendTimeoutMs` = 200 ms).
await client.close({ notify: true });

// `close()` without options sends no alert of its own and closes the transport
// right away; only an alert already being sent (sendAlert(), the close_notify
// answering the peer's) is let through first, so it is not dropped.
client.close();

// Send any alert. It is encrypted after ChangeCipherSpec (epoch > 0) and plaintext
// before it. It never rejects, and nothing is sent after close_notify / a fatal alert.
// A fatal alert also ends this side: onError fires with a local DtlsAlertError and the
// transport is closed once the alert has been sent (the promise resolves after that).
await server.sendAlert(AlertLevel.fatal, AlertDesc.InternalError);

server.onAlert.subscribe(({ level, description }) => {}); // every received alert
// the peer sent close_notify: it is answered with close_notify, and the transport is
// closed once the reply has been sent (or after the alert send timeout); no close() needed
server.onClose.subscribe(() => {});
server.onError.subscribe((error) => {
  if (error instanceof DtlsAlertError) {
    // fatal alert: error.source is "remote" (received) or "local" (sent by this side),
    // error.description / error.alertDescName tell which one. The transport is closed.
  }
});
```

- A received alert is decrypted according to its record epoch; a record that fails to decrypt is discarded.
- Once the handshake completed, a handshake record of an epoch older than the peer's authenticated one (e.g. a plaintext epoch-0 Certificate injected on the path) is discarded: it changes neither the peer certificate nor the session (no `renegotiation()`). An epoch-0 ClientHello on a DTLS 1.2 server is a peer restart (see "Association lifecycle"): it never resets the session either, and only a successor handshake that passed every check replaces it.
- Every alert in a received record is handled in order (a record may carry several); processing stops at the first close_notify or fatal alert, and the rest of the record and of the datagram is ignored.
- A truncated record at the end of a datagram is discarded; the records before it are still processed.
- Other warning alerts (`user_canceled`, `no_renegotiation`, ...) only fire `onAlert`. An alert whose level is neither warning nor fatal is malformed and handled like a fatal alert.
- The socket owns its transport and closes it when the connection ends: after a received close_notify (once the reply has been sent or timed out), after a fatal alert (sent or received, once a sent one went out), and on `close()`. The application does not need to call `close()` after `onClose` / `onError` (calling it is harmless). A transport shared with something else must make its `close()` release only the DTLS side (werift's WebRTC transport detaches DTLS from ICE; ICE stops with `RTCDtlsTransport.stop()`).
- The connection is ended (close_notify answered, transport closed) before the listeners run. An exception thrown by a listener (`onAlert`, `onClose`, `onError`, `onData`, `onConnect`) is logged and does not interrupt it.
- After close_notify or a fatal alert (sent or received) or `close()`, `send()` resolves without sending anything (it does not reject), no handshake record is sent (no retransmission, no flight resent because the peer repeated its own) and the handshake does not complete.
- After a received close_notify, a fatal alert (sent or received) or `close()`, received records are no longer processed. After this side sent close_notify with `sendAlert()` alone, records are still received, so the peer's close_notify reply fires `onClose`.

## External HelloVerifyRequest listener (DTLS 1.2, `verifyHelloVerifyCookie`)

A server that multiplexes many DTLS 1.2 clients on one UDP socket can answer ClientHellos with its own stateless HelloVerifyRequest (RFC 6347 §4.2.1) and create a `DtlsServer` for a source only once its cookie verified. `verifyHelloVerifyCookie` makes that `DtlsServer` accept the listener's cookies: setting it selects the external mode, in which the server never sends a HelloVerifyRequest and neither mints nor verifies a cookie of its own. It is address validation only; certificates (`verifyRemoteCertificate`, `werift`'s fingerprint check) are verified as without it.

```ts
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CipherContext,
  type Dtls12HelloVerifyCookieContext,
  DtlsServer,
  type DtlsSocketOptions,
  HashAlgorithm,
  normalizeDtls12ClientHelloForCookie,
  SignatureAlgorithm,
} from "werift-dtls";

// issuedAt(4) || HMAC(secret, issuedAt || peerKey || 0x00 || H(normalized ClientHello))[0:28]
// = 32 bytes (NSS / Firefox rejects a HelloVerifyRequest cookie over 32 bytes).
// issuedAt is rounded down to 10 seconds, so a retransmitted first ClientHello gets the same cookie.
const mac = (secret: Buffer, issuedAt: Buffer, peerKey: string, clientHello: Buffer) =>
  createHmac("sha256", secret)
    .update(issuedAt)
    .update(peerKey)
    .update(Buffer.from([0]))
    .update(createHash("sha256").update(normalizeDtls12ClientHelloForCookie(clientHello)).digest())
    .digest()
    .subarray(0, 28);

// Listener: cookie of the HelloVerifyRequest answering a ClientHello without a cookie
// (peerKey "ip:port" of its source, clientHello its body after the 12-byte handshake header).
const mintCookie = (secret: Buffer, peerKey: string, clientHello: Buffer) => {
  const issuedAt = Buffer.alloc(4);
  issuedAt.writeUInt32BE(Math.floor(Date.now() / 10_000) * 10);
  return Buffer.concat([issuedAt, mac(secret, issuedAt, peerKey, clientHello)]);
};

// Listener (before creating a DtlsServer) and DtlsServer: the same check.
const verifyCookie = (secret: Buffer) => (cookie: Buffer, { peerKey, clientHello }: Dtls12HelloVerifyCookieContext) => {
  if (cookie.length !== 32) return false;
  const issuedAt = cookie.subarray(0, 4);
  let expected: Buffer;
  try {
    expected = mac(secret, issuedAt, peerKey, clientHello);
  } catch {
    return false; // not a ClientHello
  }
  const age = Math.floor(Date.now() / 1000) - issuedAt.readUInt32BE(0);
  return timingSafeEqual(cookie.subarray(4), expected) && age >= -5 && age <= 60;
};

// Once at startup. For a certificate of your own: its PEM as cert / key, and as signatureHash
// { hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.rsa_1 } (RSA key) or ecdsa_3 (ECDSA key).
// All three are needed: without signatureHash the certificate is not loaded and every handshake fails.
const secret = randomBytes(32);
const { certPem, keyPem, signatureHash } = await CipherContext.createSelfSignedCertificateWithKey({
  hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.ecdsa_3,
});

// For the first ClientHello with a cookie the listener verified from [address, port], then
// transport.onData(datagram, [address, port]) with that ClientHello's datagram and every later one.
const createServer = (transport: DtlsSocketOptions["transport"]) =>
  new DtlsServer({
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash,
    verifyHelloVerifyCookie: verifyCookie(secret),
  });
```

`transport` is a per-source `Transport` of the listener: `send(data, addr)` sends from the listener socket to that source, and the listener calls its `onData` with every datagram from the source. An example listener (record / handshake parsing, the HelloVerifyRequest echoing the ClientHello's `message_seq` and record number, DTLS 1.3 ClientHellos for a dual-stack server, routing, a bound on the servers that have not connected yet, and forgetting a server whose connection ended or that did not connect in time, so the same `ip:port` can connect again) is `tests/e2e/externalHvrListener.ts`. It reads only a ClientHello that arrives whole in one datagram; a listener for clients that fragment it (e.g. with a large DTLS 1.3 key share) has to reassemble it.

The contract (JSDoc of `Options.verifyHelloVerifyCookie`):

- **Address binding**: bind the cookie to `context.peerKey` (`"ip:port"` of the ClientHello source; the constant `"authenticated-single-peer"` with that `peerIdentityMode`) or `context.remoteAddress`, and reject a cookie issued to another source.
- **ClientHello binding**: the cookie-bearing ClientHello repeats the first one except the cookie and possibly `random` (RFC 6347 §4.2.1). Mint and verify over the same normalization: `normalizeDtls12ClientHelloForCookie(body)` empties the cookie and zeroes `random`, as werift's own cookie does. `context.clientHello` is the body as received (a copy, reassembled when fragmented).
- **Expiry and keys**: the verifier checks an issue time of its own, allowing for the delay between the HelloVerifyRequest and the moment the listener hands the ClientHello over; keep accepting the previous key for a while after rotating it.
- **Return value**: called synchronously; only `true` accepts. `false`, a throw, a Promise (an `async` function; its rejection is caught) or another truthy value rejects. A ClientHello handed to the same server from inside the verifier is dropped.
- **Called until a ClientHello is committed**: the verifier is called for every ClientHello with a cookie until one it accepted is committed. `true` alone does not commit: if the ClientHello then shares no cipher suite, curve, signature algorithm or SRTP profile with the server (or the server has no certificate loaded), the negotiation fails. With `peerIdentityMode: "datagram-address"` (also the default of a dual-stack server) the server then sends nothing, reports no error and keeps waiting, so a retransmission of that ClientHello calls the verifier again; a verifier that counts or consumes cookies has to expect that. With `"unpinned"` (the default of a DTLS 1.2 only server) and `"authenticated-single-peer"` the server ends with a `handshake_failure` alert and `onError`.
- **Not called after the commit**: a retransmission of the committed ClientHello (same `peerKey`, cookie and bytes, e.g. after the server's Flight4 was lost) resends the cached Flight4 (same server random and ECDHE key) without calling it again, so a single-use or short-lived cookie does not stop the handshake. Any other ClientHello after that is dropped without calling it or answering it, whatever version it offers and also when it does not parse.
- **Same cookie for a repeated first ClientHello**: after the commit a ClientHello that differs from the committed one only in the cookie is dropped too. The handshake hash covers the cookie, so once the server committed, the handshake fails (fatal alert) with a client that moved on to another cookie, and resending Flight4 would not help. This can happen when the listener answers a retransmitted first ClientHello with a different cookie (e.g. one with the exact second in it) and the client follows it; werift's client ignores a HelloVerifyRequest that echoes the record number of an older ClientHello. Return the same cookie for the same source and ClientHello for a while: rounding `issuedAt` down to 10 seconds, as above, leaves only a retransmission across a 10-second boundary.
- **What the server does not do**: send a HelloVerifyRequest (a ClientHello without a cookie is dropped); commit, pin or answer (also not with an alert) a ClientHello whose cookie was rejected, that has no common protocol version or that does not parse; close itself because of one or of a plaintext alert before it committed a ClientHello, in every `peerIdentityMode` (a forged ClientHello cannot end the server waiting for the genuine one). Dropping a server whose client never completes (a timeout) is up to the application.
- **Record numbers**: the cookie-bearing ClientHello's record number is kept; the server's epoch-0 records continue after it.
- **Peer restart** (`acceptPeerRestart`): a ClientHello without a cookie from the connected source is dropped, so the listener answers every ClientHello without a cookie itself, also from a source that has a server; one with a cookie is passed to the verifier, and once it accepted one, copies of it are not while that restart handshake is pending. A restart handshake that failed or timed out is over, so a later copy calls the verifier again.
- **Versions**: with `protocolVersions: [DtlsVersion.V1_3]` the constructor throws (a `DtlsClient` only validates the option). A dual-stack server (`[V1_3, V1_2]`) uses the verifier only for a ClientHello that selects DTLS 1.2; one that selects DTLS 1.3 is validated by `addressValidation`. The listener must answer only a DTLS 1.2 ClientHello (no DTLS 1.3 in `supported_versions`) with a HelloVerifyRequest and pass a DTLS 1.3 one to the server as it is. Until a ClientHello was committed, one that selects DTLS 1.3 moves the server to DTLS 1.3 for good, so give a server only the datagrams of one source. Its address is then validated by the DTLS 1.3 cookie inside that server, so the listener keeps state for a source before it is verified: bound the number of such servers.

## DTLS 1.2 cipher suites

| Suite | Value | Certificate key | Record protection |
| --- | --- | --- | --- |
| `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256` | `0xC02B` | ECDSA | AES-128-GCM (RFC 5288): 8-byte explicit nonce + 16-byte tag |
| `TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256` | `0xC02F` | RSA | AES-128-GCM (RFC 5288): 8-byte explicit nonce + 16-byte tag |
| `TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256` | `0xCCA9` | ECDSA | ChaCha20-Poly1305 (RFC 7905): nonce = 12-byte `write_IV` XOR `epoch ‖ sequence_number`, nothing sent; 16-byte tag |
| `TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256` | `0xCCA8` | RSA | ChaCha20-Poly1305 (RFC 7905): nonce = 12-byte `write_IV` XOR `epoch ‖ sequence_number`, nothing sent; 16-byte tag |

- Client: every DTLS 1.2 ClientHello (1.2-only, and the DTLS 1.2 part of a `[V1_3, V1_2]` ClientHello) offers `cipherSuites` (default `CipherSuiteList`, the table's order, AES-128-GCM first) in that order. A ServerHello that selects a suite the client did not offer fails with `illegal_parameter`. The server's choice decides the suite, so a peer that accepts only ChaCha20-Poly1305 (some embedded mbedTLS devices) connects too.
- Server: it takes the suites of `cipherSuites` (default: AES-128-GCM, then ChaCha20-Poly1305) that match its certificate's key type, in that order, and selects the first one the client offered. The client's order is not consulted, so a client that offers AES-128-GCM always gets it, also when it lists ChaCha20-Poly1305 first. ChaCha20-Poly1305 is selected only for a client that offers no AES-128-GCM suite for that key type; no suite in common fails the handshake as below.
- werift peers and browsers that offer AES-128-GCM therefore keep AES-128-GCM. All four suites use the SHA-256 PRF, so `exportKeyingMaterial` (`EXTRACTOR-dtls_srtp`) is unchanged. DTLS 1.3 uses `TLS_AES_128_GCM_SHA256` only.
- `cipherSuites` (both roles) changes the list and the order: distinct suites of `CipherSuiteList`, otherwise the constructor throws. List ChaCha20-Poly1305 only to use it with a peer that also offers AES-128-GCM, such as a browser (Chromium as DTLS server follows the client's order, Firefox picks from what is offered):

```ts
new DtlsClient({
  ...options,
  cipherSuites: [
    CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
    CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
  ],
});
```

## DTLS 1.2 peer authentication

A DTLS 1.2 handshake completes (`connected`, `onConnect`) only after these checks pass (RFC 5246 §7.4.3, §7.4.8, §7.4.9). There is no option to turn them off.
- Both roles always verify the peer's Finished, so the handshake transcript matches on both sides.
- The client always verifies that the server holds the private key of its certificate (the ServerKeyExchange signature).
- The server verifies that the client holds the private key of its certificate (CertificateVerify) only with `certificateRequest: true`, since only then does the client authenticate with a certificate. Without it, the client is not authenticated by a certificate. `RTCPeerConnection` always sets it.
- These checks prove possession of the key on the DTLS path. Whether that certificate is the expected one is a separate check: `verifyRemoteCertificate` (WebRTC: the SDP fingerprint). The fingerprint check relies on the SDP coming from the peer, and the DTLS checks show that whoever answered on the DTLS path holds that certificate's key.

- Client: the ServerKeyExchange signature over `client_random || server_random || ServerECDHParams` is verified with the server certificate key before Flight5 is sent. Its scheme must be in the ClientHello `signature_algorithms` and match the key type, and the key type must match the cipher suite (`ECDHE_ECDSA` = EC key, `ECDHE_RSA` = RSA key). The ECDHE curve must be a named curve from the ClientHello `supported_groups` (RFC 8422 §5.4), otherwise `illegal_parameter`. The server Finished is verified before `onConnect`.
- Server: with `certificateRequest: true` the client must send a non-empty Certificate and a CertificateVerify (an empty Certificate fails with `handshake_failure` and the same `error.reason` whether or not `verifyRemoteCertificate` is set; the verifier is not called, and a flight without a Certificate fails as without a verifier too); the CertificateVerify is verified over ClientHello .. ClientKeyExchange with the client certificate key. Its scheme must be in the CertificateRequest. The client Finished is verified before Flight6 is sent. A retransmitted client Finished makes the server resend Flight6 only when it is the verified one.
- Peer certificates (both roles, as pion/dtls v3.1.13 / v3.1.14): a Certificate that does not parse or has an empty certificate entry fails with `decode_error` before it is cached or passed to `verifyRemoteCertificate`; an RSA key over 8192 bits fails with `unsupported_certificate` before any signature is verified (also for a DTLS 1.3 CertificateVerify). A server without `certificateRequest` fails a client Certificate / CertificateVerify with `unexpected_message` at once. A client asked for a certificate fails with `insufficient_security` before Flight5 when the CertificateRequest does not list its certificate type or does not list its signature algorithm (RFC 5246 §7.4.4 / §7.4.8). A client without `cert` / `key` answers a CertificateRequest with an empty Certificate and no CertificateVerify (RFC 5246 §7.4.6), leaving the decision to the server (a werift server fails it with `handshake_failure`). An empty server Certificate fails the client with `handshake_failure` and the same `error.reason` whether or not `verifyRemoteCertificate` is set (the verifier is not called).
- A handshake message that does not parse fails with a `decode_error` alert in both roles, an ECDHE public key the curve rejects (ServerKeyExchange or ClientKeyExchange) with `illegal_parameter`, and a server on an authenticated path (ICE) whose cookie-validated ClientHello has no common curve, cipher suite or SRTP profile sends `handshake_failure` (RFC 5246 §7.2.2), so the peer does not retransmit until it times out.
- DTLS 1.2 signatures are always SHA-256 with the signature algorithm of `signatureHash`; that pair is what the ServerKeyExchange names, what the server requires the client to offer, and what the client checks a CertificateRequest against, whatever hash `signatureHash` names.
- ECDSA and RSA certificates are supported (`rsa_pkcs1_sha256`, `ecdsa_secp256r1_sha256`, and `rsa_pss_rsae_sha256` when a dual-stack ClientHello offered it), with and without the extended master secret.
- A failure ends the handshake with a fatal alert: `decrypt_error` (bad signature / Finished), `illegal_parameter` (scheme not offered or not matching the key), `unsupported_certificate` (key does not fit the suite), `unexpected_message` / `handshake_failure` (missing or out-of-order message). `onError` receives one `DtlsAlertError` with `source: "local"`, and `error.reason` names the check that failed.
- A Finished is accepted only after the peer's ChangeCipherSpec, in the epoch it started (epoch 1), and only when its record decrypted with the handshake keys. Only an epoch-0 ChangeCipherSpec (body `01`) counts; one claiming another epoch is dropped and does not change the expected epoch. A plaintext (epoch 0) Finished is dropped. A Finished that decrypted in epoch 1 but arrived before the ChangeCipherSpec (UDP reordering, e.g. a peer's CCS and Finished in one datagram split on the path) is held — one logical Finished, all of its fragments (up to 16 distinct ones, a message of at most 64 bytes; a repeated fragment does not use a slot) for at most 2 s, released by a timer even without further input — and handed to the handshake, where it is reassembled and verified, when that ChangeCipherSpec arrives, so no retransmission is needed; it is dropped if the handshake fails or ends, the ICE RX generation changes or `renegotiation()` is called first, and a Finished without any ChangeCipherSpec never connects. `clearEarlyDataBuffer()` (SPED fallback / generation reset) drops held application data only: a held Finished of the abandoned attempt fails the RX generation / handshake check when its ChangeCipherSpec arrives, and one of the current attempt still completes without a retransmission. Transcripts are cut by `message_seq`, so retransmitted, duplicated, re-fragmented or reordered flights still complete.
- The peer may send application data right after its own Finished (RFC 5246 §7.4.9), and UDP can deliver it before that Finished. Such epoch-1 data that decrypted with the handshake keys is held (`maxEarlyAppDataRecords` / `maxEarlyAppDataBytes`) and delivered to `onData` in arrival order right after `onConnect`, i.e. only after the peer's Finished was verified. `maxEarlyAppDataRecords` / `maxEarlyAppDataBytes` are validated by the constructor (an invalid value throws there, not when data arrives). The held count / bytes and the cumulative drops are reported by `earlyDataStats` (and in WebRTC by the `warpEarlyBuffered*` / `warpEarlyDropped*` fields of `getStats()`). It is dropped when the handshake fails, after 2 s of holding (`EARLY_APP_DATA_RETENTION_MS`, also with `EARLY_APP_DATA_UNLIMITED` caps; a timer frees it without new input), and over the caps. Each held record keeps the ICE RX generation it was received in: it is delivered only while that generation is current (re-checked for every record), and `clearEarlyDataBuffer()` (SPED / ICE generation reset) drops the held records.
- Before a cookie-validated ClientHello is committed, a DTLS 1.2 server keeps no state for the peer (RFC 6347 §4.2.1): any other handshake message is dropped before the reassembler, the transcript and `verifyRemoteCertificate`, so pre-cookie input cannot fail the next genuine handshake.
- `renegotiation()` keeps the ICE RX generation but starts a new handshake with a new DtlsContext / CipherContext. Every DTLS 1.2 handshake handler is bound to the handshake it started in: a wait (for the ServerHello, or for the rest of the peer's flight) that resolves or is aborted after the reset neither caches, verifies, alerts nor sends for the new handshake, and the role state bound to the old context (the client's Flight5, the server's Flight6) is dropped, so a handshake started after `renegotiation()` connects. The same holds when the handshake completed during the wait (a lost Flight4 datagram, then the server's retransmitted Flight4 connected through another handler): the waiting handler does nothing when it wakes, and a flight is never built again once a later flight was reached (the client stays at flight 7 instead of rebuilding Flight5, which left a connected association that could not exchange data). `renegotiation()` on a connection that already ended (a fatal alert sent or received, close_notify, `close()`) is rejected with `onError` ("DTLS association is closed; cannot renegotiation") and changes nothing, since such a connection no longer processes received records.
- A required message that is still missing after the retransmission budget (~4.5 s) — a `message_seq` gap such as no CertificateVerify, or a ServerHello the client never receives — fails the handshake with a fatal `handshake_failure` alert and one local `DtlsAlertError`, not a silent teardown. Any fatal alert this side sends also ends a dual-stack client's DTLS 1.3 candidates and carrier at once (the transport closes once the alert was sent), so nothing reports an error after that one `DtlsAlertError`.
- A late or duplicated HelloVerifyRequest is ignored, so a DTLS 1.2 client completes over paths whose round trip exceeds the 500 ms retransmission timeout or that duplicate datagrams. A server may echo the record sequence number of the ClientHello it answers (RFC 6347 §4.2.1; werift and OpenSSL's `DTLSv1_listen()` do). When the HelloVerifyRequest carries a record number this client sent a ClientHello under, a number below the first record of the current cookie-bearing ClientHello answers an older copy and is ignored; one of the current ClientHello is a re-challenge, also with `message_seq` 0 (OpenSSL) or an unchanged cookie. That echoed record number decides before the cookie and `message_seq`: the re-sent ClientHello keeps its `message_seq`, so a late answer to an older copy carries the current `message_seq` too. With any other record number (a server that numbers its records itself, such as werift before this release), a new cookie with a `message_seq` above 0 that is not lower than the ClientHello's (errata 5186) is a re-challenge, and the cookie already in use or a lower `message_seq` marks an older answer; such a server numbers each answer to a copy of the first ClientHello with the next number of its own (werift before this release: 1, 2, …), so its numbers regularly equal those of the first ClientHello's copies and are then taken as answers to an older copy (ignored), and the cookie-bearing ClientHello's record numbers start at 65536 (records may skip numbers, RFC 6347 §4.1), above any number such a server reaches with HelloVerifyRequests, so a late answer never looks like an echo of the cookie ClientHello; a re-challenge from it whose number equals an older ClientHello record is ignored until it answers the next retransmission. One after the ServerHello is always ignored. The ClientHello is sent again with the new cookie and the same `message_seq`, not the next one as RFC 6347 §4.2.2 numbers new messages: OpenSSL's `DTLSv1_listen()` keeps no state for the peer and continues every handshake at `message_seq` 1 after a valid cookie, so a `message_seq` 2 ClientHello is never answered, and a server that continues from the `message_seq` of the ClientHello it received (werift's does) accepts the same value. As a server, werift's HelloVerifyRequest (and a `protocol_version` alert before a valid cookie, which echoes the ClientHello's record number too) is stateless: an unauthenticated ClientHello changes none of its counters, and only after a valid cookie does its numbering continue above that ClientHello's record number (when the number leaves the 48-bit space room). Known limitation: a server that echoes neither number and re-challenges with `message_seq` 0 (e.g. after rotating its cookie secret) is not followed, since that cannot be told from a late answer to an older ClientHello copy (following one would resend the ClientHello with a cookie the server did not commit). The same rules apply to a dual-stack client's cookie-bearing ClientHello, which has `message_seq` 1 as in a DTLS 1.2-only client (so it also completes with OpenSSL's `DTLSv1_listen()`): its record numbers start at 65536, while the first ClientHello's resends repeat its own number. A duplicated HelloVerifyRequest the parked DTLS 1.3 candidate still receives is not an error, so a dual-stack client falling back to DTLS 1.2 completes over delaying and duplicating paths too, also with a server that numbers its records itself.
- Handshake flights are sent in datagrams of at most `mtu` bytes (default 1200, RFC 6347 §4.1.1.1): messages are fragmented so each record fits (allowing for the AEAD overhead only in protected epochs) and its plaintext never exceeds 2^14 bytes, whatever `mtu` is (RFC 5246 §6.2.1), and the records of the whole flight (all its messages, the ChangeCipherSpec included) are packed together into datagrams within that size, a ChangeCipherSpec always in the same datagram as the Finished after it when both fit, so it is never lost alone (a Finished waits for its ChangeCipherSpec, which would otherwise cost a retransmission round). An `mtu` above 65507 (the largest UDP payload) is capped to it. Only handshake flights follow `mtu`: application data (`send()`) and alerts are one record each and are sent as they are. The cookie exchange is never fragmented: the ClientHello and the HelloVerifyRequest are one record each, because a stateless server such as OpenSSL's `DTLSv1_listen()` only accepts a ClientHello that arrives whole (with an `mtu` below the ClientHello's size, that one datagram is larger than `mtu`). With DTLS 1.2 offered, `mtu` must be an integer of at least 60 bytes (the HelloVerifyRequest with its 32-byte cookie, which also covers one protected record with a 1-byte handshake fragment); a smaller value throws from the constructor instead of sending records over the limit. Every other record gets its own record sequence number, each epoch (epoch 0 included) from 0 (the HelloVerifyRequest echoes the ClientHello's); a cookie-bearing ClientHello (and what follows it) continues the epoch-0 numbers from 65536, above the ones the first ClientHello used (also a dual-stack client falling back to DTLS 1.2). Known limitation (unchanged from before): the DTLS 1.3 engine resends its first ClientHello, before any answer, as the same cached bytes, so those resends repeat their record numbers.
- Plaintext handshake messages before Finished are not authenticated, so whoever can inject on the path (or spoof the pinned peer) can always abort a handshake. werift stays fail-closed: the first copy of each message is the one verified, and a forged ServerKeyExchange / CertificateVerify that arrives before the genuine one ends the handshake with `decrypt_error` instead of waiting for another copy; the connection is never completed with unverified state. Forged Finished and ChangeCipherSpec records, stale ICE generations and pre-cookie input do not fail a genuine handshake.

## Certificate verification during the handshake

`verifyRemoteCertificate(certificate: Buffer) => boolean` (DER) is called when the peer certificate arrives, once per handshake (a retransmitted Certificate does not call it again; a handshake after `renegotiation()` does).
It is only called with a certificate: an empty peer Certificate fails with `handshake_failure` before it (see above).
Returning `false` or throwing sends a fatal `bad_certificate` alert and aborts the handshake before
this side sends its Finished (client: flight 5, server: flight 6), so the peer never considers the
connection established. `onError` receives a `DtlsAlertError` with `source: "local"` (the verifier's
exception is `error.reason`). A server needs `certificateRequest: true` to receive a client certificate.

```typescript
const client = new DtlsClient({
  transport,
  verifyRemoteCertificate: (certificate) => matchesFingerprint(certificate),
});
```

# Handshake fragments

A handshake message larger than the path MTU arrives in several fragments (RFC 6347 §4.2.3). `DtlsSocket` reassembles them before the handshake sees the message:
- Fragments are grouped by record epoch, `msg_type`, `message_seq` and `length`; a message is delivered only once every byte of `[0, length)` was received, in any order.
- Every record gets its own sequence number in its epoch (RFC 6347 §4.1): each fragment of a split message, and every record of a retransmitted or resent flight (the epoch-0 records as well as the re-encrypted Finished). A peer with an anti-replay window (OpenSSL, BoringSSL) therefore answers a retransmitted flight instead of discarding it as a duplicate.
- Duplicate and overlapping fragments (a retransmission, also split at other boundaries) are accepted when the overlapping bytes match; a mismatch discards the partial message (no alert is sent, the retransmission can complete it).
- A truncated fragment, a fragment beyond its message length and a message over 64 KiB are dropped.
- At most 16 partial messages, 256 KiB and 256 disjoint byte ranges per message are buffered (the oldest partial message is discarded first), and a partial message without a new fragment for 60 s is discarded when the next fragment is added (no timer; an idle socket keeps it until the connection ends or `close()`). The partial messages are also freed when the connection ends (received or sent alert, `close()`). The limits are the static fields of `HandshakeReassembler` (`src/record/message/reassembler.ts`).
- An unfragmented message (and each of its retransmissions) is delivered as is.

# reference

- RFC5246 / RFC6347 (DTLS 1.2)
- RFC8446 / RFC9147 (TLS 1.3 / DTLS 1.3)
- RFC10024 (X25519MLKEM768 hybrid key exchange), FIPS 203 (ML-KEM)
- pion/dtls https://github.com/pion/dtls
- nodertc/dtls https://github.com/nodertc/dtls
- node-dtls https://github.com/Rantanen/node-dtls
- node-dtls-client https://github.com/AlCalzone/node-dtls-client
- OpenSSL (DTLS 1.2 E2E) / BoringSSL (DTLS 1.3 interop)

# create key & cert

```sh
openssl genrsa 2048 > rsa.key
openssl pkcs8 -in rsa.key -topk8 -out key.pem -nocrypt
openssl req -new -key key.pem > cert.csr
openssl x509 -req -days 3650 -signkey key.pem -in cert.csr -out  cert.pem
```
