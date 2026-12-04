# Post-quantum migration and the WebRTC threat model

[日本語版](./post-quantum.ja.md)

This guide explains what werift's post-quantum support protects, what it does
not, and how to configure werift and your application around it. It is written
for people who run werift in production (SFUs, media servers, gateways, bots)
and are asked to move away from elliptic-curve cryptography early.

Checked on 2026-12-03 with werift (this repository), Node.js 24.22 / OpenSSL
3.5.9, Chromium 156, Google Chrome 158 and Firefox 157.

## Summary

| What | Status in werift | What you need to do |
| --- | --- | --- |
| Key exchange (confidentiality of recorded traffic) | Post-quantum with **X25519MLKEM768** in DTLS 1.3 (opt-in) | Enable `dtls.keyExchange` (see [Recommended settings](#recommended-settings)) |
| Authentication (who is on the other end) | **Classical**: ECDSA P-256 / RSA certificates checked against the SDP `a=fingerprint` | Do not reuse certificates, protect and authenticate signaling, see [Checklist](#checklist-for-applications-and-operators) |
| DTLS 1.2 | **Classical only**; it cannot carry a post-quantum key exchange | Use DTLS 1.3 where the peer supports it |
| DTLS certificate per connection | **Default** (`certificateScope: "standard"`) | Keep the default; do not pass long-lived `certificates` / `dtls.keys` |

## Background

On 2026-12-02 the U.S. Office of the National Cyber Director, NSA and CISA
published a
[joint statement](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities):
advanced AI models have produced discoveries that "impact the security of some
cryptography currently in use". It names no algorithm, sets no deadline, and
assesses that there is no "immediate and widespread threat". Major technology
companies [endorsed it](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)
and urge a move to the NIST post-quantum (PQC) standards "as soon as possible".

Two threats follow, and they need different answers:

1. **Harvest now, decrypt later.** Traffic recorded today is decrypted once the
   key exchange (ECDH) can be broken, by a quantum computer or by a new
   classical attack. The time of the break does not matter. Only a
   post-quantum key exchange used **today** protects against it.
2. **Impersonation (active man-in-the-middle).** If ECDSA can be broken, an
   attacker who computes a certificate's private key can pose as that peer.
   This works only against connections made **after** the break, and only for
   an attacker who is on the network path at that time. It cannot decrypt
   recorded traffic.

## What werift protects

### Key exchange: protected (DTLS 1.3 + X25519MLKEM768)

With `dtls.keyExchange: "hybrid-preferred"` or `"hybrid-required"` and DTLS
1.3, the handshake combines ML-KEM-768 (FIPS 203) with X25519 (RFC 10024,
TLS NamedGroup `0x11EC`). The session keys stay secret as long as **either**
ML-KEM-768 or X25519 holds. SRTP and the DataChannel (SCTP) keys come from this
handshake, so media and data are covered.

### Authentication: not post-quantum

WebRTC authenticates a peer in two steps:

1. Each side puts the hash of its DTLS certificate (`a=fingerprint`) in the SDP
   and sends it over your signaling channel.
2. In the DTLS handshake each side shows its certificate and signs the
   handshake with the certificate's private key (CertificateVerify). The other
   side checks the hash against the SDP and the signature against the
   certificate.

The certificate and the signature are ECDSA P-256 (or RSA). Chrome and Firefox
cannot create or accept anything else for WebRTC today (see
[Browser support](#browser-support)), so no WebRTC implementation can make
this step post-quantum yet.

## When authentication breaks: the concrete threat

An attacker harms users only when **all** of these hold:

| Condition | Meaning |
| --- | --- |
| A. Can break ECDSA | Computes a private key from a public key (quantum computer or a new classical attack) |
| B. On the media path | Same Wi-Fi, ISP, a compromised router, the operator of a TURN server, a state-level tap |
| C. Has the victim's certificate | Needs the public key; the `a=fingerprint` hash does not reveal it |
| D. Breaks it in time | With per-connection certificates, within the handshake timeout (seconds); with a reused certificate, offline with no time limit |
| E. Cannot change signaling | Otherwise the attacker just replaces the `a=fingerprint` and needs no cryptanalysis at all |

How an attacker obtains a certificate (condition C):

- **Connecting as a normal user.** Any peer that completes a handshake receives
  the other side's certificate. If a server reuses one certificate for every
  connection (the old werift default `certificateScope: "process"`), one
  ordinary login gives the attacker the certificate that protects **every
  other user's** connection. They can break it offline and later
  impersonate the server to anyone. This is the most practical path, and the
  reason the default changed (see [Certificates](#certificates-one-per-connection)).
- **Watching DTLS 1.2.** DTLS 1.2 sends certificates in the clear.
- **Active interception during the target connection.** Even with DTLS 1.3
  (encrypted certificates) an on-path attacker can start its own handshake
  with one side and receive that side's certificate, but must then break it
  within the handshake timeout.
- **Leaks**: logs, debug output, a compromised server.

What the attacker can then do:

- **Eavesdrop on live calls**: with both peers' keys, it runs a separate
  handshake with each side and relays. The hybrid key exchange does not help,
  because the attacker is a party to both key exchanges.
- **Tamper and inject**: alter media, rewrite or add DataChannel messages
  (remote control, file transfer, IoT devices, game or trading state).
- **Impersonate one side**: with only one key (for example a server's), it can
  receive the victim's camera, microphone and data and send fake data, but
  cannot relay to the real peer.

What the attacker cannot do: decrypt recorded traffic (that is the job of the
key exchange), or attack connections whose path it is not on.

### Does authenticated, post-quantum signaling remove the threat?

No, not by itself. Suppose your signaling is post-quantum protected, peers are
authenticated there, and ICE never starts with an unauthenticated peer:

- An attacker **off the path** is locked out: it never learns the ICE
  credentials and cannot change the `a=fingerprint`.
- An attacker **on the path** can still forward the legitimate ICE checks
  unchanged and terminate DTLS itself on the same addresses. ICE proves that a
  path works, not who ends the DTLS session. The only link between your
  authenticated signaling and the DTLS session is the certificate, and its key
  is ECDSA.

With per-connection certificates and DTLS 1.3 the attacker must break keys in
real time during one handshake, which raises the bar a lot. Removing the threat
needs one of:

- **Channel binding**: after the handshake both sides exchange a DTLS exporter
  value over the authenticated signaling channel and compare it before sending
  application data. A man in the middle has two different sessions, so the
  values differ. This relies on the hybrid key exchange (with classical ECDHE
  alone, an attacker who breaks ECDH can forward the handshake unchanged and
  derive the same keys). Browsers have no API to read the exporter, and
  werift's `RTCDtlsTransport` does not expose one yet (see [Roadmap](#roadmap)).
- **End-to-end encryption on top of DTLS** with keys distributed over the
  post-quantum signaling channel: SFrame through Encoded Transforms for media,
  WebCrypto for DataChannel payloads. Works with browsers today; does not hide
  metadata such as RTCP, packet sizes and timing.

Note that post-quantum **authentication** of signaling is itself hard on the
public web today: HTTPS server certificates are ECDSA / RSA, Chrome trusts
ML-DSA certificates only from enterprise-installed roots, and Firefox enables
ML-DSA only in Nightly.

## Recommended settings

### Certificates: one per connection

Since this release `certificateScope` defaults to `"standard"`: every
`RTCPeerConnection` generates its own ECDSA P-256 certificate, as browsers do.
A certificate seen by one peer is never used for another connection.

- Cost: about **0.2 ms of CPU** per connection (measured: 0.18 ms per
  certificate, about 5,500 per second on one core). Compared with SRTP work
  during a call this is negligible.
- A burst of 1,000 connections created at the same instant blocks the event
  loop for about 60 ms in total. If that matters, generate certificates ahead
  of time and pass each one to exactly **one** connection
  (`new RTCPeerConnection({ certificates: [cert] })`), or spread creation over
  several event-loop turns.
- `certificateScope: "process"` (one certificate for the whole process, the
  default up to v0.29.3) is still available. Use it only where certificate
  reuse is acceptable, for example tests.

### Default-safe configuration

```ts
import { DtlsVersion, isX25519MLKEM768Supported, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  // certificateScope: "standard" is the default: one certificate per connection
  dtls: {
    // DTLS 1.3 first, DTLS 1.2 for older peers
    protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
    keyExchange: isX25519MLKEM768Supported() ? "hybrid-preferred" : "classic",
  },
});
```

Chrome 149+ and Firefox negotiate X25519MLKEM768 with this. A peer without
DTLS 1.3 or without the hybrid group still connects, with classical ECDHE.

### Strict policy (post-quantum key exchange required)

```ts
import { DtlsVersion, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  certificateScope: "standard", // the default; never pass shared certificates
  dtls: {
    protocolVersions: [DtlsVersion.V1_3], // no DTLS 1.2
    keyExchange: "hybrid-required", // X25519MLKEM768 only
  },
});

// After connecting, record the negotiated group
const stats = await pc.getStats();
for (const report of stats.values()) {
  if (report.type === "transport") {
    console.log(report.tlsVersion, report.warpTlsGroup); // "DTLS 1.3" "X25519MLKEM768"
  }
}
```

- A peer without DTLS 1.3 or X25519MLKEM768 fails with `handshake_failure`
  (the connection becomes `"failed"`); werift never falls back to ECDHE.
- `"hybrid-required"` together with DTLS 1.2 in `protocolVersions` throws,
  because a DTLS 1.2 peer would connect with ECDHE.
- Needs Node.js 24.7+ built with OpenSSL 3.5+ (not Node.js 22). Otherwise the
  constructor throws; `isX25519MLKEM768Supported()` checks the runtime.
- `warpTlsGroup` is werift-specific; browsers do not report the group in
  `getStats()`.
- Browsers that fail this policy: Chrome before 149 (classical groups or DTLS
  1.2 only) and any browser with DTLS 1.3 turned off.

## Checklist for applications and operators

werift cannot enforce these; your application and deployment must.

1. **Do not reuse DTLS certificates.** Keep `certificateScope: "standard"`. Do
   not store an `RTCCertificate` (werift or browser IndexedDB) and reuse it
   across connections, and do not pass the same `dtls.keys` to several
   connections. A pre-generated pool is fine if each certificate is used once.
2. **Run signaling over TLS with a hybrid key exchange.** Signaling carries the
   ICE credentials and the `a=fingerprint`. Node.js 24 (OpenSSL 3.5) negotiates
   X25519MLKEM768 for TLS by default (checked between two Node.js 24.22
   endpoints); Node.js 22 cannot. Current Chrome and Firefox offer it for HTTPS /
   WebSocket. Check your reverse proxy / load
   balancer too.
3. **Authenticate peers at the signaling layer before starting ICE / SPED**,
   and never send ICE credentials to an unauthenticated peer. This shuts out
   off-path attackers.
4. **Use DTLS 1.3 with the hybrid group** ([settings above](#recommended-settings)),
   and record `warpTlsGroup` so you can see how many connections are still
   classical.
5. **Use the strict policy between servers you control** (werift ↔ werift,
   SFU cascading, server-to-server media): both ends support it, so nothing
   needs the classical fallback.
6. **If active attacks are in scope, add end-to-end encryption** (SFrame /
   Encoded Transforms, keys over post-quantum signaling) for browser clients.
   This is the only measure that protects against a broken ECDSA with browsers
   today.
7. **TURN over TLS (`turns:`)** uses Node.js TLS in werift and gets the same
   hybrid key exchange on Node.js 24. TURN credentials and relay addresses are
   less sensitive than signaling, but a TURN operator is on the media path
   (condition B above).

## Browser support

Checked 2026-12-03 against real browsers (the ClientHello they send to werift)
and their source code.

| | Chrome / Chromium | Firefox |
| --- | --- | --- |
| DTLS 1.3 in WebRTC | Default since 149 | Default since 127 |
| X25519MLKEM768 (key exchange) | Offered first by default since 149 (hybrid + X25519 shares) | Listed; 146–157 also send the hybrid share, 158+ send only X25519 (werift answers with a HelloRetryRequest) |
| Negotiated with werift (E2E) | Yes: Chromium 156, Chrome 158, werift as DTLS client and server | Yes: Firefox 157, werift as DTLS client and server |
| Post-quantum signatures (ML-DSA) in WebRTC | No: `generateCertificate()` accepts only ECDSA / RSA; `signature_algorithms` has no ML-DSA | No: same; NSS supports ML-DSA for TLS, enabled only in Nightly HTTPS |

Details and sources: `packages/dtls/tests/e2e/boringssl/README.md`. Browser
E2E: `e2e/tests/dtls/hybridKeyExchange.test.ts`,
`e2e/tests/datachannel/hybridKeyExchange.test.ts`.

## Roadmap

Planned or under consideration (not implemented yet):

- **Hybrid key exchange by default**: DTLS `[1.3, 1.2]` with
  `"hybrid-preferred"` when the runtime supports it.
- **Channel binding API**: expose the DTLS exporter on `RTCDtlsTransport` so
  werift ↔ werift deployments can verify the session over authenticated
  signaling.
- **ML-DSA certificates and CertificateVerify** (DTLS 1.3, `draft-ietf-tls-mldsa`)
  for werift ↔ werift, falling back to ECDSA for browsers until they support it.
- **Retiring DTLS 1.2** as browsers move to DTLS 1.3.
- AES-256 cipher suites only if a CNSA 2.0 requirement asks for them (AES-128
  is considered adequate against quantum attacks).

## Further reading

- DTLS 1.3 and the hybrid key exchange: `packages/dtls/README.md`, "Hybrid
  post-quantum key exchange" in `packages/webrtc/README.md`
- RFC 10024 (X25519MLKEM768), FIPS 203 (ML-KEM), FIPS 204 (ML-DSA),
  RFC 8827 (WebRTC security architecture)
