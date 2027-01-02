# werift

werift (**We**b**R**TC **I**mplementation **f**or **T**ypeScript) is a WebRTC implementation for Node.js written in TypeScript with a browser-compatible WebRTC API.

For the project overview, current features, examples, architecture, and interoperability information, see the [repository README](../../README.md).

## Install

```sh
npm install werift
```

## Browser-compatible WebRTC API

werift is designed so application code can use the familiar browser WebRTC model in Node.js: `RTCPeerConnection`, tracks and transceivers, `RTCDataChannel`, standard events, ICE configuration, offer/answer negotiation, and `getStats()`.

A small number of intentional or known edge-case differences remain for backward compatibility or unsupported legacy APIs. See [Browser API compatibility](../../docs/browser-api-compatibility.md) for those differences and the WPT strategy used to track exact browser behavior.

## Codecs (`use...`) and media sources/sinks

The `useH264()`, `useVP8()`, `useVP9()`, `useAV1()`, `useAV1X()`, `useOPUS()`, `usePCMU()`, `usePCMA()` and `useG722()` helpers create codec declarations for `PeerConfig.codecs`. Each accepts an options object (see `UseCodecOptions`).

- `direction` defaults to `"all"`: the codec can be used for both sending and receiving.
- `"sendonly"` limits the declaration to transceivers that can send; `"recvonly"` limits it to transceivers that can receive. `"sendrecv"` is the same as both directions. The transceiver's own `direction` still applies.

```ts
import { RTCPeerConnection, useH264, useVP8, useOPUS } from "werift";

const pc = new RTCPeerConnection({
  codecs: {
    audio: [useOPUS()],
    video: [
      useVP8(), // send and receive (default)
      useH264({ direction: "recvonly" }), // receive only
    ],
  },
});
```

`use...()` only declares negotiation and RTP packetization/depacketization capability. The core `RTCPeerConnection` does not capture, encode, decode, or render raw audio/video. To actually send or receive a declared codec, prepare a media source or sink for that direction:

- **Sending**: provide an encoder or other media pipeline that writes RTP packets of that codec into a `MediaStreamTrack` (`writeRtp()`), or use a built-in nonstandard Player source such as `createRemoteMediaPlayer` (`werift/nonstandard`) or the polyfill's `createMp4WebmRegister` for MP4/WebM files (H264, VP8, VP9, AV1, Opus).
- **Receiving**: consume `MediaStreamTrack.onReceiveRtp` with your decoder, or use the built-in nonstandard `MediaRecorder` (`werift/nonstandard`) as a sink: WebM supports VP8, VP9, H264, and AV1/AV1X video plus Opus audio; Ogg supports Opus audio.
- Codecs those helpers do not support (for example PCMU, PCMA, and G722) need your own encoder/decoder or media pipeline for the direction you enable.

Without such an encoder/decoder or Player/Recorder, negotiation and SDP can still succeed, but no encoded media flows for that codec.

## DTLS 1.3 opt-in

Default `new RTCPeerConnection()` still uses DTLS 1.2 only. DTLS 1.3 is an explicit opt-in via `dtls.protocolVersions`. SPED (DTLS handshake in ICE Binding) is a separate opt-in via `sped: true` (default false) and requires DTLS 1.3; the constructor and `setConfiguration()` reject `sped: true` without it.

On the ICE-selected path, DTLS 1.3 omits the HelloRetryRequest cookie exchange by default so the handshake does not pay an extra RTT. Set `dtls.helloRetryRequest: true` only when you want a cookie-bearing HRR. Group-only HRR for `key_share` correction is unrelated and may still be sent.

```ts
import { DtlsVersion, RTCPeerConnection } from "werift";

// DTLS 1.3 only
const dtls13 = new RTCPeerConnection({
  dtls: { protocolVersions: [DtlsVersion.V1_3] },
});

// DTLS 1.3 preferred, DTLS 1.2 fallback
const dual = new RTCPeerConnection({
  dtls: {
    protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
  },
});

// Cookie HRR (adds 1 RTT; not the WebRTC default)
const cookieHrr = new RTCPeerConnection({
  dtls: {
    protocolVersions: [DtlsVersion.V1_3],
    helloRetryRequest: true,
  },
});
```

`getStats()` transport `tlsVersion` is `"DTLS 1.2"` or `"DTLS 1.3"`. Successful DTLS 1.3 reports `dtlsCipher` `"TLS_AES_128_GCM_SHA256"`; DTLS 1.2 reports the IANA name of the negotiated suite, e.g. `"TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"`, or `"TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256"` with a peer that offers only ChaCha20-Poly1305 or with `dtls.cipherSuites` set to ChaCha20-Poly1305 only, which browsers then negotiate in either DTLS role (see "DTLS 1.2 cipher suites" in `packages/dtls/README.md`).

`dtls.cipherSuites` sets the DTLS 1.2 cipher suites and their order (default: AES-128-GCM, then ChaCha20-Poly1305, which browsers negotiate as AES-128-GCM). To use ChaCha20-Poly1305 with a browser, list only it:

```ts
import { CipherSuite, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  dtls: {
    cipherSuites: [
      CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256_52393,
      CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256_52392,
    ],
  },
});
```

A peer that offers none of them fails the DTLS handshake. Invalid entries (empty, unknown or repeated suites) make the constructor and `setConfiguration()` throw a `TypeError`, and the list cannot be changed after a DTLS transport is created. DTLS 1.3 is not affected.

### Hybrid post-quantum key exchange (DTLS 1.3, opt-in)

`dtls.keyExchange` selects the DTLS 1.3 key exchange. The default `"classic"` (same as omitting it) keeps X25519, then P-256. The hybrid group X25519MLKEM768 (ML-KEM-768 combined with X25519, TLS NamedGroup `0x11EC`) is opt-in:

- `"hybrid-preferred"`: X25519MLKEM768 first, then X25519 and P-256. As the DTLS client werift sends only an X25519 key share in its first ClientHello by default, so a peer without hybrid support completes with X25519 without an extra round trip, and a server that prefers the hybrid group asks for it with a HelloRetryRequest. With `sped: true` and a remote description that advertises SPED, or with `dtls.hybridKeyShares: "hybrid-and-x25519"`, the first ClientHello carries both the X25519MLKEM768 and the X25519 share (details below).
- `"hybrid-required"`: X25519MLKEM768 only. A peer without hybrid support fails the handshake with `handshake_failure` (the DTLS transport and the connection become `"failed"`); it never falls back to ECDHE silently.

```ts
import { DtlsVersion, isX25519MLKEM768Supported, RTCPeerConnection } from "werift";

const pc = new RTCPeerConnection({
  dtls: {
    protocolVersions: [DtlsVersion.V1_3],
    keyExchange: isX25519MLKEM768Supported() ? "hybrid-preferred" : "classic",
  },
});
```

