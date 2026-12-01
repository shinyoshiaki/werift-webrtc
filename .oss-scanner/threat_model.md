# werift security threat model

werift is a TypeScript implementation of WebRTC for Node.js, including DTLS, ICE/STUN/TURN, SRTP/SRTCP, RTP/RTCP, SCTP and the peer connection stack. It is used as a library by server-side real-time communication applications. Audit first-party code in packages/, including the ICE server implementation, rather than merely reporting dependency CVEs.

## Trust boundaries

- Remote peers and unauthenticated network packets are untrusted, including malformed, truncated, oversized, reordered, duplicated and fragmented messages.
- SDP and ICE candidates supplied by an application on behalf of a remote peer are untrusted. Assume signaling integrity only when evaluating the guarantees that WebRTC explicitly delegates to signaling; distinguish an authenticated fingerprint from proof of possession of the peer's key.
- An on-path network adversary or relay may observe, drop, replay, reorder and modify traffic. It must not be able to impersonate a peer with an authenticated certificate fingerprint, bypass integrity protection, or decrypt protected media without the relevant keys.
- A malicious authenticated peer can send arbitrary protocol input. Its authentication does not imply that its input is safe, or that it should affect other sessions or tenants.
- Local configuration, application code and intentionally exposed administrative interfaces are trusted unless the library promises otherwise. Do not assume that an application exposes its signaling or administrative APIs to arbitrary users.

## Priority areas

Review DTLS 1.2 and 1.3 authentication, transcript and key handling, record parsing, replay protection, downgrade and state transitions; ICE/STUN/TURN message validation, authentication, allocation and permission boundaries; SRTP/SRTCP integrity, key derivation and replay handling; RTP/RTCP parsing and packetization; SCTP reassembly, stream state, retransmission and resource limits; and PeerConnection lifecycle and cross-session isolation. Include reachable memory/CPU/resource exhaustion, uncaught exceptions and event-loop stalls from adversarial input. Check protocol parsing boundaries and cryptographic verification against applicable standards and actual callers.

## Severity

- Critical: remotely reachable compromise with exceptional impact, e.g. code execution or broad compromise of independent sessions.
- High: demonstrated peer impersonation, authentication/integrity bypass, disclosure of protected communications or keys, or reliable major service-wide denial of service.
- Medium: materially exploitable limited denial of service, bounded disclosure or integrity impact, or security issues requiring substantial additional preconditions.
- Low: narrowly scoped but real security impact. Do not report speculative hardening, expected protocol behavior, or ordinary bugs without a credible security impact.

Adjust severity to concrete prerequisites, attacker capabilities, deployment assumptions and blast radius. Explain whether impact is confined to the attacker's own connection.

## Audit environment

The checkout is at /src. Node.js 24 and npm workspace dependencies are installed; npm run build compiles the project. Use package-local Vitest tests and minimal local peer fixtures; use loopback sockets where needed. Browser E2E dependencies are prepared separately in e2e/. The scanner is offline after image construction: do not require external services, fresh npm downloads, or external interoperability fixtures. Optional upstream submodule and native interop harnesses are not prebuilt by this image. Prefer reproducible local tests of the first-party implementation.

Out of scope: theoretical dependency-only findings without demonstrated first-party impact, production third-party targets, application-specific authorization outside the library contract, and test/example-only behavior unless it affects real library consumers.
