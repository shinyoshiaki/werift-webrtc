# Post-quantum migration guide

[日本語版](./post-quantum.ja.md)

This guide is for people who run werift in production (SFUs, media servers,
gateways, bots) and need to move away from elliptic-curve cryptography. It
explains what werift's post-quantum support protects, what it does not, and
what to configure in werift and in your application.

## Summary

| What | Status in werift | What you need to do |
| --- | --- | --- |
| Key exchange (confidentiality of recorded traffic) | Post-quantum with **X25519MLKEM768** in DTLS 1.3 (opt-in) | Enable `dtls.keyExchange` (see [Configure werift](#configure-werift)) |
| Authentication (who is on the other end) | **Classical**: ECDSA P-256 / RSA certificates checked against the SDP `a=fingerprint` | Do not reuse certificates; protect and authenticate signaling (see [Checklist](#checklist-for-applications-and-operators)) |
| DTLS 1.2 | **Classical only**; it cannot carry a post-quantum key exchange | Use DTLS 1.3 where the peer supports it |
| DTLS certificate per connection | **Default since v0.29.4** (`certificateScope: "standard"`) | Keep the default; do not pass long-lived `certificates` / `dtls.keys` |

## Why migrate now

On 2026-12-02 the U.S. Office of the National Cyber Director, NSA and CISA
published a
[joint statement](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
that recent advances "impact the security of some cryptography currently in
use", and major technology companies
[urge](https://www.anthropic.com/news/joint-statement-post-quantum-cryptography)
a move to the NIST post-quantum (PQC) standards as soon as possible.

Two threats matter for WebRTC, and they need different answers:

1. **Harvest now, decrypt later.** Traffic recorded today can be decrypted
   once the key exchange (ECDH) is broken. Only a post-quantum key exchange
   used **today** protects it.
2. **Impersonation (man-in-the-middle).** If ECDSA is broken, an attacker on
   the network path can pose as a peer in connections made **after** the
   break. It cannot decrypt recorded traffic.

## What werift protects

**Key exchange: protected when X25519MLKEM768 is negotiated.** A connection
whose DTLS 1.3 handshake negotiated X25519MLKEM768 (ML-KEM-768 + X25519,
RFC 10024) keeps its session keys secret as long as either algorithm holds,
and its SRTP media and DataChannel data are covered. The setting alone does
not guarantee this:

- `dtls.keyExchange: "hybrid-preferred"` offers X25519MLKEM768 but accepts
  X25519 when the peer picks it (for example a peer that does not support
  hybrid, or a server that prefers X25519). Such a connection is **not**
  protected against harvest-now-decrypt-later.
- `"hybrid-required"` refuses to connect without X25519MLKEM768. Use it when
  protection is mandatory.
- To see what a connection actually uses, read `warpTlsGroup` from the
  transport stats of `getStats()` (`"X25519MLKEM768"` or `"x25519"`).

**Authentication: not post-quantum.** WebRTC checks the peer's DTLS
certificate against the `a=fingerprint` your signaling delivers. Those
certificates and signatures are ECDSA P-256 or RSA, and no browser can use
anything else for WebRTC today, so no WebRTC implementation can make this
step post-quantum yet.

What this means in practice:

- An attacker who can break ECDSA and is on the media path could eavesdrop on,
  alter or impersonate live connections. The hybrid key exchange does not stop
  this, because the attacker takes part in the handshake.
- A **reused certificate** makes this far easier: anyone who connects once as
  a normal user receives it and can break it offline with no time limit. With
  **one certificate per connection** (the default since v0.29.4), the attacker
  would have to break the key within a single handshake (seconds), which no
  known attack comes close to.
- **Signaling is the other half.** If an attacker can change your signaling,
  it can replace the `a=fingerprint` without breaking any cryptography. Two
  separate protections apply to the signaling connection:
  - **Key exchange.** A hybrid TLS key exchange (X25519MLKEM768) keeps
    recorded signaling, including the `a=fingerprint` and ICE credentials,
    from being decrypted later. It does not authenticate the server.
  - **Server authentication.** The signaling server proves its identity with
    its HTTPS certificate, which today is ECDSA or RSA, so this step is not
    post-quantum. Unlike a per-connection DTLS certificate, an HTTPS
    certificate is long-lived and public: an attacker can work on its key
    offline for as long as the certificate stays valid. Once that key is
    broken (or stolen), the attacker can impersonate the signaling server and
    replace the `a=fingerprint`, even if every DTLS certificate is generated
    per connection.

Together, post-quantum protected and authenticated signaling, one certificate
per connection, and DTLS 1.3 with X25519MLKEM768 are practically safe today,
**provided that the signaling server's authentication is not broken** as
described above. Then the remaining risk is a future attack fast enough to
break an ECDSA key within a single handshake, which needs post-quantum
signatures (see [Roadmap](#roadmap)). As long as signaling relies on a
long-lived ECDSA / RSA HTTPS certificate, an attacker who can break that key
offline bypasses the measures in this guide; post-quantum authentication of
HTTPS is not generally available on the public web yet.

## Configure werift

### Certificates: one per connection

Since v0.29.4 each `RTCPeerConnection` generates its own ECDSA P-256
certificate (`certificateScope: "standard"`), as browsers do. This costs well
under a millisecond of CPU per connection.

- If you create very many connections at once, you can generate certificates
  ahead of time and pass each one to exactly **one** connection
  (`new RTCPeerConnection({ certificates: [cert] })`).
- `certificateScope: "process"` (one certificate for the whole process, the
  default up to v0.29.3) still exists. Use it only where certificate reuse is
  acceptable, for example tests.

### Recommended configuration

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

- Peers that support X25519MLKEM768 and prefer it (werift with this setting,
  Chrome / Chromium, Firefox as the DTLS client) use it; other peers still
  connect with classical ECDHE, which is not post-quantum.
- The DTLS server picks the group. A server that prefers X25519 picks X25519
  even when both sides support hybrid: Firefox as the DTLS server (in the
  usual setup, Firefox makes the offer and werift answers) does this, and so
  can any other DTLS server that ranks X25519 first. Check
  `warpTlsGroup` in `getStats()`, and use the strict policy below where every
  connection must be post-quantum.

### Strict policy (post-quantum key exchange required)

```ts
import { DtlsVersion, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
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

- A peer without DTLS 1.3 or X25519MLKEM768 fails to connect
  (`handshake_failure`, the connection becomes `"failed"`); werift never falls
  back to ECDHE silently.
- `"hybrid-required"` cannot be combined with DTLS 1.2 in `protocolVersions`
  (the constructor throws).
- Browsers that cannot connect under this policy: Chrome before 149, and any
  browser with DTLS 1.3 turned off.
- Some embedded DTLS servers cannot be reached with this policy (they refuse
  the larger first handshake message it needs); use `"hybrid-preferred"`
  there.

### Requirements

- Node.js 24.7+ built with OpenSSL 3.5+ (not Node.js 22). Otherwise the hybrid
  modes throw in the constructor. Check with `isX25519MLKEM768Supported()`.
- `warpTlsGroup` in the transport stats is werift-specific; browsers do not
  report the key exchange group in `getStats()`.

## Checklist for applications and operators

werift cannot enforce these; your application and deployment must.

1. **Do not reuse DTLS certificates.** Keep `certificateScope: "standard"`. Do
   not store an `RTCCertificate` (in werift or in browser IndexedDB) for reuse
   across connections, and do not pass the same `dtls.keys` to several
   connections. A pre-generated pool is fine if each certificate is used once.
2. **Run signaling over TLS with a hybrid key exchange.** Signaling carries the
   ICE credentials and the `a=fingerprint`. Node.js 24 uses X25519MLKEM768 for
   TLS by default, and current Chrome and Firefox offer it for HTTPS /
   WebSocket. Check your reverse proxy and load balancer too.
   This protects the signaling's confidentiality only; it does not make the
   server's authentication post-quantum.
3. **Know the limit of a long-lived HTTPS certificate on the signaling
   server.** Its ECDSA / RSA key authenticates every signaling connection, so
   breaking it once lets an attacker replace `a=fingerprint` values. Where
   that matters, keep the certificate short-lived and rotate its key, protect
   the key (e.g. in an HSM), authenticate peers end to end in your
   application, and plan to move to post-quantum (ML-DSA) certificates when
   your clients support them.
4. **Authenticate peers at the signaling layer before starting ICE**, and
   never send ICE credentials to an unauthenticated peer.
5. **Use DTLS 1.3 with the hybrid group** ([Configure werift](#configure-werift))
   and record `warpTlsGroup`, so you can see how many connections are still
   classical.
6. **Use the strict policy between servers you control** (werift ↔ werift,
   SFU cascading, server-to-server media).
7. **Use TURN over TLS (`turns:`) on Node.js 24** to get the same hybrid key
   exchange for TURN. A TURN operator is on the media path, so choose one you
   trust.

## Browser support

| | Chrome / Chromium | Firefox |
| --- | --- | --- |
| DTLS 1.3 in WebRTC | Default since 149 | Default since 127 |
| X25519MLKEM768 with werift `"hybrid-preferred"` | Yes, in both DTLS roles | Yes when werift is the DTLS server; X25519 when Firefox is the DTLS server (use `"hybrid-required"` there) |
| Post-quantum signatures (ML-DSA) in WebRTC | No | No |

## Roadmap

Planned or under consideration (not available by default):

- **Hybrid key exchange by default** when the runtime supports it.
- **Post-quantum peer authentication.** Two methods exist as an
  **experimental** option for werift ↔ werift connections: ML-DSA-44
  certificates, and a key encapsulation in the SDP (`dtls.experimentalPeerAuthentication`).
  No browser supports them and they can change in any release, so do not rely
  on them in production. See the
  [comparison report](./post-quantum-peer-authentication.md).
- **Retiring DTLS 1.2** as browsers move to DTLS 1.3.

## Further reading

- "Hybrid post-quantum key exchange" in `packages/webrtc/README.md`, and
  `packages/dtls/README.md` for `werift-dtls`
- RFC 10024 (X25519MLKEM768), FIPS 203 (ML-KEM), FIPS 204 (ML-DSA),
  RFC 8827 (WebRTC security architecture)