- Only the key exchange is post-quantum. It protects recorded traffic against later decryption (harvest-now-decrypt-later). Certificates, CertificateVerify signatures and the SDP `a=fingerprint` stay RSA / ECDSA, so authentication is not post-quantum. The threat model, a strict-policy example and what applications must do: [Post-quantum migration and security guide](../../docs/security/post-quantum.md) ([日本語](../../docs/security/post-quantum.ja.md)).
- The hybrid modes need DTLS 1.3 in `dtls.protocolVersions` (`[1.3]`, or `[1.3, 1.2]` for `"hybrid-preferred"`: a connection that falls back to DTLS 1.2 uses its usual ECDHE curves). `"hybrid-required"` with DTLS 1.2 in `protocolVersions` throws too, because a DTLS 1.2 peer would connect with ECDHE (depending on the DTLS role). They also need ML-KEM-768 in `node:crypto`: Node.js 24.7+ built with OpenSSL 3.5+ (not Node.js 22). Otherwise the constructor and `setConfiguration()` throw, and the configuration stays unchanged. `isX25519MLKEM768Supported()` checks the runtime. `keyExchange` cannot be changed after a DTLS transport is created.
- With `"hybrid-preferred"`, werift as DTLS client lists X25519MLKEM768 first but sends only an X25519 key share, so its first ClientHello fits one datagram (some servers refuse a fragmented first ClientHello). A server that prefers the hybrid group, werift or Chromium, asks for it with a HelloRetryRequest (one more round trip). A ClientHello with the hybrid share (about 1.5 KB: `"hybrid-required"`, or after that HelloRetryRequest) and the hybrid ServerHello (about 1.2 KB) do not fit one 1200-byte handshake datagram, so each is sent as several fragments. With `sped: true` and a remote description that advertises SPED (`a=ice-options` `sped`, or Chromium's `googspedv1` / `goog-sped-v1`), the first ClientHello carries both the hybrid and the X25519 share, so a server that prefers the hybrid group needs no HelloRetryRequest round trip (SPED peers take a fragmented ClientHello). Without that advertisement the single X25519 share stays, because a SPED attempt against a peer without SPED falls back to direct DTLS with the same first ClientHello. The fragments (and a HelloRetryRequest) ride the ICE Binding requests and responses only when the handshake actually runs over SPED (`warpSpedState` `"active"` in `getStats()`); after a fallback, or when ICE selects a relay / TURN pair (which SPED does not carry), they are sent as ordinary DTLS datagrams. In that relay case the two-share first ClientHello chosen for the SPED advertisement reaches the peer fragmented through TURN, in datagrams of at most 1200 bytes (checked with TURN over UDP, TCP and TLS in `tests/integrate/dtlsHybridKeyExchange.test.ts` "SPED peers on a relay-only path (TURN over %s) …").
- The transport stats report the negotiated group in `warpTlsGroup` as an IANA TLS Supported Groups name: `"X25519MLKEM768"`, `"x25519"` or `"secp256r1"` (for DTLS 1.2, the ECDHE curve). This field is werift-specific: webrtc-stats `RTCTransportStats` has no key exchange group member.
- `dtls.hybridKeyShares` chooses the first ClientHello's key shares of `"hybrid-preferred"` when werift is the DTLS client: `"auto"` (default) is the behavior above; `"hybrid-and-x25519"` always sends both the X25519MLKEM768 and the X25519 share, also without SPED. A server that prefers the hybrid group (werift, Chromium, Pion) then picks it without a HelloRetryRequest, and a classic server picks X25519 from the second share; the price is a first ClientHello of about 1.5 KB in two datagrams, which servers that refuse a fragmented first ClientHello (wolfSSL by default) do not accept. With DTLS 1.2 in `protocolVersions`, a DTLS 1.2 cookie server receives the resent dual-stack ClientHello as one datagram above the MTU. Other `keyExchange` values throw with `"hybrid-and-x25519"`, and it cannot be changed after a DTLS transport is created (`tests/integrate/dtlsHybridKeyExchange.test.ts` "hybridKeyShares %s without SPED …").

```ts
const pc = new RTCPeerConnection({
  dtls: {
    protocolVersions: [DtlsVersion.V1_3],
    keyExchange: "hybrid-preferred",
    hybridKeyShares: "hybrid-and-x25519",
  },
});
```

- Browsers: Chrome 149+ offers X25519MLKEM768 by default in WebRTC DTLS 1.3, and Firefox lists it. Browser E2E (`e2e/tests/dtls/hybridKeyExchange.test.ts`, `e2e/tests/datachannel/hybridKeyExchange.test.ts`) checks that `"hybrid-preferred"` and `"hybrid-required"` with `[1.3]` negotiate it against Chromium 159 and Chrome 158 with werift as DTLS client and as DTLS server, and against Firefox 159 with werift as DTLS server. With Firefox as DTLS server (werift answers Firefox's offer), `"hybrid-preferred"` ends with X25519 (Firefox 158+ uses the X25519 share the client sent and ranks X25519 first); `"hybrid-required"` gets X25519MLKEM768 there too.

### Post-quantum peer authentication (experimental)

> **Experimental**: the option, the wire format and the certificates may change in any release, which the `experimental` prefix marks. No browser supports these modes, and neither method is adopted by a W3C or IETF working group for WebRTC. Use them only between werift peers, to try them out.

`dtls.experimentalPeerAuthentication` replaces the ECDSA / RSA certificate check. The default (`"classic"`, same as omitting it) is unchanged.

| Value | Peer authentication | When the peer does not support it |
| --- | --- | --- |
| `"ml-dsa-44"` | ML-DSA-44 signature, self-signed certificate, `a=fingerprint` | The DTLS handshake fails |
| `"ml-dsa-44-unsigned"` | The same with a certificate without a signature (RFC 9925), about 2.4 KB smaller | The DTLS handshake fails |
| `"sdp-hpke-required"` | Key encapsulation in the offer / answer (`a=hpke`), which keys SRTP and a DTLS 1.3 PSK; no certificate | The description is rejected |
| `"sdp-hpke-preferred"` | The same | Continues with the certificate and `a=fingerprint` |

```ts
import { DtlsVersion, isMlDsa44Supported, RTCPeerConnection } from "werift";

if (!isMlDsa44Supported()) throw new Error("needs Node.js 24.7+ with OpenSSL 3.5+");

const pc = new RTCPeerConnection({
  bundlePolicy: "max-bundle", // needed by the sdp-hpke modes
  dtls: {
    protocolVersions: [DtlsVersion.V1_3], // DTLS 1.2 would fall back to ECDSA
    keyExchange: "hybrid-required",
    experimentalPeerAuthentication: "ml-dsa-44-unsigned",
  },
});
```

- A configuration that could end with ECDSA (DTLS 1.2 in `protocolVersions`, an ECDSA certificate, a runtime without ML-DSA or ML-KEM) throws from the constructor and `setConfiguration()`. Only `"sdp-hpke-preferred"` falls back.
- `RTCDtlsTransport.generateCertificate("ml-dsa-44")` (or `"ml-dsa-44-unsigned"`) creates a certificate for `certificates`.
- `warpPeerAuthentication` in the transport stats says how the peer was authenticated: `"mldsa44"`, `"psk"`, `"ecdsa_secp256r1_sha256"` or `"rsa_pss_rsae_sha256"`. It is `undefined` before that and with DTLS 1.2.
- Every mode trusts the signaling path, as `a=fingerprint` does: whoever can rewrite the offer / answer can impersonate the peer.
- Measurements, compatibility, limits and the open points of the drafts: [comparison of the methods](https://github.com/shinyoshiaki/werift-webrtc/blob/develop/docs/security/post-quantum-peer-authentication.md).

## DTLS early application-data limits

Application data that arrives before the peer is authenticated is held, never delivered, until authentication completes: DTLS 1.2 records that overtook the peer's Finished (delivered once it verified), DTLS 1.3 early records, and data waiting for the SDP fingerprint check. `dtls.maxEarlyAppDataRecords` / `dtls.maxEarlyAppDataBytes` set how much each DTLS transport holds (default 256 records / 256 KiB; data over the limit is dropped). Each value must be a positive integer or `EARLY_APP_DATA_UNLIMITED` (`Infinity`, no cap; the 2 s retention still applies). Another value (an explicit `null` included) throws from the constructor and `setConfiguration()`, which leave the configuration unchanged. The limits cannot be changed after a DTLS transport is created; passing the effective values again (an omitted limit is the default) is allowed.

```typescript
const pc = new RTCPeerConnection({
  dtls: { maxEarlyAppDataRecords: 512, maxEarlyAppDataBytes: 1024 * 1024 },
});
```

## SPED opt-in

`PeerConfig.sped` defaults to `false`: ICE completes, then DTLS starts. Set `sped: true` together with DTLS 1.3 so this PeerConnection embeds the DTLS 1.3 handshake in authenticated ICE Binding attributes (`0xC070` / `0xC071`). The `RTCPeerConnection` constructor and `setConfiguration()` throw synchronously (and leave the configuration unchanged) if `sped` is true and `dtls.protocolVersions` does not include `"1.3"`. Against a peer without SPED (no `0xC070` in its first authenticated Binding) the first DTLS flight is sent directly with the same bytes, never re-serialized. If `dtls.protocolVersions` also offers `"1.2"`, a dual-stack client's first ClientHello carries the DTLS 1.2 extensions, so a DTLS 1.2-only peer answers it and still connects over DTLS 1.2. SPED is not carried over relay / TURN: when ICE selects such a pair before the peer's SPED support is known, DTLS goes direct on that pair in the same way. `sped: true` cannot be combined with `dtls.helloRetryRequest: true` (SPED uses ICE-authenticated address validation, not a DTLS cookie); this is rejected the same way.

All ICE connections authenticate incoming Binding requests using their USERNAME and `MESSAGE-INTEGRITY` (or `MESSAGE-INTEGRITY-SHA256`); invalid requests are dropped without a response. With SPED enabled, an authenticated check carrying an older generation's ufrag is answered without touching the current checklist, and checks arriving before `connect()` are paired at once and held until it.

A `sped: true` PeerConnection advertises `a=ice-options:sped` in its offers and answers. draft-hancke-webrtc-sped-00 negotiates SPED in band, but Chromium (field trial `WebRTC-IceHandshakeDtls/Enabled/`) and Pion (pion/webrtc#3362) use SPED only when the offer advertises `sped`. werift has been checked against both with SPED on, in both offer directions (`e2e`: `npm run sped:ci`; `packages/webrtc`: `npm run test:pion-webrtc-sped`).

WARP early server traffic is separately and explicitly enabled with
`warp: { allowEarlyServerData: true }`. It requires both `sped: true` and DTLS
1.3; otherwise the constructor and `setConfiguration()` throw synchronously. Inbound application data and media remain hidden until the SDP
fingerprint matches. Pre-authentication encrypted media is dropped by default;
set `warp.earlyMediaPolicy` to `"buffer"` to retain up to 256 packets / 256 KiB
for at most two seconds.

`warp: { sendBeforeNomination: true }` (requires `sped: true`) lets this side
send application data and media as soon as its DTLS handshake is done (the
DTLS client right after its Finished) and the peer is authenticated, on a
valid candidate pair (its own connectivity check succeeded) instead of waiting
for ICE nomination and consent (RFC 8445 §12.1, SPED draft-00 §3.1.2.2). It
applies only until ICE has a selected pair, never during an ICE restart, and
never on relay pairs. A peer that drops data arriving before its own
nomination only loses it like any other packet (SCTP retransmits). Transport
stats report `warpPreNominationSendUsed` when it was used.

`close()` can interrupt the DTLS handshake with or without DataChannels.
Revoking early sending with `setConfiguration({ warp: {
allowEarlyServerData: false } })` cancels unfinished SCTP starts of the DTLS
server. A cancelled association stays closed even if an in-flight send
completes later; a retry uses a fresh association. Once COOKIE_ECHO or
COOKIE_ACK has been handed to DTLS the peer may already be established, so the
start is no longer cancelled: a send that fails afterwards counts as packet
loss and SCTP retransmits (immediately on cancel/revoke and when DTLS
connects) on the same association.

```ts
const pc = new RTCPeerConnection({
  sped: true,
  dtls: { protocolVersions: [DtlsVersion.V1_3] },
});
```

## Development setup

Initialize the pinned upstream WPT checkout before running the package-level WPT tooling:

```sh
git submodule update --init --recursive
```

Run the allowlisted upstream WPT subset and coverage from the repository root or from this package:

```sh
npm run wpt --workspace packages/webrtc
npm run wpt:coverage --workspace packages/webrtc
```

WPT reports use `v8-to-istanbul` directly to retain the V8 metrics used by the committed coverage baseline, independently of Vitest's AST-based coverage provider. Only observed TypeScript sources and source-mapped lines are measured.

`npm run wpt` runs every upstream `webrtc/` `.html` file, plus the `.window.js` / `.any.js` files that `wpt/allowlist.json` lists (run as the window-scope page wptserve generates, `tools/wpt-runner/jsTestLogic.ts`), and fails only on a regression against `wpt/baseline.json`: a baseline subtest that reports a lower status, or that a file which ran does not report (a whole-file timeout keeps the subtests that finished before it). The per-file timeouts are short, so a target whose regressions are all timeouts is rerun once, one at a time with 4x timeouts, and judged by the rerun (listed under "Rerun after timeout-only regressions"); a FAIL is never rerun. Every `RTCPeerConnection` is created with the browser-compatible configuration of [Compatibility options](#compatibility-options).

The baseline lists the subtests that passed in every one of repeated full runs, minus the targets `wpt/allowlist.json` keeps out of the gate (`enabled: false`, `baselineExclusions`). Refresh it from saved runs, then the coverage baseline:

```sh
# from packages/webrtc: save coverage/webrtc-wpt/results.json after each full run (10 runs recommended)
for i in $(seq 1 10); do npm run wpt; cp ../../coverage/webrtc-wpt/results.json /tmp/wpt-$i.json; done
npm run wpt:stable-baseline -- /tmp/wpt-*.json
WPT_UPDATE_COVERAGE_BASELINE=1 npm run wpt:coverage
```

## Trickle ICE: send the description before the servers answer

By default `setLocalDescription()` resolves once ICE gathering is done: the
local description then carries every TURN relay and the server-reflexive
candidates of the representative sockets (`iceGatheringCompletion:
"blocking"`, werift's own behavior). A slow or unreachable STUN / TURN
server therefore delays it by up to `iceStunGatherTimeout` /
`iceTurnConnectTimeout` (or a UDP TURN transaction timeout, about 6.4 s; see
[below](#networks-that-block-udp-the-turn-tcp-fallback) to
shorten it where UDP is blocked). With
`iceGatheringCompletion: "standard"` it behaves as W3C webrtc-pc and Trickle
ICE (RFC 8838) define and browsers do: it resolves as soon as the
description is applied and gathering started, without waiting for any
candidate, and every candidate trickles. `compatibility: "standard"` (and so
`werift/polyfill`) sets it unless `iceGatheringCompletion` is given:

```ts
const pc = new RTCPeerConnection({
  iceServers: [{ urls: "turn:turn.example.com", username, credential }],
  iceGatheringCompletion: "standard",
});
pc.onicecandidate = ({ candidate }) => {
  // host / srflx / relay candidates (with sdpMid, sdpMLineIndex and
  // usernameFragment), then null once, when every transport's gathering
  // is complete (iceGatheringState already reads "complete", or "new"
  // when a transport added meanwhile has not gathered yet), right after
  // icegatheringstatechange, as W3C orders them
  signaling.send({ candidate: candidate ?? null });
};

await pc.setLocalDescription(); // rejects on a validation error, as before
signaling.send({ description: pc.localDescription }); // no candidates yet
```

The credentials, fingerprint, m-lines and BUNDLE group of that description
are final; it carries the candidates gathered so far (none on a first offer
or answer), no `a=end-of-candidates`, and `iceGatheringState` is
`"gathering"`. Each trickled candidate is also added to
`pc.localDescription`, and `a=end-of-candidates` follows the last one of its
m-line's transport; with several transports the `null` still comes once,
after all of them (also when a `"blocking"` call, after a
`setConfiguration()` change, adds a transport that ends first). Server
failures arrive as `icecandidateerror` and `onIceGatheringError`, never as a
rejection. An answer starts the connectivity checks at once and candidates
that arrive later are paired as they come; `iceConnectionState` becomes
`"failed"` once every pair failed, neither side can add a candidate and the
grace for a late check from the peer (`iceIncomingCheckTimeout`, 30 s by
default, from the start of the checks) ended. The
timeouts are unchanged: a slow TURN server is still waited for, only not by
`setLocalDescription()`. The next operation (`setRemoteDescription()`,
`addIceCandidate()`, `createOffer()`) does not wait for it either.
`setConfiguration({ iceGatheringCompletion })` applies from the next
`setLocalDescription()`. `createAnswer()` still gathers a new BUNDLE owner
transport that a renegotiation needs before it returns.

A UDP candidate pair is checked every 200 ms, as in libwebrtc and pion/ice
(stretched to 20 ms × the pairs still being checked), and fails after 7.5 s
without an answer, instead of five sends in 1.55 s (details in
`packages/ice/README.md`). A check from the peer triggers the next check at
once, so a delayed answer or a late NAT opening costs no extra wait. The
werift extension `iceConnectivityCheckTiming` (`intervalMs`, `timeoutMs`)
overrides both values. TCP checks, consent,
backup probes, gathering and TURN allocation and refresh keep their deadlines.
With `iceNomination: "regular"`, losing all replies to three UDP nomination
transactions delays failure from about 4.65 s to 22.5 s after nomination
starts, even with default grace. A failed re-check of an accepted
provisional path takes about 7.5 s, and up to 15 s while the peer's checks
still arrive on it. Rediscovery of a restored alternative path
can take about 6 s longer if a pending connectivity check times out first.

A peer that cannot trickle is simplest with `"blocking"`. With
`"standard"` it waits until every transport of the description ended its
gathering and sends the complete description then. Each transport's
m-lines get `a=end-of-candidates` when it ends (with
`bundleCandidates: "compatible"` only the BUNDLE tag carries candidates),
so the description itself tells when it is complete:

```ts
/** Every BUNDLE tag and every m-line outside a BUNDLE group (not rejected) carries a=end-of-candidates. */
function gatheringEnded(sdp: string) {
  const groups = [...sdp.matchAll(/^a=group:BUNDLE (.*)$/gm)].map((group) =>
    group[1].trim().split(/\s+/),
  );
  const tags = new Set(groups.map((group) => group[0]));
  const bundled = new Set(groups.flat());
  return sdp
    .split(/^m=/m)
    .slice(1)
    .every((section) => {
      if (/^\S+ 0 /.test(section)) return true; // rejected m-line
      const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
      if (mid && bundled.has(mid) && !tags.has(mid)) return true;
      return /^a=end-of-candidates/m.test(section);
    });
}

await pc.setLocalDescription();
while (!gatheringEnded(pc.localDescription!.sdp)) {
  await pc.onIceCandidate.asPromise(); // the end-of-candidates null comes last
}
signaling.send({ description: pc.localDescription }); // with a=end-of-candidates
```

This settles in every case: the first offer / answer and an ICE restart end
with the end-of-candidates `null`, a renegotiation that starts no gathering
resolves with a description that is already complete, and a renegotiated
offer that adds a new BUNDLE owner transport (an m-line moved out of the
BUNDLE group, or a new group) waits for that transport. Do not wait for the
`null` alone (a renegotiation that starts no gathering fires none) or for
`iceGatheringState` `"complete"`: the new BUNDLE owner gathers outside the
aggregate `iceGatheringState` until the answer, so the state stays
`"complete"` (without an `icegatheringstatechange`) while its candidates
still come.

`examples/ice/trickle/offer.ts` sends its offer at once and trickles every
candidate.
Its candidates can reach the peer before the offer is applied there (the
offer and the candidates travel as separate messages, and the peer may still
wait for `getUserMedia()`): the peer keeps every candidate that arrives
before its `setRemoteDescription(offer)` resolves and adds them then, as
`examples/ice/trickle/answer.html` does. A candidate it drops instead (one
`onmessage` for the offer, another for the candidates set up later) may be
the server-reflexive or relay candidate a NAT needs.

### Networks that block UDP: the TURN TCP fallback

A `turn:` URL without `?transport=tcp` allocates over UDP and falls back to
TCP on the same server. Where UDP is dropped without an answer it fails only
after about 6.4 seconds, so TCP starts while UDP is still running, 500 ms
after it. `iceTurnTcpFallbackDelayMs` changes that delay:

```ts
const pc = new RTCPeerConnection({
  iceServers: [{ urls: "turn:turn.example.com", username, credential }],
  iceTurnTcpFallbackDelayMs: 1000, // default: 500; false: only after UDP failed
});
```

- The value is the time in milliseconds from the start of the UDP allocation;
  `0` starts both at once, and UDP failing earlier starts TCP at once.
- UDP succeeding first gives the server's only relay candidate. When TCP
  succeeds first, its candidate is used at once and UDP goes on: a UDP relay
  that succeeds later is trickled with a higher priority, and the connection
  moves to it without an ICE restart.
- An authenticated allocation takes at least two round trips, so a delay below
  twice the round-trip time to the server makes a TCP allocation although UDP
  works; the default avoids it up to a round trip of about 240 ms. Raise the
  value for slower networks.
- `false` starts TCP only once UDP failed. Gathering (with
  `iceGatheringCompletion: "blocking"` also `setLocalDescription()`) then
  waits for that failure.
- After such a move the TURN server holds two allocations for the URL until the
  connection closes or restarts ICE. The TCP one stays as a failover backup.
- The connection stays on TCP when the controlling peer does not replace its
  selection (regular nomination) or a peer is ICE-lite.
- With `iceNomination: "regular"` the default is `false`: while werift is
  controlling it never moves a selection, so a TCP relay selected first would
  stay. (While controlled it follows the peer's nominations, and negotiated
  `iceRenomination` moves selections too, but neither is certain when gathering
  starts.) With a number the first allocation that
  succeeds is the only one.
- `iceGatheringState` becomes `complete`, and the end-of-candidates `null`
  comes, only once UDP succeeded or failed (about 6.4 seconds where it is
  blocked). `setLocalDescription()` with `iceGatheringCompletion: "blocking"`
  returns with the first relay and does not wait for that. An application that
  waits for `complete` before it sends its description still waits.
- The TURN server may keep the allocation of an attempt cancelled before its
  Allocate response was processed until its lifetime ends (600 seconds
  requested).
- Configuring the same server and credential with both `turn:host` and
  `turn:host?transport=tcp` is no substitute: the TCP relay comes early, but
  gathering still waits for UDP to fail. While TCP starts early (not with `false`, or
  undefined with `iceNomination: "regular"`), such a UDP URL has
  no fallback of its own (the TCP URL already allocates over TCP), and
  `icecandidateerror` reports 701 for it when UDP is blocked. The two are
  matched by the host as written, so a host name and its IP address count as
  different servers.
- `setConfiguration()` changes it for ICE transports created afterwards.

Relay candidates rank by the transport actually used to reach the TURN server,
UDP above TCP above TLS, whatever this option says (`?transport=tcp` and
`turns:` URLs).

## Diagnosing STUN / TURN failures

When a configured STUN or TURN server cannot be used while gathering (a wrong
TURN credential, a host name that does not resolve, UDP blocked, ...),
`RTCPeerConnection` fires `icecandidateerror` with an
`RTCPeerConnectionIceErrorEvent`, as browsers do:

```ts
pc.addEventListener("icecandidateerror", (event) => {
  // url: the configured URL (`turns:` gets `?transport=tcp` when it names no transport)
  // errorCode: the server's STUN error code (e.g. 401), or 701 when it was not reached
  console.warn(event.url, event.errorCode, event.errorText);
});
```

Gathering itself is not affected: the other servers still give their
candidates and end-of-candidates still comes. `errorText` is the
server's reason phrase with the credentials werift knows (TURN username and
password, realm, nonce) replaced by `***`. The built-in default STUN server (`iceUseDefaultStunServer`, used
when no STUN server is configured) is not part of the configuration; its
failure is reported with the synthesized URL `stun:stun.l.google.com:19302`.
`address` / `port` are the local host address that asked a STUN server, or
both `null` for a TURN server and with `iceTransportPolicy: "relay"`
(W3C: a null address has a null port). A
server's error response is reported at once; a 701 (not reached) is reported
once per URL when the gathering ends, only if no ICE transport of that
gathering reached the server.

`npm run wpt -- --update-baseline` records the PASS subtests of a single run.

## Fixed UDP port range

`icePortRange: [min, max]` (both included, `min < max`) limits the UDP ports of
the ICE sockets (and the passive TCP listeners of `iceUseTcp`). All ICE
transports share the range; without BUNDLE there is one per m-line.

```ts
const pc = new RTCPeerConnection({
  bundlePolicy: "disable", // audio, video and DataChannel: 3 ICE transports
  iceUseIpv6: false,
  icePortRange: [50000, 50005], // 2 IPv4 host addresses x 3 transports
});
```

Ports to reserve per ICE transport:

- one per host address (IPv4 and, with `iceUseIpv6`, IPv6),
- one for the IPv6 wildcard STUN socket, with `iceUseIpv6` and a STUN server
  given as an IPv6 address,
- one per TURN server reached over UDP,
- one for the IPv4 wildcard STUN socket, with `iceWildcardStunSocket: "always"`
  or when it is opened as a fallback (see below).

This is the safe size: sockets bound to different addresses can share a port
number, so fewer ports may do. The range is not reserved as a whole; when it
runs out, the sockets opened last lose their candidates.

`node:cluster` workers can use the same `icePortRange`: every socket takes a port
of its own, never one shared with another worker. The range must hold the ports of
all workers together; splitting it per worker is not necessary.

`iceWildcardStunSocket` selects what happens to the extra IPv4 socket werift
opens to query STUN from the wildcard address (Issue #940).

| `iceWildcardStunSocket` | with `icePortRange` | without `icePortRange` |
| --- | --- | --- |
| `"auto"` (default) | as `"fallback"` | as `"always"` |
| `"always"` | always opened next to the host sockets, as before v0.29.5 | the same |
| `"fallback"` | opened only when the IPv4 host sockets do not cover a path | the same |

As a fallback, the IPv4 host sockets query STUN, and the wildcard socket is
opened only when no IPv4 host socket is bound, or when the OS sends to the
STUN / TURN servers or to a remote candidate from an address without a host
socket. `"fallback"` without `icePortRange` saves one UDP socket per ICE
transport, with the limits below.

For the fallback, the route to the configured STUN / TURN servers is looked up at
every gathering, ICE restarts included (no packet is sent for it). If it leaves
through an interface werift does not gather, such as `veth*` / `vmnet*`, the
wildcard socket is opened and takes one port per ICE transport, so reserve that
port on such hosts. Host sockets kept by an ICE restart count as bound, for the
address they were bound to. If the route is unknown (no server name resolves, or
there is no route) the wildcard socket is not opened next to a bound host socket.

The route to each IPv4 UDP remote candidate is looked up too, until a pair is
selected. This covers a peer reached through another, not gathered interface
than the STUN / TURN servers (split routing), and takes the same extra port:

- A remote candidate known while gathering (werift answers, or restarts ICE with
  the peer's candidates known) opens the wildcard socket as usual, and its
  server-reflexive candidate is signaled.
- One that arrives later (werift offers) opens it for connectivity checks only.
  No candidate is signaled after the end of gathering; the peer learns the
  address from the checks.

What the fallback gives up, connectivity checks included:

- split routing when werift offers and the peer is behind a NAT that drops
  packets from addresses it has not sent to (port-restricted): the peer never
  learns the address of the late socket. An ICE restart
  (`createOffer({ iceRestart: true })`) after the failure keeps that socket and
  signals its candidate,
- split routing that no remote candidate shows (the peer's address is not among
  its candidates),
- a DNAT to a local address other than the host sockets',
- a retry after a failure: a host socket on the right route is not proof that it
  reaches the STUN server. When none does, werift reports `icecandidateerror`
  701 and does not open the wildcard socket afterwards, since that would exhaust
  the range again.

Use `"always"` (with a wider range) if you need those paths.

With split routing and a peer behind such a NAT, both the ICE restart and
`"always"` work only when the two paths leave through the same public address.
The server-reflexive address is learned on the path to the STUN server; if the
path to the peer goes through another NAT (a VPN with its own exit, for example),
the peer sees a different address and its NAT drops the checks. Configure a TURN
server for such hosts (over UDP it takes one port of the range).

The IPv6 wildcard socket does not depend on this option, because IPv6 host
sockets do not query STUN.

Like `icePortRange`, a value changed by `setConfiguration()` applies to the ICE
transports created afterwards; an existing one keeps its value across ICE
restarts.

## UDP socket buffer sizes

`iceUdpRecvBufferSize` / `iceUdpSendBufferSize` (werift extensions, in bytes)
request the OS receive / send buffer size (`SO_RCVBUF` / `SO_SNDBUF`) of the UDP
sockets one `RTCPeerConnection` opens. Both are optional and independent;
unset keeps the OS default.

```ts
const pc = new RTCPeerConnection({
  iceUdpRecvBufferSize: 4 * 1024 * 1024,
  iceUdpSendBufferSize: 1024 * 1024,
});
```

- **Sockets**: the ICE host sockets, the wildcard sockets of server-reflexive
  gathering and the TURN over UDP sockets. TCP / TLS (ICE-TCP, `turns:`, the TCP
  fallback of TURN) and sockets outside the ICE data path (mDNS, for example)
  are not affected.
- **Values**: an integer from 1 to 2147483647. Anything else makes the
  constructor and `setConfiguration()` throw a `RangeError` and leaves the
  configuration unchanged.
- **Not guaranteed**: Linux clamps the value to `net.core.rmem_max` /
  `net.core.wmem_max` (raise these sysctls to go beyond them), raises a very
  small one to its minimum, and reports twice the value it set
  (`getRecvBufferSize()` of Node.js, for example). macOS and BSD have other
  limits and may refuse a value. A refusal is logged (`DEBUG=werift*`) and the
  connection continues with the OS value.
- **Memory**: the size is per socket. One connection opens a socket per local
  address, wildcard family and TURN server, for each ICE transport.
- **`setConfiguration()`**: a new value applies to the ICE transports created
  afterwards. An existing transport keeps its sockets and values, also through
  an ICE restart. An explicit `undefined` does not unset a value.

## Where network interfaces cannot be enumerated

`os.networkInterfaces()` throws where enumerating the network interfaces is
not allowed (for example a systemd service with `RestrictAddressFamilies=`
that denies `AF_NETLINK`). werift keeps working there:

- Gathering goes on without enumerated host addresses. The explicit
  `iceInterfaceAddresses`, `iceAdditionalHostAddresses` (bound to the wildcard
  address, since none is known to be assigned locally), STUN and TURN can
  still give candidates; `iceGatheringState` still reaches `"complete"` and
  end-of-candidates still comes. `setLocalDescription()` is not rejected.
- Remote `.local` (mDNS) candidates are dropped instead of crashing the
  process: the mDNS socket is not opened, so the lookup fails at once.
- The failure is reported by `onIceGatheringError` (a werift extension, not
  W3C: there is no `on<event>` property or `addEventListener` type), once per
  ICE transport and reason. `icecandidateerror` stays for STUN / TURN server
  failures only.

```ts
import { IceGatheringErrorReason } from "werift";

pc.onIceGatheringError.subscribe(({ reason, errorText, cause, iceTransport }) => {
  // reason: "interface-enumeration-failed" | "no-candidates" | "gathering-failed"
  // (new reasons may be added: handle unknown values)
  if (reason === IceGatheringErrorReason.noCandidates) {
    console.warn("no local ICE candidate", iceTransport.id);
  }
  console.warn(reason, errorText, cause);
});
```

`no-candidates` is reported whenever a gathering ends without any local
candidate, whatever the cause. The ICE layer gives the same errors with their
generation (`Connection.onGatheringError` in `werift-ice`) and
`RTCIceTransport.onGatheringError` gives them per transport. The exported
helpers `nodeIpAddress()` / `getHostAddresses()` still throw the
`SystemError`; catch it if you call them.

## Rejected, stopped and reused m-lines

A remote offer can contain audio/video sections that the local `codecs` cannot handle. `setRemoteDescription()` still succeeds and the answer rejects only those sections with port 0 at the same position (Issue #705). For example, an audio-only peer can answer a browser offer that bundles video without adding VP8:

```ts
const pc = new RTCPeerConnection({
  codecs: { audio: [useOPUS()], video: [] },
});
await pc.setRemoteDescription(browserOffer); // audio + video in BUNDLE
await pc.setLocalDescription(await pc.createAnswer()); // video: m=video 0 ...
```

`mLineReuse` selects how inactive and stopped m-lines are written. It is fixed at construction time.

```ts
new RTCPeerConnection(); // mLineReuse: "standard" (default, as JSEP and browsers)
new RTCPeerConnection({ mLineReuse: "aggressive" }); // before v0.25.0: inactive also uses port 0
```

| `mLineReuse` | accepted `inactive` | rejected / stopped |
| --- | --- | --- |
| `"standard"` (default) | non-zero port | port 0 |
| `"aggressive"` | port 0 | port 0 |

The v0.27.0 name `"compatible"` (= `"standard"`) is still accepted (see [Compatibility options](#compatibility-options)).

With `"aggressive"`, the remote side (browsers included) treats an inactive port 0 m-line as rejected, so once it is negotiated the transceiver becomes `stopped` and cannot be resumed by setting `direction` back to `"sendrecv"`. Add a new transceiver instead; it reuses that position. This differs from older werift versions. Use the default `"standard"` if you need to pause and resume with `inactive`.

In `"standard"`, `inactive` m-lines are kept and not reused. To reuse an m-line position, release it explicitly: call `transceiver.stop()` on the side that owns the track (in the browser, after `pc.removeTrack(sender)`) and renegotiate. The m-line is negotiated as port 0 and both sides stop it, then the next `addTransceiver()` / `addTrack()` of the same kind (browser or werift) takes that position with a new MID, so the number of m-lines does not grow. Choose `"aggressive"` only when you cannot change the remote side to call `stop()`.

- Rejected (`transceiver.rejected`): no common codec or remote port 0. No sender/receiver pipeline, router registration, `ontrack` or TWCC is set up for it.
- Unsupported media type (an m-line other than `audio` / `video` / `application`, such as `m=text`, Issue #985): also answered with port 0 at the same position with its kind, proto and MID, but it has no transceiver, so nothing in `getTransceivers()` reports it. `remoteDescription` shows the received port. The next local offer repeats it with port 0.
- Stopped: `transceiver.stop()` releases media immediately and is negotiated as port 0 in the next local offer; `transceiver.stopped` becomes `true` when the answer is applied. An answerer that calls `stop()` answers `inactive` first and negotiates the stop in its own next offer.
- Reused: after the port 0 negotiation completes, `addTransceiver()` of the same kind takes that position with a new MID and a new transceiver, so the number of m-lines does not grow. Positions that are only stopping are not reused. The position of an unsupported media type is reused by either kind, after the stopped positions of the same kind; a DataChannel does not take it.
- `removeTrack(sender)` only detaches the track. `sender.replaceTrack(track)` plus `transceiver.direction = "sendrecv"` resumes sending on the same sender.

See [the design note](../../docs/design/705-media-rejection-and-removetrack.md) for BUNDLE, ICE candidate and rollback details.

`bundleCandidates` selects which m-lines of a BUNDLE group carry the local ICE candidates. It is fixed at construction time.

```ts
new RTCPeerConnection(); // bundleCandidates: "legacy" (default)
new RTCPeerConnection({ bundleCandidates: "compatible" }); // Chrome's shape: candidates on the BUNDLE tag only
```

| `bundleCandidates` | m-line that owns the transport (BUNDLE tag) | other m-lines on the same transport |
| --- | --- | --- |
| `"legacy"` (default) | candidates + `a=end-of-candidates` | the same candidates repeated |
| `"compatible"` | candidates + `a=end-of-candidates` | none (ICE / DTLS parameters only) |

With `"legacy"`, every m-line repeats its transport's `a=candidate` lines and `a=end-of-candidates`, so the SDP of a long BUNDLE session grows with "m-lines × candidates" at each renegotiation (Issue #269). `"compatible"` writes them as Chrome does: the candidates of a transport appear once, on the tag m-line of its BUNDLE group, in every offer, answer and pranswer (including the first answer and a first `max-bundle` offer), so the number of candidates in the SDP stays the number of the transport's candidates (RFC 8843 §7.1.3 / §7.3.1, RFC 8859). Every m-line keeps `a=ice-ufrag`, `a=ice-pwd`, `a=ice-options`, `a=fingerprint`, `a=setup` and `a=mid`, as Chrome does. A first `max-compat` / `balanced` offer, whose m-lines have their own transports, an m-line split out of BUNDLE and `bundlePolicy: "disable"` keep each transport's candidates on its m-line. A new BUNDLE tag (the old tag stopped) gets the candidates, and an ICE restart writes the new generation's candidates on the tag. Trickled candidates are unchanged. Unlike Chrome, werift still writes `a=end-of-candidates` (on the tag). Keep `"legacy"` if your application or SFU reads the candidates of every m-line.

`transceiverPairing` selects which local transceiver a remote offer's m-section is paired with when no transceiver has its MID yet (Issue #816). It is fixed at construction time.

```ts
new RTCPeerConnection(); // transceiverPairing: "byKind" (default, werift up to v0.27.0)
new RTCPeerConnection({ transceiverPairing: "standard" }); // RFC 8829 section 5.10, as browsers
```

| `transceiverPairing` | an unassociated transceiver of the same kind paired with the offer | glare (perfect negotiation) |
| --- | --- | --- |
| `"byKind"` (default) | any one of the same kind, whatever created it (the one at the same m-line index first) | the remote offer can take over your `addTransceiver()` transceiver, and its direction becomes the negotiated one (e.g. `"sendonly"` becomes `"sendrecv"`) |
| `"standard"` | only one `addTrack()` created (or a remote one `addTrack()` reused that a rollback kept), and only for a `sendrecv` / `recvonly` m-section (a `sendonly` / `inactive` one gets a new transceiver, RFC 8829 5.10). One `addTransceiver()` created is never paired, with or without a track, also after `replaceTrack()` or a later `addTrack()` reused it: the offer gets a new transceiver and the local one keeps its `direction` and `mid === null` until your next offer negotiates it (`negotiationneeded` fires after the answer). | the direction you gave `addTransceiver()` (e.g. `"sendonly"`) is kept |

Use `"standard"` for the perfect negotiation pattern and for code written for browsers. An answerer that calls `addTransceiver()` before `setRemoteDescription(offer)` and relies on the pairing changes as follows under `"standard"`:

- Send and receive on the offered m-line: use `pc.addTrack(track)` instead (it is paired under `"standard"` too), or, after `setRemoteDescription()`, set `direction` on the transceiver the offer created (`pc.getTransceivers()`, `ontrack` or `onRemoteTransceiverAdded`) and call `sender.replaceTrack(track)` on it.

```ts
pc.onRemoteTransceiverAdded.subscribe((transceiver) => {
  transceiver.direction = "sendrecv";
  transceiver.onTrack.subscribe((track) => transceiver.sender.replaceTrack(track));
});
await pc.setRemoteDescription(offer);
await pc.setLocalDescription(await pc.createAnswer());
```

- A receive-only transceiver with a fixed direction created before the offer: set `direction` on the transceiver the offer created instead.

These patterns work under both values.

## Compatibility options

Where werift's own behavior differs from the specifications and browsers, a constructor option selects it. Each one takes `"standard"`, the behavior the specifications (W3C WebRTC, JSEP, the RTP RFCs) define and browsers implement, and a value naming werift's own behavior, kept so existing werift applications keep working:

| Option | Default | werift's own value | `"standard"` | `setConfiguration()` | Old names still accepted |
| --- | --- | --- | --- | --- | --- |
| `certificateScope` | `"standard"` (up to v0.29.3: `"process"`) | `"process"`: one default DTLS certificate shared by the process | a certificate per `RTCPeerConnection` | fixed | `"peerConnection"` (= `"standard"`) |
| `mLineReuse` | `"standard"` | `"aggressive"`: an accepted `inactive` m-line uses port 0, so its position is reused | an accepted `inactive` m-line keeps its port | fixed | `"compatible"` (= `"standard"`) |
| `transceiverPairing` | `"byKind"` | `"byKind"`: a remote offer takes any unassociated transceiver of its kind | JSEP 5.10: only one `addTrack()` created | fixed | — |
| `keyFrameRequestRouting` | `"fallback"` | `"fallback"`: a PLI / FIR for an unknown SSRC falls back to the RTX owner or the only video sender of the transport it arrived on | not delivered (RFC 4585 / RFC 5104) | changeable | `"compatible"` (= `"fallback"`), `"strict"` (= `"standard"`) |
| `dataChannelBinaryType` | `"nodebuffer"` | `"nodebuffer"`: a new data channel delivers binary messages as Node.js `Buffer`s; `"arraybuffer"` / `"blob"` select those `binaryType` values | the W3C `binaryType` default, `"arraybuffer"` | changeable (channels created afterwards) | — |
| `iceGatheringCompletion` | `"blocking"` | `"blocking"`: `setLocalDescription()` resolves once ICE gathering is done, with every candidate in the description | W3C / Trickle ICE: it resolves once the description is applied and every candidate trickles (see [Trickle ICE](#trickle-ice-send-the-description-before-the-servers-answer)) | changeable (from the next `setLocalDescription()`) | — |

Any other value is a `TypeError`, and changing a fixed option is an `InvalidModificationError`. An old name is read as its current name (`getConfiguration()` returns the current name). `CompatibilityOptionValues` lists the values of every option.

`compatibility: "standard"` sets all of them to `"standard"` at once, and `compatibility` cannot be changed after construction. An option given explicitly always takes precedence over it: a value given in the same configuration (an old name included) is kept, and `setConfiguration()` handles the options as without `compatibility` (only `keyFrameRequestRouting`, `dataChannelBinaryType` and `iceGatheringCompletion` may change). An option given as `undefined` is filled with `"standard"`:

```ts
new RTCPeerConnection({ compatibility: "standard" }); // every option above is "standard"
new RTCPeerConnection({ compatibility: "standard", transceiverPairing: "byKind" }); // all but transceiverPairing
```

Two more defaults differ from a browser: the default `iceServers` is a public STUN server (`stun:stun.l.google.com:19302`, a browser's default is `[]`), and `iceUseDefaultStunServer: true` (default) also uses that server when `iceServers` has no STUN URL. `bundlePolicy: "balanced"` is read as `"max-compat"` (no browser-equivalent value). `werift/polyfill` creates its connections with `compatibility: "standard"` by default (its `peerConnectionConfig` and the constructor can set the options one by one). For other code written for browsers, create connections with:

```ts
new RTCPeerConnection({
  compatibility: "standard",
  iceServers: [], // or your own STUN / TURN servers
  iceUseDefaultStunServer: false,
});
```

The upstream WPT runner (`npm run wpt`) creates every `RTCPeerConnection` with this configuration (`tools/wpt-runner/browserConfig.ts`).

## Documentation

- [Website](https://shinyoshiaki.github.io/werift-webrtc/website/build/)
- [API Reference](https://shinyoshiaki.github.io/werift-webrtc/website/build/docs/api)
- [Examples](https://github.com/shinyoshiaki/werift-webrtc/tree/develop/examples)
- [Polyfill guide](../../docs/polyfill/README.md)
- [Browser API compatibility differences](../../docs/browser-api-compatibility.md) (intentional differences from W3C, such as accepting a modified local offer — SDP munging — as Chrome does)

## TWCC receive timing

The receiver rounds each arrival relative to the time reconstructed from the preceding feedback deltas. This keeps the error within half a 250 µs tick throughout the report, including reordered arrivals. When a receive time is further from the previous one than a delta can express (about 8.19 s), the report ends there and the next one starts with its own reference time.

## TWCC send-side bandwidth estimation

[TWCC](https://datatracker.ietf.org/doc/html/draft-holmer-rmcat-transport-wide-cc-extensions-01) provides transport-wide feedback; the **estimation algorithm is pluggable**.

| API | Role |
| --- | --- |
| `new RTCPeerConnection({ bandwidthEstimator })` | Per-sender default: `"lightweight"` (default), `"gcc"`, `false` / `"none"` (disabled), or `() => BandwidthEstimator` |
| `RTCRtpSender.senderBWE` | **Getter** for active `BandwidthEstimator`. Replace only via setter. |
| `RTCRtpSender.setBandwidthEstimator(impl)` | Swap algorithm instance on one sender (e.g. `new GccBandwidthEstimator()`) |
| **`sender.onAvailableBitrate`** | **bps**; fires only when the recommended bitrate **changes**. Survives estimator swap. The capacity of the path, e.g. to choose a simulcast layer. |
| **`sender.onTargetBitrate`** / `sender.targetBitrate` | **bps**; what an encoder should produce now: the estimate, lowered while the GCC send queue is long. Set the bitrate of an encoder from this. |
| `sender.getSendQueueStats()` / `sender.onSendQueueOverflow` | State of the GCC send queue, and its memory guard ([below](#gcc-send-queue)) |
| `sender.pacingBitrateBps` | Effective send rate including active GCC probe target. Lightweight / disabled do not pace. |
| `sender.onProbeClusterConfig` | Probe cluster targets (GCC fires; lightweight / disabled never do) |

GCC send-path hooks (`process`, `setRoundTripTime`, probe padding, pacing) live on `BandwidthEstimator`. `LightweightBandwidthEstimator` and `DisabledBandwidthEstimator` implement them as no-ops so `RTCRtpSender` does not import GCC. Transport-wide sequence is a monotonic counter on `RTCDtlsTransport` (`transportSequenceNumber` is the 16-bit wire view). `RTCDtlsTransport.sendRtp` still returns `Promise<number>`; use `sendRtpWithMeta` for ICE-enqueue time.

- Lightweight / disabled (the default) write RTP straight through, as before the abstraction: no send FIFO, no pacing, no padding.
- GCC uses a per-sender send FIFO that sends faster instead of dropping when it grows long ([below](#gcc-send-queue)). Probe padding yields to queued media.
- Padding is padding-only RTP on the **RTX** SSRC, so media sequence numbers are never shifted. Without negotiated RTX, no padding is sent and probes use media only (`GCC_KNOWN_DIFFERENCES`).
- Every estimator reads TWCC through `TwccFeedbackAdapter`. Each sent packet is counted as received at most once, including duplicate and reordered feedback.

```ts
import {
  GccBandwidthEstimator,
  type LightweightBandwidthEstimator,
} from "werift";

// Connection-wide default (each RTCRtpSender gets its own instance):
const pc = new RTCPeerConnection({
  bandwidthEstimator: "gcc",
  // bandwidthEstimator: false, // disable send-side BWE
  // bandwidthEstimator: () => new GccBandwidthEstimator(800_000),
});

// Recommended: sender-level event (survives setBandwidthEstimator).
sender.onTargetBitrate.subscribe((bps) => {
  // set the encoder bitrate (bps, change-only)
});
sender.onAvailableBitrate.subscribe((bps) => {
  // choose a simulcast layer (bps, change-only)
});

// Optional: switch one sender to Google Congestion Control.
sender.setBandwidthEstimator(new GccBandwidthEstimator());
// During probes (GCC only — lightweight / disabled are unpaced):
// - sender.pacingBitrateBps is raised to the probe target
// - RTCRtpSender paces with a token-bucket and injects RTX padding when media
//   alone cannot fill the probe cluster (see maybeInjectProbePadding)
sender.onProbeClusterConfig.subscribe((cfg) => {
  // optional: raise encoder toward cfg.targetBps for the cluster duration
});

// Lightweight-only (default estimator) congestion score:
const lightweight = sender.senderBWE as LightweightBandwidthEstimator;
lightweight.onCongestionScore.subscribe((score) => { /* … */ });
```

Until TWCC is negotiated and enough samples arrive, `availableBitrate` may stay `0`.
`MediaStreamTrack.onReceiveRtp` delivers wire packets by default, including padding-only RTP as `{ type: "padding" }`.  Packets of an unnegotiated payload type are dropped; set `deliverUnknownPayloadRtp: true` to receive them as `{ type: "unknownPayload" }` on the track the SSRC or RID already resolved (raw: no statistics, no NACK, no unmute). Set `filterProbePaddingOnReceiveRtp: true` only when a consumer needs GCC/SFU-style media-only sequence compaction.

**Scope notes (ticket constraints / known differences):**

- A late arrival can correct a missing status once within the last 256 reported transport sequence numbers. The receiver groups consecutive corrections and keeps the next regular report at its original position. The default lightweight estimator measures only packets reported in order, so corrections do not lower its estimate, also when the report of the loss did not arrive. GCC counts a corrected packet for loss and the acknowledged bitrate, not for probes or delay. The lightweight estimator of a werift sender without this change does not know corrections: its `availableBitrate` drops temporarily, to less than half of the real rate, whenever packets arrive late at an updated receiver (or a libwebrtc one). Update the sending side as well.
- Transport-wide sequence numbers, `ReceiverTWCC`, and TWCC RTCP delivery are **per DTLS transport**. Each `RTCRtpSender` still has its own `BandwidthEstimator`; feedback is fanned out and each estimator matches only its own `SentInfo`. Transport-level GCC/pacer allocation is a non-goal.
- `sender.senderBWE.onCongestion` / `onCongestionScore` remain a **one-release TypeScript compatibility surface**. They fire only on `LightweightBandwidthEstimator`; GCC/disabled expose no-op Events. Prefer `sender.senderBWE as LightweightBandwidthEstimator` or `isLightweightBandwidthEstimator`.
- GCC follows libwebrtc goog_cc as a reference, but does not aim for a 1:1 match. Tests check GCC behavior in a simulated bottleneck: it backs off under congestion and loss, ramps up with probes, and backs off when feedback stops. They do not pin libwebrtc's exact order of operations or boundary values. `GCC_KNOWN_DIFFERENCES` (`GccBandwidthEstimator.knownDifferences`) lists known gaps (no REMB, lightweight pacer, float/clock drift, etc.) for reference.
- Bottleneck simulations are **CI-excluded**: `cd packages/webrtc && npm run test:sim`, and `cd e2e && npm run test:sim` (Chrome). Run them before merging GCC/TWCC changes.

### GCC send queue

With GCC, each sender queues its RTP and writes it at the pacing rate (1.1 × the estimate, more while probing). The queue does not drop packets for their number or age, so a key frame larger than the rate arrives whole. Instead, it reacts in two steps (the lightweight / disabled estimators have no queue):

1. **The encoder is told first.** When the queue needs more than 300 ms to drain, `sender.onTargetBitrate` fires in the same turn with a lower value: the estimate minus what drains the excess in one second, at least half of the estimate. It falls again only by 10 % or more, and returns to the estimate when less than 100 ms is queued. `onAvailableBitrate`, the pacing rate and the retransmission budget do not change. While packets wait behind a write that takes longer than 300 ms, which happens when a TCP or TLS connection to a TURN server stops moving, it falls to 10 % of the estimate and stays there until the queue is short again.
2. **Then the queue is sent faster than the estimate**, just enough that packets wait at most `maxQueueTimeMs` on average. This can overload the path for as long as more is sent than the estimate, so make the encoder follow `onTargetBitrate`; then it should be rare and short. An application that cannot lower its input (for example an SFU that forwards it) should send less another way, such as switching to a lower layer.

```ts
const pc = new RTCPeerConnection({
  bandwidthEstimator: "gcc",
  sendQueue: { maxQueueTimeMs: 1000 }, // default 2000 for video; audio uses at most 200
});
sender.onTargetBitrate.subscribe((bps) => encoder.setBitrate(bps));
sender.onSendQueueOverflow.subscribe(({ packets, bytes }) => encoder.requestKeyFrame());
sender.getSendQueueStats(); // { packets, bytes, oldestWaitMs, drainMs, overflowPackets, overflowBytes }
```

- A shorter `maxQueueTimeMs` means less delay and more bursts over the estimate. It is also a `RTCRtpSenderOptions.sendQueue` option, and applies to senders created afterwards.
- `onSendQueueOverflow` is a memory guard (16 MiB for video, 1 MiB for audio): everything waiting is dropped at once. It needs writing to stall, or far more data than the path carries.
- **On ICE-TCP or TURN over TCP / TLS**, a connection that stops for seconds makes media late instead of lost, so following `onTargetBitrate` matters more. With TURN over TCP and a 1.2 Mbps stream on a 2 Mbps link that stopped for 3 / 8 seconds, the receiver had only video older than 1 second for about 4 / 10 seconds when the encoder follows `onTargetBitrate`, and for about 7 / more than 18 seconds when it follows `onAvailableBitrate`. An application that cannot lower its bitrate can watch `getSendQueueStats().oldestWaitMs` and stop writing. The operating system buffers some data of the connection before the queue grows; werift cannot see that part.
- Packets of a replaced source, a stopped sender or expired retransmissions still leave the queue without being sent.
- On a simulated 300 kbps link with a 30 kB key frame every 2 seconds and 1% loss, 92% of the frames could be decoded within 500 ms when the encoder follows `onTargetBitrate`, and 57% when it follows `onAvailableBitrate` (`simulations/send-queue`, `npm run test:sim`). An encoder that ignores both and keeps sending 10 % over the capacity sees a median send delay of about 0.9 s.

## Forwarding RTP header extensions

**Forwarding a received track to another WebRTC peer needs no setting:**

```ts
await sender.replaceTrack(receivedTrack);
```

Two connections usually negotiate different IDs for the same extension, so werift matches the extensions by URI. The IDs of the received packet are those of the m-line it arrived on (without BUNDLE, audio and video may use one ID for different URIs):

| Extension of the received packet | Sent as |
| --- | --- |
| MID / RID, TWCC, abs-send-time | the sender's own values, never the received ones |
| Negotiated by both connections (audio level, video orientation, dependency descriptor, ...) | the same value under the sender's ID |
| Not negotiated by the sender | dropped |
| Generic RFC 3550 profile block | dropped |

Packets recovered from RTX and the primary block of audio RED keep their extensions as well. A packet recovered from a redundant RED block has none, because RED does not carry them.

When you call `sendRtp()` yourself, or relay through a local track with `MediaStreamTrack.writeRtp()`, pass the IDs of the connection the packet came from. Without them the packet's IDs are read as the sender's own:

```ts
receivedTrack.onReceiveRtp.subscribe((rtp, _extensions, info) => {
  const options = { sourceHeaderExtensions: info?.headerExtensions };
  sender.sendRtp(rtp, options); // or localTrack.writeRtp(rtp, options)
});
```

### Data the SDP does not describe

`rtpHeaderExtensionMode: "passthrough"` (werift extension) is for a receiver of your own that reads such data. Browsers ignore it, so keep the default `"standard"` for them. It can be set for a connection (`PeerConfig`, senders created afterwards), in `RTCRtpSenderOptions`, or on one sender (`sender.rtpHeaderExtensionMode`, from its next packet).

```ts
const pc = new RTCPeerConnection({ rtpHeaderExtensionMode: "passthrough" });
```

| Input | `"standard"` (default) | `"passthrough"` |
| --- | --- | --- |
| Element not negotiated by the sender | dropped | keeps its ID; dropped if the sender negotiated that ID for another URI |
| Generic RFC 3550 profile block | dropped; the packet carries werift's extensions | sent unchanged; that packet has no MID / TWCC and the bandwidth estimator does not see it |
| Element that does not fit one-byte, `a=extmap-allow-mixed` not negotiated | dropped on a one-byte stream | kept; that packet alone uses two-byte |

### What was dropped

```ts
sender.getDroppedHeaderExtensionStats();
// { notNegotiated, idCollision, unsupportedForm, genericProfile }
```

If an extension does not arrive, `notNegotiated` counting up means that it is missing from the `headerExtensions` of this connection (or that the peer did not accept it).

## NACK retransmission history

Each `RTCRtpSender` keeps the media packets it sent (as sent on the wire: SSRC, payload type and sequence number rewritten) so it can answer a Generic NACK, through RTX when it is negotiated and through the same pacing / TWCC path as other packets. By default it keeps the last 128 packets, which is under 200 ms of 1080p60 video. Viewers with a longer RTT or burst loss can NACK packets that are already gone, and playback then waits for a key frame.

`retransmissionHistory` (werift extension, `PeerConfig` or `RTCRtpSenderOptions`) bounds a longer history. Every bound is always enforced:

| Option | Meaning | Default |
| --- | --- | --- |
| `durationMs` | a packet sent longer ago is not retransmitted | no age limit |
| `maxPackets` | packets kept (at most 32768) | 128, or 4096 with `durationMs` |
| `maxBytes` | logical bytes kept (RTP header + every payload an entry holds: with RED both the RED payload and the payload before RED encoding; a payload shared by several senders counts for each) | unlimited, or 8 MiB with `durationMs` |
| `minRetransmitIntervalMs` | a repeated NACK for a packet retransmitted less than this long ago is ignored | 0 (always retransmit, except while one waits in the GCC send queue) |
| `minRetransmitIntervalRtt` | the same interval as a multiple of the round-trip time | 0 (off) |

```ts
// SFU / relay of 1080p60 (about 8 Mbps / 1200 B ≈ 830 packets/s): 2 s ≈ 1700 packets ≈ 2 MB per sender.
const pc = new RTCPeerConnection({
  retransmissionHistory: {
    durationMs: 2000,
    maxPackets: 4096,
    maxBytes: 4 * 1024 * 1024,
    minRetransmitIntervalMs: 50,
  },
});
sender.getRetransmissionHistoryStats(); // { packets, bytes, hits, misses, suppressed, evictedByAge, evictedByCount, evictedByBytes }
```

The setting applies to senders created afterwards (`setConfiguration()` does not change existing senders). The history is emptied, and retransmissions still waiting to be written are dropped, when the sender's source changes (`replaceTrack(track)`, `replaceTrack(null)`, `onSourceChanged`), when a negotiation changes the send codec, its primary codec, RED or the header extension IDs (a change of the RTX payload type alone keeps the history), and when the sender stops. Budget memory per viewer: N senders count at most N × `maxBytes` of payload and header bytes. Payloads relayed from one track are shared, so the memory actually used can be lower; per-packet bookkeeping (about one small object per kept packet) comes on top.

The retransmit interval counts from the time the last retransmission was actually written. With either interval option set, or with GCC, a packet whose retransmission is still waiting to be written is not sent again either. The RTT is the smoothed one of the RTCP reception reports; the first report takes about a second, and after a transport change the RTT counts as unmeasured until a report about the new transport arrives.

| RTT | Effective interval |
| --- | --- |
| measured | `max(minRetransmitIntervalMs, minRetransmitIntervalRtt × RTT)` |
| not measured | `minRetransmitIntervalMs` (0 when omitted) |

### Retransmission budget

On a narrow link, retransmissions can crowd out new media: with GCC they wait in the same first-in-first-out queue ahead of newer frames, and with the lightweight / disabled estimators every NACKed packet is written at once. `retransmissionBudget` (werift extension, `PeerConfig` or `RTCRtpSenderOptions`, off by default) limits them:

| Option | Meaning |
| --- | --- |
| `bitrateRatio` | limit as a share of the estimator's `availableBitrate`, e.g. `0.2` |
| `maxBitrateBps` | absolute limit (bps), also the limit while there is no estimate |
| `maxPacketAgeMs` | a retransmission is dropped once this long passed since the packet was first sent, also while it waits in the queue or for pacing |
| `priority` | with a bitrate limit, what leaves the GCC send queue first: `"retransmission"` (default) or `"media"` |

| Bandwidth estimate | only `bitrateRatio` | only `maxBitrateBps` | both |
| --- | --- | --- | --- |
| available (> 0) | estimate × ratio | absolute value | the smaller |
| none (0) | **no limit** | absolute value | absolute value |

There is no estimate without TWCC, with the disabled estimator, right after the start, and right after the estimator or the transport changed. Set `maxBitrateBps` too when a limit must always apply.

```ts
const pc = new RTCPeerConnection({
  bandwidthEstimator: "gcc",
  retransmissionHistory: { minRetransmitIntervalRtt: 1 },
  retransmissionBudget: {
    bitrateRatio: 0.2,
    maxBitrateBps: 300_000,
    maxPacketAgeMs: 500,
  },
});
sender.getRetransmissionBudgetStats(); // { allowedPackets, allowedBytes, droppedPackets, droppedBytes, expiredPackets, discardedPackets, limitBps }
```

With `bitrateRatio` or `maxBitrateBps` set:

- Retransmissions in any period stay within `limit × period + burst`, where the burst is 500 ms of the limit in effect at the start of the period, or one packet if that is larger (so even a very low limit lets one packet through in time). When the limit falls, retransmissions still waiting that do not fit the new burst are dropped, the newest first; if the new burst is smaller than one packet, one packet can still pass. The bytes counted are the RTP header and payload, including the 2 bytes RTX adds, without the SRTP tag and the UDP / IP headers. Retransmissions over the budget are dropped when the NACK arrives (counted in `droppedPackets`, as are those a falling limit drops); a later NACK for the same packet is judged again.
- `priority` decides the order of the GCC send queue (the lightweight / disabled estimators have no queue). One packet already waiting for pacing stays ahead. `maxPacketAgeMs` alone keeps the arrival order.
  - `"retransmission"` (default, the order libwebrtc uses for video): lost packets arrive sooner. New media waits for about the time the pacer needs for the burst, about 100 ms with `bitrateRatio: 0.2`. With `bitrateRatio` alone and no estimate there is no limit, so the arrival order is kept.
  - `"media"`: the lowest send delay for new media, but behind a large frame retransmissions wait until they expire. A frame that refers to a missing packet cannot be decoded either, so this rarely helps video.

Things to know when choosing values:

- The limit is **per sender**. Several senders on one BUNDLE transport each have their own, so their sum is not limited, and media of another sender (for example audio) is not put first.
- An application that keeps sending more than the estimate fills the pacer whatever the priority: new media waits, up to about 1.5 s for video, until the queue is sent faster than the estimate. With `"media"` nearly no retransmission gets through, with `"retransmission"` they delay new media further. Set the encoder from `onTargetBitrate`.
- `maxBitrateBps` alone does not follow the estimate. If it is near or above the pacing rate, retransmissions sent first can hold back new media for long; set `bitrateRatio` too.
- The lightweight estimate is the smaller of the actual send and receive rates, not the link capacity. While little is sent (a still screen share) `bitrateRatio` alone can be too strict.
- Set an interval (`minRetransmitIntervalRtt` or `minRetransmitIntervalMs`) together with a bitrate limit. Without one, repeated NACKs for one packet spend the budget and other lost packets are refused (in the simulation, recovery on a normal link with burst loss was 96–98%, against 99–100% without a budget).
- When losses come together on a narrow link, the limit refuses many retransmissions and recovery can fall a lot. In the simulation with the lightweight estimator on a 300 kbps link with a 30 kB key frame every 2 seconds, about 14–15% of the lost packets were recovered with a budget, against 34% without one. The lightweight estimator does not pace, so such key frames overflow the link; GCC or smaller key frames avoid that.
- A receiver stops asking after a while. werift's receiver sends about 10 NACKs within about 50 ms, so a retransmission refused by the budget, or by an interval longer than that, may never be asked for again. With werift receivers use a shorter interval (for example `minRetransmitIntervalRtt: 0.5`).
- `expiredPackets` counts retransmissions dropped by `maxPacketAgeMs`, and `discardedPackets` those not written for any other reason: a failed write, a source switch, a renegotiation, a swap, or an overflow of the GCC send queue.
- `simulations/retransmission-budget` (`npm run test:sim`) compares the settings on simulated links. On a 300 kbps link with GCC, 2% loss and a 10 kB key frame every 2 seconds (24 seeds, `minRetransmitIntervalRtt: 1`), 96.7% of the frames could be decoded within 500 ms with `"retransmission"` and 72.0% with `"media"`, at a p95 send delay of 198 ms for both. An interval alone, without a budget, gave 93–99%: the budget bounds the amount of retransmissions, it does not improve recovery.

## Demos

### MediaChannel

From the repository root:

```sh
npm run media
```

Open:

https://shinyoshiaki.github.io/werift-webrtc/examples/mediachannel/pubsub/answer

Use the browser console and `chrome://webrtc-internals/` for inspection.

### DataChannel

From the repository root:

```sh
npm run datachannel
```

Open:

https://shinyoshiaki.github.io/werift-webrtc/examples/datachannel/answer

An in-band DataChannel (`negotiated` not `true`) gets its stream ID from the
DTLS role when an answer decides it (client even, server odd, RFC 8832); an
`id` passed to `createDataChannel()` is ignored for it, as in browsers. Use
`{ negotiated: true, id }` for a fixed stream ID.

#### DataChannel backpressure

`bufferedAmount` (read-only) counts the bytes passed to `send()` that are not
handed to the network yet; it drops as SCTP sends each message (not when the
peer acknowledges it). `bufferedamountlow` (also `onbufferedamountlow` and
`channel.bufferedAmountLow`) fires once each time it falls from above
`bufferedAmountLowThreshold` to at or below it. A high / low water mark:

```typescript
const HIGH_WATER_MARK = 1024 * 1024;
channel.bufferedAmountLowThreshold = 256 * 1024;

async function sendAll(chunks: Buffer[]) {
  for (const chunk of chunks) {
    if (channel.bufferedAmount > HIGH_WATER_MARK) {
      await new Promise<void>((resolve) =>
        channel.addEventListener("bufferedamountlow", () => resolve(), {
          once: true,
        }),
      );
    }
    channel.send(chunk);
  }
}
```

Messages abandoned by a partially reliable channel (`maxRetransmits` /
`maxPacketLifeTime`) are subtracted too. Messages thrown away unsent
(`pc.close()`, the association ending) stay in `bufferedAmount`, and
`bufferedamountlow` never fires once the channel is `closed`.

#### Graceful close

`channel.close()` keeps every message `send()` queued before it: they are
handed to SCTP before the stream reset, also when the association is still
being established (the channel stays `closing` until then). The peer resets
its side only after it received everything up to the reset (RFC 6525), so on
a reliable channel the sender's `close` event means every message sent before
`close()` reached the peer. No need to wait for `bufferedAmount` first:

```typescript
// Register the wait before close(): a channel whose DATA_CHANNEL_OPEN was
// not sent yet closes synchronously and fires `close` inside close().
const closed = new Promise((resolve) =>
  channel.addEventListener("close", resolve, { once: true }),
);
channel.send(lastMessage); // delivered only if the channel is already `open`
channel.close();
await closed;
await pc.close(); // pc.close() aborts SCTP: close the channels first
```

`pc.close()` aborts the association, so what is not delivered yet is lost. A
partially reliable channel may lose what it abandoned. An in-band channel
whose DATA_CHANNEL_OPEN was not sent yet (no connection so far) closes at once
and sends nothing. To make sure a message is delivered,
send it after the channel is `open`.

#### Empty messages

`send("")` and `send(Buffer.alloc(0))` send an empty message (RFC 8831 6.6,
PPID 56 / 57) that the peer receives as `""` / an empty `Buffer`, in order with
the other messages. It adds nothing to `bufferedAmount`.

The outbound SCTP packet MTU can be configured independently from the
negotiated DataChannel message-size limit:

```typescript
const peerConnection = new RTCPeerConnection({
  sctp: { mtu: 1052 },
});
```

`sctp.mtu` defaults to 1191 bytes (a maximum DATA payload of 1160 bytes per
fragment). It cannot be changed to a different value after the SCTP transport
has been created.

## Current implementation highlights

- Browser-compatible `RTCPeerConnection` API and standard WebRTC events
- STUN and TURN relay support, including TURN control transports over UDP, TCP, and TLS
- Full ICE, trickle ICE, ICE-Lite support/interoperability, ICE restart, and ICE-TCP
- DTLS-SRTP, SRTP, and SRTCP
- DataChannel over SCTP/DTLS
- Media sendonly / recvonly / sendrecv and multiple tracks
- RTP/RTCP feedback including SR/RR, PLI, REMB, Generic NACK, and Transport-Wide CC
- RTX and RED
- Receive-side simulcast
- Sender-side bandwidth estimation
- Browser-compatible `getStats()` reporting
- Compatibility validation backed by an allowlisted upstream WPT runner

See the [repository README](../../README.md#protocol-coverage-at-a-glance) for the broader feature checklist.

## Interoperability

The repository contains Chromium-focused browser E2E tests and a Firefox test runner. Safari interoperability is also community-verified: users have reported extensive real-world use with Safari in [Issue #346](https://github.com/shinyoshiaki/werift-webrtc/issues/346). Safari is not currently part of the automated browser E2E matrix, so this is community validation rather than a CI guarantee.

werift also participates in the independent [`sipsorcery/webrtc-interop`](https://github.com/sipsorcery/webrtc-interop) Peer Connection and Data Channel Echo matrices.

## Roadmap

Current work is focused on:

- improving documentation and WPT coverage
- closing remaining documented browser API edge-case differences
- simulcast send support
- additional cipher suites (beyond DTLS 1.2 AES-128-GCM / ChaCha20-Poly1305 and DTLS 1.3 `TLS_AES_128_GCM_SHA256`)
- richer WebRTC statistics coverage
- continued unit, E2E, interoperability, and long-running reliability testing

## References

- [aiortc](https://github.com/aiortc/aiortc)
- [Pion WebRTC](https://github.com/pion/webrtc)
- [sipsorcery/webrtc-interop](https://github.com/sipsorcery/webrtc-interop)
