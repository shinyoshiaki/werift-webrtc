# Post-quantum peer authentication: comparison of two experiments

[日本語版](./post-quantum-peer-authentication.ja.md)

This report compares two ways to replace the ECDSA / RSA peer authentication
of WebRTC, both available in werift as **experimental** modes of
`dtls.experimentalPeerAuthentication`. For what to configure in production, read the
[post-quantum migration guide](./post-quantum.md) instead.

> Neither method is adopted by a W3C or IETF working group for WebRTC, and no
> browser supports either one. werift's defaults do not change. The option, the
> certificates and the SDP lines may change or disappear in any release.

## Recommendation

**Continue with A2 (unsigned certificate + ML-DSA-44); keep B as a prototype.**

- A2 changes only the certificate and the signature. The SDP, the
  `a=fingerprint` check, renegotiation, ICE restart, BUNDLE and SRTP keying
  stay as they are, and it already interoperates with BoringSSL's DTLS stack.
- Its cost is about 7 KB more DTLS handshake than ECDSA. Without loss that
  added no measurable delay; with 5% packet loss, the first media came about
  45 ms later in the median and 400 ms later at the 90th percentile.
- A1 (self-signed) has no advantage over A2 between WebRTC peers: 5 KB more on
  the wire and a second signature that nobody verifies. It helps only with a
  peer that insists on a verifiable self-signature.
- B is the faster and smaller design (media one round trip earlier, 1.5 KB or
  less in each direction), but its draft is still an outline. Until its wire
  format is fixed, no second implementation can exist to test against.

None of them should become a default before a browser ships it.

## The methods

| | Option value | Peer authentication | SRTP keys |
| --- | --- | --- | --- |
| Baseline | (none) | ECDSA P-256 certificate, `a=fingerprint` | DTLS exporter |
| A1 | `"ml-dsa-44"` | ML-DSA-44, self-signed certificate (RFC 9881), `a=fingerprint` | DTLS exporter |
| A2 | `"ml-dsa-44-unsigned"` | ML-DSA-44, unsigned certificate (RFC 9925), `a=fingerprint` | DTLS exporter |
| B | `"sdp-hpke-required"`, `"sdp-hpke-preferred"` | DTLS 1.3 external PSK from an HPKE exchange (ML-KEM-768 + X25519) in the offer / answer | HPKE exporter, before DTLS |

All of them were measured with the X25519MLKEM768 DTLS key exchange. B is also
listed as **B′** with a plain X25519 DTLS key exchange, which is what its draft
suggests: the PSK already carries the post-quantum secret.

## Measurements

`benchmark/pq-peer-auth.ts` (`cd benchmark && npm run pq-peer-auth`), two
werift peers in one process on Node.js 24.24.0 / OpenSSL 3.5.10, Ryzen 7 9700X,
2026-12-23. A UDP relay adds the delay and the loss to STUN, DTLS and SRTP
alike; the offer and the answer take the same one-way delay. DTLS datagrams
are at most 1200 bytes. Times start before `createOffer()` and include
key generation. Values are the median, with the 10th–90th percentile in
parentheses.

### Time to media and DataChannel

One-way delay 50 ms, no loss, 60 runs:

| Method | First media at offerer, ms | First media at answerer, ms | DataChannel open on both sides, ms |
| --- | --- | --- | --- |
| Baseline | 315 (309–326) | 367 (359–379) | 618 (610–632) |
| A1 | 313 (310–320) | 364 (361–372) | 615 (611–624) |
| A2 | 312 (309–323) | 364 (362–374) | 615 (612–627) |
| B | 209 (206–216) | 260 (257–268) | 614 (609–624) |
| B′ | 208 (206–215) | 260 (257–268) | 615 (610–624) |

One-way delay 50 ms, 5% loss, 100 runs:

| Method | First media at offerer, ms | First media at answerer, ms | DataChannel open on both sides, ms | ICE to DTLS connected, ms | Records sent again |
| --- | --- | --- | --- | --- | --- |
| Baseline | 322 (311–718) | 374 (363–772) | 668 (615–4017) | 107 (104–507) | 0 (0–7) |
| A1 | 469 (314–1127) | 515 (366–1176) | 1023 (620–4035) | 160 (106–913) | 2 (0–20) |
| A2 | 365 (312–1114) | 417 (364–1169) | 1016 (616–4017) | 138 (105–908) | 0 (0–14) |
| B | 211 (207–260) | 261 (258–310) | 667 (613–3665) | 104 (102–504) | 0 (0–2) |
| B′ | 211 (207–259) | 261 (257–307) | 658 (611–3622) | 104 (102–502) | 0 (0–1) |

