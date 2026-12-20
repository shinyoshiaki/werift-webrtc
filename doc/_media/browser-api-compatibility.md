# Browser API compatibility

werift provides a browser-compatible WebRTC API for Node.js. Applications can use familiar browser WebRTC primitives such as `RTCPeerConnection`, `MediaStreamTrack`, `RTCDataChannel`, offer/answer negotiation, ICE candidates, transceivers, standard events, and `getStats()` while retaining access to werift's lower-level protocol APIs.

The implementation tracks the W3C WebRTC API closely and is exercised with an allowlisted upstream Web Platform Tests (WPT) runner. This document records the remaining intentional or known differences from browser behavior so the main README can describe the normal API surface without mixing it with edge-case compatibility details.

## Remaining differences

| Area | werift behavior | Browser / W3C behavior | Reason / status |
| --- | --- | --- | --- |
| `addIceCandidate()` before `remoteDescription` | Candidates are buffered and applied after `setRemoteDescription()` | The spec rejects this ordering | Preserved for backward compatibility. The WPT runner applies a strict shim where required. |
| `bundlePolicy: "balanced"` | Accepted, then normalized to werift's `"max-compat"` behavior; `getConfiguration()` returns `"max-compat"` | Browsers preserve `"balanced"` | Compatibility input is accepted, but the internal transport model currently uses werift's existing policy. |
| `iceCandidatePoolSize` | `0` is supported; values greater than `0` are rejected | Browsers may support candidate pooling | Candidate pooling is not implemented. |
| `RTCPeerConnection.close()` | Async for historical API compatibility | Browser API is synchronous and returns `undefined` | Intentional backward-compatible return-type difference. |
| `setLocalDescription()` | Non-rollback calls return the applied `SessionDescription` | Browser API resolves `Promise<void>` | Intentional backward-compatible return-type difference. The rollback path resolves with `undefined`. |
| `setLocalDescription()` with a modified ("munged") offer | An offer whose SDP differs from the last `createOffer()` result (`[[LastCreatedOffer]]`) is accepted and negotiated with the modified content, applied against the last created offer (its ICE / DTLS generation record). Changes werift cannot apply are rejected with `InvalidModificationError` before any state changes (see [the list below](#local-offer-sdp-munging)). An offer on a connection that never called `createOffer()` is still rejected. Same under `compatibility: "standard"`; there is no option | `InvalidModificationError` for any SDP other than `[[LastCreatedOffer]]` | **Intentional deviation**: Chrome accepts SDP munging and browser libraries rely on it (rewriting the codec order and fmtp of the offer they created); werift accepted such offers before the check was added in v0.26.0 (2026-09) (`c5632b02c` / `896e7c4a4`). The WPT runner restores the strict check in its wrapper (`tools/wpt-runner/strictLocalOffer.ts`). |
| `RTCPeerConnection.generateCertificate()` | Not implemented as the static browser helper | Defined by the browser API | `RTCCertificate` and `RTCConfiguration.certificates` are supported directly. Without `certificates`, werift generates a certificate per `RTCPeerConnection` by default (`certificateScope: "standard"`), as browsers do; up to v0.29.3 the default was `"process"`, one certificate shared by the process, which is still available. See "Compatibility options" in `packages/webrtc/README.md` for the other options that differ from browsers. |
| `setLocalDescription()` and ICE gathering | `iceGatheringCompletion: "blocking"` from the core `werift` entry point: it resolves once gathering is done, with every candidate and `a=end-of-candidates` in the description (each transport's `null` candidate fires before it resolves). It is a compatibility option: `"standard"` (also set by `compatibility: "standard"`, which `werift/polyfill` and the WPT runner use) resolves once the description is applied and every candidate trickles | Resolves once the description is applied; candidates follow as `icecandidate` events (Trickle ICE) | Node.js applications that send the description once, without trickling, rely on the complete description. See "Trickle ICE" in `packages/webrtc/README.md`. |
| `RTCDataChannel.binaryType` default | `"nodebuffer"` from the core `werift` entry point: binary messages are Node.js `Buffer`s. `werift/polyfill` uses `"arraybuffer"`. `PeerConfig.dataChannelBinaryType` chooses it per connection; it is a compatibility option, so `"standard"` (also set by `compatibility: "standard"`, which the WPT runner uses) gives the browser default `"arraybuffer"` | `"arraybuffer"`; only `"arraybuffer"` / `"blob"` exist | Existing Node.js applications expect `Buffer`s. `"nodebuffer"` is a werift extension (the name of the `ws` library's value), so werift's `binaryType` type is not assignable to `lib.dom`'s `BinaryType` (the other way round is). `channel.onMessage` always receives `Buffer` / string. |
| `bufferedamountlow` timing | Fired synchronously when sent data completes and `bufferedAmount` crosses `bufferedAmountLowThreshold` (`bufferedAmountLow`, `onbufferedamountlow`, then the listeners) | Fired from a queued task | Keeps the timing of the existing `bufferedAmountLow` event and of werift's other DataChannel events; `bufferedAmount` read in the handler is the value at the crossing. Data discarded unsent fires nothing, as in the spec, and stays in `bufferedAmount` (also on a channel that outlives a rollback of its SCTP transport); a `closed` channel fires no `bufferedamountlow`. |
| `bufferedamountlow` event object | One `Event` goes to `onbufferedamountlow` and to the `"bufferedamountlow"` listeners. Guaranteed: `type` (`"bufferedamountlow"`), `target` (the channel), `currentTarget` (the channel during the notification, `null` after it) | Dispatched through the DOM, which also sets `isTrusted`, `eventPhase`, `composedPath()` and honors `stopImmediatePropagation()` | werift notifies without a DOM `EventTarget` dispatch, so `isTrusted` is `false`, `eventPhase` stays `0`, `composedPath()` is empty and `stopImmediatePropagation()` does not stop later listeners; these are not guaranteed. The `target` of the `open` / `close` / `message` / `error` events is an existing limitation outside this change. |
| `new RTCSessionDescription(sdp, type)` | Accepted next to the W3C `new RTCSessionDescription({ type, sdp })`, also through the `werift/polyfill` global (the same class) | Only the dictionary form; a string argument is a `TypeError` | Backward compatibility with earlier werift versions. `toJSON()` returns `{ sdp, type }`. |
| `createOffer()` / `createAnswer()` result | Resolves with werift's `RTCSessionDescription` (with `toSdp()` / `toJSON()`), so it is `instanceof RTCSessionDescription` | Resolves with a plain `RTCSessionDescriptionInit` dictionary | Backward-compatible return type. The WPT runner returns the dictionary. |
| Legacy callback overloads | Not implemented | Legacy browser forms exist historically | Intentionally out of scope. Promise-based APIs are supported. |
| `addStream`, `removeStream`, `createDTMFSender` | Not implemented | Obsolete/legacy browser APIs | Intentionally out of scope; use track, transceiver, and sender APIs instead. |

### DTLS association on renegotiation

RFC 8842 section 3.1 requires a new DTLS association when an offer / answer
changes the DTLS setup role, the fingerprints or `a=tls-id`. werift decides
it per transport (the BUNDLE tag m-line, or each m-line outside BUNDLE)
against the association the transport runs now
(`src/negotiation/dtlsAssociationPlan.ts`):

| Fingerprints / setup role | Remote ICE ufrag / pwd | Result |
| --- | --- | --- |
| both unchanged | unchanged or changed | the association is kept (also across an ICE restart) |
| fingerprints changed, or the remote `a=setup` names the other role (`active` / `passive`; `actpass` names none) | changed (a new remote ICE generation, so the packets of the two associations are told apart, sections 5.1 and 6) | a new association on the same `RTCDtlsTransport` at the final answer, e.g. a handover to another peer |
| fingerprints changed | unchanged | `InvalidModificationError`, also while the handshake is still `connecting` (cannot be demultiplexed, indistinguishable from tampering) |
| no `a=fingerprint`, or none of a supported hash algorithm | unchanged or changed | `InvalidModificationError` on a `connecting` / `connected` association (nothing could authenticate a new one), which stays as it was |
| only the role changed | unchanged | an answer / pranswer: `InvalidModificationError` (`Changing the DTLS role of a connected association is unsupported`); an offer starts no new association, and the role checks of its answer apply as before |

- Only the m-line that stays a transport's parameter source counts: its
  BUNDLE tag, or an m-line outside BUNDLE that keeps it. An m-line a remote
  offer moves to another transport (split out of its BUNDLE group, the tag
  of a new group) gets a new transport with its own fingerprints, ICE
  credentials and role, and changes nothing on the transport it leaves.
- A BUNDLE member m-line whose fingerprints differ from its tag's (or that
  has none) is rejected with `InvalidModificationError` while the shared
  transport is `connecting` / `connected`.
- A new association is established only by an offer or final answer; a
  pranswer that would need one is rejected with `InvalidModificationError`.
  A rollback, a replaced offer or a rejected description leaves the current
  association untouched. A transport with `PeerConfig.sped` decides the same
  way: its new association runs a new SPED handshake, verified against the
  new fingerprints.
- The answer to an offer that needs a new association chooses its
  `a=setup` as for a new association (`active` for `actpass`), and that
  answer may change the role and the `sctp-port`.
- At the commit the old association says goodbye to the old peer, over the
  ICE pair it was selected on before the new remote ICE generation cleared
  the selection: the SCTP ABORT first, then DTLS close_notify. DataChannels
  on it close on both sides and the old peer's `RTCDtlsTransport` becomes
  `closed`; nothing of the old association reaches the new peer, and what the
  new peer sends never reaches the old socket. The old socket and its SRTP
  keys are then dropped, and channels whose DCEP OPEN was not sent move to
  the new association. The transport goes `connecting` →
  `connected` (or `failed`, `RTCError` `fingerprint-failure`, without
  returning to the old association), and so does `connectionState`.
  `RTCDtlsTransport.getRemoteCertificates()` returns the old peer's
  certificate before the commit, an empty list while the new association is
  `connecting` (and after it `failed`), and the new peer's certificate once
  it is `connected`.
- A later ICE restart with the new peer keeps the new association, as any
  ICE restart with the same fingerprints does: until a pair of the new ICE
  generation is checked, the DTLS the new peer still sends on the previously
  selected pair is accepted. The pair the old peer was selected on is not
  accepted for the new association, neither its DTLS nor its media (RTP /
  RTCP the old peer still sends there is dropped, not counted or buffered).
- werift neither sends nor reads `a=tls-id`. A handover to a peer that uses
  the same certificate, such as another werift `RTCPeerConnection` in the
  same process with `certificateScope: "process"`, cannot be told from an
  ICE restart: unless the description also names the other setup role, the
  old association is kept and the new peer never connects. Give each connection its own certificate (`certificateScope: "standard"`,
  the default, or `RTCConfiguration.certificates`).

### Local offer SDP munging

`setLocalDescription({ type: "offer", sdp })` with an `sdp` that differs from
the last `createOffer()` result is compared with that offer
(`src/negotiation/offerMunging.ts`). Changes that narrow what the offer
proposes are applied: `pc.localDescription` / `pendingLocalDescription` show
the modified SDP, and the answer's codecs and payload types, and the sender's
packetizer, follow the modified list.

| Applied | Rejected with `InvalidModificationError` (nothing changes) |
| --- | --- |
| Reordering codecs of an m-line | An offer another `createOffer()` created (its `o=` line differs from the last created offer, for example one created before `setStreams()`) |
| Removing codecs (at least one primary codec, not RTX / RED / FEC / `telephone-event` / CN, stays) | A different number of m-lines; a changed kind, MID, rejection (port 0) or direction of an m-line |
| Changing a codec's fmtp (for example `usedtx`, `stereo`) | A codec or payload type the created offer did not have, or a changed name / clock rate / channels of a payload type |
| Removing rtcp-fb lines of a codec | An RTX codec left without its primary codec, or an m-line left with only RTX / RED / FEC codecs |
| Removing header extensions | An rtcp-fb line or header extension the created offer did not have |
| `a=setup:actpass` in place of the created role while the m-line's transport has not connected (werift's own `localDescription` writes it then) | A changed BUNDLE group |
| Lines werift does not interpret (they are kept as written) | Changed ICE ufrag / pwd, DTLS fingerprint, or another `a=setup` role (also `actpass` for a transport that has connected) |
| | Changed `a=msid` lines or SSRC `msid` (the sender's streams), SSRCs, SSRC groups, simulcast RIDs, or SCTP port |

Matching Chrome in every detail is not a goal; the goal is that the typical
munging of browser libraries (codecs and fmtp) works. The munging of a local
answer is not covered (an answer is applied as before).

## WebIDL value conversion

The browser-compatible entry points convert their arguments with the WebIDL rules, so values that are not plain strings behave as in browsers:

| Input | `channel.binaryType = value` (enum attribute) | `new RTCSessionDescription({ sdp })` (`DOMString sdp = ""`) | `new RTCSessionDescription({ type })` (required enum) |
| --- | --- | --- | --- |
| `undefined` | ignored | `""` | `TypeError` (required) |
| `null`, a number, a bigint | ignored (`"null"`, `"234"`, `"54"` are not values) | `"null"`, `"234"`, `"54"` | `TypeError` |
| an object with `toString()` | its string, if valid | its string | its string, if valid |
| a Symbol, or a throwing `toString()` | the exception (value unchanged) | the exception | the exception |
| an invalid string | ignored, no exception | the string | `TypeError` |

The dictionary members are read once each in the lexicographic order of their names, as WebIDL specifies (not the IDL declaration order): `sdp` before `type`, also when `type` is missing; `undefined` / `null` is an empty dictionary (so `type` is missing) and any other non-object is a `TypeError`. A second argument after a dictionary is ignored; only a string first argument selects werift's `(sdp, type)` form. Invalid `binaryType` values are ignored rather than throwing `SyntaxError`, as the enum-typed IDL and the pinned upstream WPT `webrtc/RTCDataChannel-binaryType.window.js` require (`Setting binaryType to '…' should be ignored`). `PeerConfig.dataChannelBinaryType` is a werift compatibility option (`"standard"`, `"nodebuffer"`, `"arraybuffer"`, `"blob"`) and still rejects an invalid value with `TypeError`.

## Browser-compatible surface

The normal application-facing surface includes:

- `RTCPeerConnection` offer/answer negotiation
- `setLocalDescription()` / `setRemoteDescription()` including implicit description generation and rollback/pranswer handling
- `currentLocalDescription`, `pendingLocalDescription`, `currentRemoteDescription`, and `pendingRemoteDescription`
- `addIceCandidate()`, end-of-candidates handling, and ICE server URL arrays
- `RTCConfiguration` fields including `iceServers`, `iceTransportPolicy`, `bundlePolicy`, `rtcpMuxPolicy`, `iceCandidatePoolSize`, and `certificates`
- `canTrickleIceCandidates` and `sctp`
- tracks, senders, receivers, and transceivers
- `RTCDataChannel` with browser-style event handlers, including `onbufferedamountlow`, and `binaryType` (`"arraybuffer"` / `"blob"`, plus werift's `"nodebuffer"`)
- `RTCSessionDescription` with the W3C `{ type, sdp }` constructor and `toJSON()`; `werift/polyfill` installs the same class, so `instanceof` holds for descriptions werift creates
- standard event names through `addEventListener()` / `removeEventListener()`
- `getStats()` reports for RTP, transport, ICE candidates and candidate pairs, codecs, certificates, DataChannels, and related objects

## WPT strategy

werift includes an allowlisted upstream WPT runner under `packages/webrtc`. The default public API keeps backward-compatible werift behavior where changing it would be unnecessarily disruptive, while the WPT tooling can apply strict compatibility shims for test cases that require exact browser ordering or error behavior.

The runner executes every upstream `webrtc/**/*.html` file and the `*.window.js` / `*.any.js` files listed in `packages/webrtc/wpt/allowlist.json` (as the window-scope page wptserve generates); the other upstream JavaScript tests need BFCache, idlharness or large-buffer support the runner does not have.

Initialize the WPT submodule before running the compatibility suite:

```sh
git submodule update --init --recursive
npm run wpt --workspace packages/webrtc
npm run wpt:coverage --workspace packages/webrtc
```

## Interoperability is separate from API shape

Browser API compatibility describes the JavaScript/TypeScript interface. Wire-level interoperability is validated separately through repository browser E2E tests, community Safari reports, and the independent [`sipsorcery/webrtc-interop`](https://github.com/sipsorcery/webrtc-interop) matrices.

ICE wire defaults stay browser-interoperable: local descriptions advertise `a=ice-options:trickle` (add `ice2` with `iceOptionIce2: true`), and connectivity checks carry STUN `MESSAGE-INTEGRITY` (SHA-1). `iceMessageIntegrity: "sha256" | "both"` adds `MESSAGE-INTEGRITY-SHA256` (RFC 8489), which browsers do not implement for ICE, so use it only with peers known to support it. Responses always match the integrity algorithm of the request. `remoteIceOptionIce2` is a werift extension next to `canTrickleIceCandidates`.