Loopback, 60 runs:

| Method | First media at offerer, ms | First media at answerer, ms | DataChannel open on both sides, ms | ICE to DTLS connected, ms | CPU of the process, ms |
| --- | --- | --- | --- | --- | --- |
| Baseline | 57 (33–62) | 58 (34–62) | 57 (32–58) | 2 (2–3) | 9.0 (6.6–23.8) |
| A1 | 62 (32–63) | 62 (32–64) | 59 (31–62) | 4 (3–5) | 11.7 (9.1–17.9) |
| A2 | 59 (32–62) | 61 (32–63) | 58 (29–60) | 4 (3–5) | 10.3 (8.3–18.5) |
| B | 57 (54–59) | 57 (54–59) | 55 (54–57) | 2 (1–2) | 7.6 (6.1–12.0) |
| B′ | 57 (56–58) | 57 (55–58) | 55 (54–56) | 1 (1–2) | 7.5 (5.6–10.2) |

How to read them:

- **B delivers media one round trip (100 ms) earlier**, and loss of a DTLS
  datagram no longer delays media. SRTP was flowing before DTLS completed in
  every run with a delay (160 of 160); on loopback the two finish almost
  together. An integration test also checks it with DTLS blocked completely.
- **B does not open DataChannels earlier.** They still wait for the DTLS
  handshake, which takes the same number of round trips.
- **A costs nothing measurable without loss**: the larger flights are sent back
  to back. With loss, 7–9 datagrams per direction are more likely to lose one,
  and the flight then waits for the 400 ms retransmission timer.
- Loopback times are dominated by ICE timers; use the "ICE to DTLS connected"
  and CPU columns there. CPU includes both peers, the relay and the test media.
- The 3–4 s DataChannel values at the 90th percentile are SCTP's own initial
  retransmission timer (3 s) and hit every method.

### Bytes and datagrams

SDP is one audio-less offer / answer with one video m-line and one
DataChannel. The DTLS client is the answerer. "Records" are DTLS handshake
records; a message larger than one datagram is split over several.

| Method | Offer, bytes | Answer, bytes | Client flight 1 | Server flight | Client flight 2 | Records client / server |
| --- | --- | --- | --- | --- | --- | --- |
| Baseline | 1167 | 1165 | 1356 in 2 datagrams | 1897 in 2 | 605 in 1 | 5 / 6 |
| A1 | 1167 | 1165 | 1354 in 2 | 7905 in 9 | 6616 in 7 | 10 / 11 |
| A2 | 1167 | 1165 | 1354 in 2 | 5412 in 7 | 4123 in 5 | 8 / 9 |
| B | 2658 | 2485 | 1403 in 2 | 1332 in 3 | 66 in 1 | 3 / 4 |
| B′ | 2658 | 2485 | 196 in 1 | 219 in 2 | 66 in 1 | 2 / 3 |

Both peers send a certificate, so A1 adds about 12 KB and A2 about 7 KB to a
connection. B moves 1.5 KB into the offer and 1.3 KB into the answer.

### CPU time per operation

Median of 500 runs in µs, 10th–90th percentile in parentheses:

| Operation | Time | Used by, per peer |
| --- | --- | --- |
| ECDSA P-256 key and self-signed certificate | 76 (71–86) | Baseline |
| ML-DSA-44 key and self-signed certificate | 353 (230–759) | A1 |
| ML-DSA-44 key and unsigned certificate | 93 (90–100) | A2 |
| ECDSA P-256 sign / verify | 32 (31–48) / 49 (48–52) | Baseline |
| ML-DSA-44 sign / verify | 315 (196–673) / 81 (80–83) | A1, A2 |
| HPKE key pair | 58 (57–62) | B, offerer |
| HPKE encapsulate | 101 (97–122) | B, answerer |
| HPKE decapsulate | 72 (70–88) | B, offerer |
| DTLS key exchange X25519, both sides | 118 (117–122) | B′ |
| DTLS key exchange X25519MLKEM768, both sides | 204 (202–216) | all others |

ML-DSA signing repeats until a candidate is acceptable, hence its wide spread.
Per peer, authentication costs about 0.16 ms (baseline), 0.75 ms (A1), 0.49 ms
(A2) and 0.10–0.13 ms (B).

These are the costs of the methods. werift's ML-DSA modes also check the
runtime with `isMlDsa44Supported()`, which generates a key pair (about 0.1 ms)
each time a configuration is validated and a DTLS socket is created. The
connection times and process CPU above include that check, and one more key
pair per certificate that werift no longer generates.

## Compatibility

| Peer | Baseline | A1 / A2 | B |
| --- | --- | --- | --- |
| werift | Yes | Yes | Yes |
| Chromium 159 | Yes | **Unsupported**: the DTLS handshake fails | **Unsupported**: `required` is refused in the offer / answer; `preferred` connects with the certificate |
| Firefox 159 | Yes | **Unsupported**: the DTLS handshake fails | **Unsupported**: same as Chromium |
| BoringSSL (`a204be27`), DTLS only | Yes | Yes, mutual authentication in both roles, once the application enables ML-DSA verification (it is not in BoringSSL's default list) | **Unsupported**: BoringSSL has only the RFC 9258 PSK importer; the draft uses a plain external PSK |
| Pion | Yes | **Unsupported** (expected, not tested) | **Unsupported** (expected, not tested) |

An experimental mode never ends with ECDSA or DTLS-SRTP, except for
`"sdp-hpke-preferred"`, whose purpose is that fallback. These cases are tested:

| Case | Result | Test |
| --- | --- | --- |
| DTLS 1.2 also enabled, ECDSA certificate configured, runtime without ML-DSA / ML-KEM | The constructor and `setConfiguration()` throw | `packages/webrtc/tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts` |
| Peer has only an ECDSA / RSA certificate, or sends such a CertificateVerify | The handshake fails | `packages/webrtc/tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts`, `packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts` |
| Answer without `a=hpke:enc` in `required` mode | `setRemoteDescription()` rejects | `packages/webrtc/tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts` |
| PSK binder does not match (public key or encapsulated secret changed on the way) | The handshake fails, SRTP stops | `packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts`, `packages/dtls/tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts` |
| `a=hpke` lines removed from an HPKE answer in `preferred` mode | `setRemoteDescription()` rejects: that answer has no fingerprint | `packages/webrtc/tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts` |
| Every mode against Chromium and Firefox | As in the table above | `e2e/tests/datachannel/peerAuthentication.test.ts` |

`warpPeerAuthentication` in the transport stats reports what was used.

## What each method changes

| | A1 / A2 | B |
| --- | --- | --- |
| SDP | Nothing | New `a=hpke` lines; no `a=fingerprint` in the answer and in later descriptions; about 1.3–1.5 KB more in each of the first two |
| DTLS | `mldsa44` in `signature_algorithms` and CertificateVerify; new certificate types | External PSK (`pre_shared_key`, `psk_dhe_ke`, binders); no certificate messages; no `use_srtp` |
| SRTP | Nothing | Keys from HPKE instead of the DTLS exporter, installed when the answer is applied, before DTLS |
| WebRTC API | `RTCCertificate` with an ML-DSA key | No certificate or fingerprint to show; SRTP can run while the DTLS transport is `"connecting"` |

### Keys

| | A1 / A2 | B |
| --- | --- | --- |
| Generated | One ML-DSA key pair per connection | One KEM key pair per exchange, with its first offer |
| Kept | The private key for the life of the connection | The KEM private key until the first valid `a=hpke:enc` is opened; the PSK until DTLS authenticates; the SRTP keys until the transport closes |
| Destroyed | With the connection | Overwritten at each of these points, and all of them on `close()`. The JavaScript runtime may still hold copies |
| Renegotiation | Unchanged (`a=fingerprint` repeated) | `a=hpke:existing`; new keys are rejected while the keyed transport is in use |
| ICE restart | Same DTLS association and keys | Same; SRTP moves to the new path also while DTLS is still connecting |
| Forward secrecy | Of the DTLS key exchange, for everything | DataChannels: of the DTLS key exchange as well. SRTP: only as long as the KEM private key was erased |

### Trust in signaling

All methods, the baseline included, trust the offer and the answer: whoever can
**change** them can replace the fingerprint or the public key and sit in the
middle. Reading them is harmless for the keys in every method, B included,
because only a public key and an encapsulated secret are visible.

Two differences remain:

- In A the peer also proves possession of its private key in the handshake. In
  B, everything (media included) rests on the one exchange in signaling.
- `"sdp-hpke-preferred"` can be downgraded by an attacker who removes
  `a=hpke` from the offer. That attacker could replace the fingerprint too, so
  it gains nothing new against a modified SDP, but the connection silently
  loses its post-quantum authentication. Use `"sdp-hpke-required"`, or check
  `warpPeerAuthentication`.

As the [migration guide](./post-quantum.md#what-werift-protects) explains, the
signaling server itself still authenticates with a classical HTTPS
certificate. No method here changes that.

## Pros and cons

| | Pros | Cons |
| --- | --- | --- |
| A1 | Smallest change of the trust model; accepted by code that verifies the self-signature | Largest handshake; a signature nobody needs |
| A2 | As A1, with 5 KB less per connection and cheaper certificates | About 7 KB more than ECDSA, felt under loss; RFC 9925 support is needed wherever certificates are parsed |
| B | Media one round trip earlier; smallest handshake; lowest CPU; no certificates | New SDP, DTLS PSK and SRTP paths; larger SDP; media keys depend on one KEM key; no interoperable peer; draft undecided on many points |

## Open points and provisional decisions

Nothing below is settled by a standard for WebRTC. The code marks the
decisions as provisional.

**A**

- *Accepting RFC 9925 certificates.* The RFC forbids path validation from
  accepting them. werift, like WebRTC in general, never validates a path but
  compares the fingerprint, so it accepts them only in the ML-DSA modes. No
  WebRTC specification says so yet (W3C webrtc-extensions #207 discusses it).
  The issuer is a copy of the subject.
- *Code point.* `mldsa44` = `0x0904` comes from draft-ietf-tls-mldsa and could
  still change.
- *Negotiation.* The SDP does not announce ML-DSA, so a peer without it fails
  in the handshake. A deployment next to browsers needs an announcement, or a
  second certificate chosen by `signature_algorithms`.

**B** (draft-lennox-avtcore-sdp-hpke, an outline without a version)

- *Encoding of `info` and the exporter contexts*: every part with a 32-bit
  length prefix, starting with `sdp-hpke info`, `sdp-hpke srtp` or
  `sdp-hpke dtls psk`. `info` contains every offered `hpke:pk` value and the
  chosen tag. It does not bind the ICE credentials or other parts of the SDP.
- *Names*: `MLKEM768-X25519` (KEM `0x647a` of draft-ietf-hpke-pq) and
  `HKDF-SHA256`; one KEM and one KDF only; session-level lines.
- *`a=hpke:srtp`* is in the first offer and answer even without media, so media
  can be added later with the same exchange. A description with RTP media but
  no usable profile is rejected. The offered list is bound only into the SRTP
  exporter context, as the draft describes it: if signaling removes one profile
  from the list, DTLS still connects, but the SRTP keys differ and media stays
  silent. Changing the profile the answer chose has the same effect.
- *BUNDLE and re-adding media*: one transport only (`bundlePolicy:
  "max-bundle"`). The draft does not say how to avoid reusing SRTP keys when
  all media is removed and added again. werift keeps the same SRTP session,
  with its packet counters, for the life of the transport. The exchange ends
  with the first answer that accepts no m-line. Both peers see that answer, so
  they agree also when one of them added media before or during that
  negotiation. The next offer carries a new `a=hpke:pk` for a new transport;
  the old keys are never moved to it. This exchange never falls back to a
  certificate, also in `"sdp-hpke-preferred"`.
- *SRTP before the answer or before the DTLS transport starts* is held in the
  same bounded queue as early WARP media, and delivered in order once the keys
  are there. When `"sdp-hpke-preferred"` falls back to the certificate, the
  queue is dropped as DTLS starts, unless `warp.earlyMediaPolicy` is `"buffer"`.
- *Limits*: an SDP with more than 16 `a=hpke` lines, or a value longer than
  4096 characters, is rejected in the SDP HPKE modes. The other modes ignore
  these lines.
- *An answer that is lost or cannot be opened*: the answerer already uses its
  keys, the offerer has none, and there is no re-keying. Later offers between
  the two are rejected; create a new `RTCPeerConnection`.
- *Changing `experimentalPeerAuthentication`* with `setConfiguration()` works until a DTLS
  transport exists, but not while an offer is pending: that offer carries the
  keys or certificate of the current mode.
- *DTLS fails while SRTP runs*: the transport becomes `"failed"` and SRTP
  stops.
- *Not supported*: a new key exchange on an existing transport, `pranswer`,
  forking, SPED, early data, DTLS 1.2, the RFC 9258 PSK importer.
- *Media-only sessions* still run DTLS, although the draft would not need it.
