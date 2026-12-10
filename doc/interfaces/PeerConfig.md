[**werift**](../README.md)

***

[werift](../globals.md) / PeerConfig

# Interface: PeerConfig

## Properties

### bandwidthEstimator

> **bandwidthEstimator**: [`BandwidthEstimatorOption`](../type-aliases/BandwidthEstimatorOption.md)

Send-side estimator used by each new sender; defaults to `"lightweight"`.

***

### bundleCandidates

> **bundleCandidates**: [`BundleCandidates`](../type-aliases/BundleCandidates.md)

Which m-lines of a BUNDLE group carry the local ICE candidates.
Cannot be changed after construction. See [BundleCandidates](../type-aliases/BundleCandidates.md).
- `"legacy"` (default): every m-line repeats its transport's candidates and
  `a=end-of-candidates` (werift's earlier output).
- `"compatible"`: as Chrome writes them, only the BUNDLE tag m-line carries
  them, so renegotiation with more m-lines no longer repeats the candidate list.

***

### bundlePolicy

> **bundlePolicy**: [`BundlePolicy`](../type-aliases/BundlePolicy.md)

***

### certificates

> **certificates**: [`RTCCertificate`](../classes/RTCCertificate.md)[]

***

### certificateScope

> **certificateScope**: `"standard"` \| `"process"`

Which default DTLS certificate is used when neither `certificates` nor `dtls.keys` is given
(see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed after construction.
- `"process"` (default): one certificate shared by every RTCPeerConnection in the process,
  so their `a=fingerprint` values are identical.
- `"standard"`: each RTCPeerConnection generates its own certificate, as browsers do.
  All DTLS transports of that connection share it.

Also accepts the v0.27.0 name `"peerConnection"` (= `"standard"`).

***

### codecs

> **codecs**: `Partial`\<\{ `audio`: [`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)[]; `video`: [`RTCRtpCodecParameters`](../classes/RTCRtpCodecParameters.md)[]; \}\>

***

### compatibility

> **compatibility**: `"standard"` \| `undefined`

Sets every compatibility option (`certificateScope`, `mLineReuse`,
`transceiverPairing`, `keyFrameRequestRouting`,
`dtlsHandshakeValidation`, `dataChannelBinaryType`,
`iceGatheringCompletion`, see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)) to the specification / browser behavior
at once. Cannot be changed after construction.
- `undefined` (default): each option keeps its own default.
- `"standard"`: every compatibility option not given in the same
  configuration is `"standard"`.

An option given explicitly always takes precedence over `compatibility`:
a value given in the same configuration (an old name included) is kept,
and `setConfiguration()` treats the options as if `compatibility` were
not set (`keyFrameRequestRouting`, `dataChannelBinaryType` and
`iceGatheringCompletion` may change, the others cannot). An
option given as `undefined` counts as not given.

```ts
new RTCPeerConnection({ compatibility: "standard" });
// certificateScope, mLineReuse, transceiverPairing,
// keyFrameRequestRouting, dtlsHandshakeValidation,
// dataChannelBinaryType and iceGatheringCompletion are all "standard"
new RTCPeerConnection({ compatibility: "standard", certificateScope: "process" });
// certificateScope is "process", the others are "standard"
```

It does not change `iceServers` / `iceUseDefaultStunServer`, which are not
compatibility options.

#### See

tests/datachannel/binaryType.test.ts "compatibility: standard makes data channels deliver ArrayBuffer unless dataChannelBinaryType is given"

***

### dataChannelBinaryType

> **dataChannelBinaryType**: `"standard"` \| `"nodebuffer"` \| `"arraybuffer"` \| `"blob"`

The initial `binaryType` of every data channel this connection creates,
by `createDataChannel()` or announced by the remote peer (a compatibility
option, see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md) and
[RTCDataChannelBinaryType](../enumerations/RTCDataChannelBinaryType.md)).
- `"nodebuffer"` (default, werift's own value): binary messages arrive as
  a Node.js `Buffer`, as before this option existed.
- `"standard"`: the browser default, `"arraybuffer"` (W3C); the channel's
  `binaryType` reads `"arraybuffer"`.
- `"arraybuffer"` / `"blob"`: binary messages arrive as an `ArrayBuffer`
  / a `Blob` (`werift/polyfill` uses `"arraybuffer"`).

Another value is a `TypeError`. `compatibility: "standard"` sets it to
`"standard"` when it is not given. `setConfiguration()` may change it; the
new value applies to channels created afterwards, and an existing
channel changes with its own `binaryType` setter.

#### See

tests/datachannel/binaryType.test.ts "dataChannelBinaryType: standard gives channels the W3C default arraybuffer"

***

### debug

> **debug**: [`DebugConfig`](../type-aliases/DebugConfig.md)

***

### deliverUnknownPayloadRtp

> **deliverUnknownPayloadRtp**: `boolean`

When true, an RTP packet whose payload type was not negotiated (or was
dropped by a renegotiation) is delivered on `onReceiveRtp` of the track it
already resolved to, as `{ type: "unknownPayload" }`, on the SSRC and the
RID route alike. For consumers that forward raw RTP. The packet is raw: not
in the receive statistics or NACK, it does not unmute the track or update
`track.header`, and padding-only packets are not delivered. Default false:
such packets are dropped.

***

### dtls

> **dtls**: `Partial`\<\{ `helloRetryRequest?`: `boolean`; `keys`: [`DtlsKeys`](../type-aliases/DtlsKeys.md); `maxEarlyAppDataBytes?`: `number`; `maxEarlyAppDataRecords?`: `number`; `protocolVersions`: readonly [`DtlsVersion`](../enumerations/DtlsVersion.md)[]; \}\>

***

### dtlsHandshakeValidation

> **dtlsHandshakeValidation**: `"standard"` \| `"lenient"`

How strictly the DTLS 1.2 handshake validates the peer's messages (see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed after construction.
- `"lenient"` (default): a malformed `supported_versions` is ignored and
  DTLS 1.2 negotiated, duplicate extensions are accepted and `use_srtp`
  is read without length checks, as before the strict checks.
- `"standard"`: RFC-strict; these fail the handshake (a malformed
  `supported_versions` with a `protocol_version` alert).

A `supported_versions` without an overlapping version fails either way,
and DTLS 1.3 always validates strictly.

***

### filterProbePaddingOnReceiveRtp

> **filterProbePaddingOnReceiveRtp**: `boolean`

When true, padding-only RTP is omitted from onReceiveRtp and later media
sequence numbers are compacted. Default false preserves wire RTP events.

***

### ~~forceTurnTCP~~

> **forceTurnTCP**: `boolean`

#### Deprecated

Prefer turn URL transport parameters or turnTransport.

***

### headerExtensions

> **headerExtensions**: `Partial`\<\{ `audio`: [`RTCRtpHeaderExtensionParameters`](../classes/RTCRtpHeaderExtensionParameters.md)[]; `video`: [`RTCRtpHeaderExtensionParameters`](../classes/RTCRtpHeaderExtensionParameters.md)[]; \}\>

***

### iceAdditionalHostAddresses

> **iceAdditionalHostAddresses**: `string`[] \| `undefined`

Add additional host (local) addresses to use for candidate gathering.
Notably, you can include hosts that are normally excluded, such as loopback, vmnet / veth interfaces, etc.
For a family bound by `iceInterfaceAddresses`, addresses other than the bound one are ignored.
An address assigned to a local interface is bound like an enumerated one; any other address
(a 1:1 NAT public address, for example) is gathered over a wildcard socket.

***

### iceCandidatePoolSize

> **iceCandidatePoolSize**: `number`

***

### iceFailover

> **iceFailover**: [`IceFailoverOptions`](IceFailoverOptions.md) \| `undefined`

werift extension. Thresholds of the failover of the selected candidate
pair without an ICE restart (with semi-aggressive nomination or
renomination): how soon a pair is unwritable (`unwritableMinChecks`,
`unwritableTimeout`) and how soon a selected pair that stopped receiving
moves to a backup (`receivingTimeout`, `receivingSwitchingDelay`). Maps
to `IceOptions.failover`; each unset or invalid value keeps its default
(libwebrtc's: 5 checks, 5000 ms, 2500 ms, 1000 ms). The unwritable
thresholds also decide when `connectionState` becomes `disconnected`.

***

### iceFilterCandidatePair

> **iceFilterCandidatePair**: ((`pair`) => `boolean`) \| `undefined`

***

### iceFilterStunResponse

> **iceFilterStunResponse**: ((`message`, `addr`, `protocol`) => `boolean`) \| `undefined`

If provided, is called on each STUN request.
Return `true` if a STUN response should be sent, false if it should be skipped.

***

### iceGatheringCompletion

> **iceGatheringCompletion**: `"standard"` \| `"blocking"`

Whether `setLocalDescription()` waits for ICE candidate gathering. A
compatibility option (see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)): read when
each `setLocalDescription()` call starts, so `setConfiguration()` changes
it from the next call on; another value is a `TypeError`.
`compatibility: "standard"` sets it to `"standard"` when it is not given
(and so does `werift/polyfill`).

- `"blocking"` (default, werift's own behavior): it resolves once
  gathering is done: the host candidates, every TURN allocation and the
  server-reflexive queries of the representative sockets (see
  `iceInterfaceAddresses` and the timeouts above). The local description
  then carries those candidates and, unless other interfaces'
  server-reflexive queries still run, `a=end-of-candidates`; each
  transport's end-of-candidates (`candidate: null`) fires before it
  resolves, unless other interfaces' server-reflexive queries still run:
  then that transport's late candidates and its `null` follow the
  resolve (as before this option existed).
- `"standard"`: W3C webrtc-pc / Trickle ICE (RFC 8838), as browsers do.
  It resolves once the description is applied and gathering started,
  without waiting for any candidate. The ICE credentials, DTLS
  fingerprint / setup, m-lines, MIDs and BUNDLE group of the local
  description are final; its candidates are those already gathered
  (none on a first offer / answer), without `a=end-of-candidates`, and
  `iceGatheringState` is `"gathering"`. Every candidate (host,
  server-reflexive, relay) follows through `onicecandidate` /
  `icecandidate` / `onIceCandidate` and is added to
  `pendingLocalDescription` / `currentLocalDescription` as it arrives
  (W3C "surface the candidate"); end-of-candidates (`candidate: null`)
  comes once, after the last candidate of every ICE transport that
  gathers, when `iceGatheringState` no longer reads `"gathering"`
  (`"complete"`, or `"new"` when a transport added meanwhile, e.g. by
  `addTransceiver()` without BUNDLE, has not gathered yet: it gathers
  with the next description), after that gathering's
  701s and its `icegatheringstatechange` (the W3C order; a peer takes a
  `null` without `sdpMid` as the end of every m-line). Each m-line gets
  its `a=end-of-candidates` when its own transport ends. A `"blocking"`
  transport that ends while a `"standard"` gathering still trickles (the
  mode was changed in between) holds its `null` for that gathering too.
  An ICE restart (`restartIce()`, `createOffer({ iceRestart: true })`, a
  remote restart) replaces the gathering it interrupts without announcing
  its end; the restart's own gathering ends with its own `null`.
  Gathering failures are reported through `icecandidateerror` and
  `onIceGatheringError`, never as a rejection, also those of a new
  BUNDLE owner transport from before the description announced it.
  Such a transport gathers outside the aggregate `iceGatheringState`
  until the answer (the state can read `"complete"` while it still
  gathers). A 701 it recorded is judged with the aggregate gathering:
  when the owner's own gathering ends after the aggregate one, then,
  before the owner's end-of-candidates; when the aggregate gathering had
  already ended at the announcement, at the announcement (the owner may
  still be gathering then; it reports the 701 only once its server
  failed for every socket). A new BUNDLE owner still gathering also
  holds back the end-of-candidates `null`. An answer starts connectivity checks at
  once; candidates that arrive later are paired as they come, and
  `iceConnectionState` becomes `"failed"` once every pair failed,
  neither side can add a candidate and the grace for a late check from
  the peer (`iceIncomingCheckTimeout`) ended.

Validation errors still reject `setLocalDescription()` in both modes.
The timeouts and servers are not changed: a slow TURN server is still
waited for, only not by `setLocalDescription()`. A peer that cannot
trickle waits until every BUNDLE tag and every m-line outside a BUNDLE
group of `localDescription` carries `a=end-of-candidates` (re-checked on
each `icecandidate`; see "Trickle ICE" in the README) and sends it then:
the `null` alone does not come on a renegotiation that starts no
gathering, and `iceGatheringState` `"complete"` does not wait for a new
BUNDLE owner of a renegotiated offer; an
application that sends `localDescription` right after
`setLocalDescription()` without trickling needs `"blocking"`. `createAnswer()` still gathers a new
BUNDLE owner transport a renegotiation needs before it returns (it is
part of the answer it creates).

#### See

 - tests/transport/iceGatheringCompletion.test.ts "resolves before any candidate while the TURN allocation and STUN query hang"
 - tests/transport/iceGatheringCompletion.test.ts "a change applies from the next setLocalDescription()"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
 - tests/transport/iceGatheringCompletion.test.ts "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s with an end-of-candidates held: the replaced gathering announces none"
 - tests/transport/iceGatheringCompletion.test.ts "iceGatheringState stays complete while a new BUNDLE owner gathers; its end-of-candidates marks the end"
 - tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate"
 - tests/transport/iceGatheringCompletion.test.ts "a blocking transport that ends first does not end the candidates of a standard gathering"
 - tests/transport/iceGatheringCompletion.test.ts "compatibility: standard sets standard unless iceGatheringCompletion is given"

***

### iceIncomingCheckTimeout

> **iceIncomingCheckTimeout**: `number` \| `undefined`

Seconds ICE waits for a connectivity check from the peer when it has no
candidate pair of its own to check after both sides ended their
candidates (the peer offered only active TCP candidates, as Firefox does
for ICE-TCP, or none werift can reach). Without a check in that time the
ICE transport fails. With `iceLite`, which sends no checks, ICE waits the
same time whenever it has no candidate pair, also while it still
gathers. The deadline is fixed when the wait begins; once gathering ended
without a socket that could receive a check, ICE fails at once. The
same time, counted from the start of the checks, bounds how long ICE
waits for a late check from the peer after every candidate pair failed
and both sides ended their candidates (the part of the RFC 8863 PAC
timer, which RFC 8863 recommends to be 39.5 s; this default stays 30):
such a check
still connects until then, and ICE fails once it passed. Defaults to 30
when undefined; 0 fails at once.

***

### iceInterfaceAddresses

> **iceInterfaceAddresses**: [`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md) \| `undefined`

Local addresses to bind the ICE UDP host sockets to, per family
(`udp4` / `udp6`).

The address given for a family is the only host address of that family:
its host candidate advertises the address the socket is actually bound
to, even when it is not an enumerated interface address (loopback, tun,
VPN, ...). If the bind fails, the family has no UDP host candidate.
A family left unspecified while the other one is set gathers no
enumerated addresses (only its `iceAdditionalHostAddresses`).

When unset, each enumerated interface address gets a UDP host socket
bound to that address, so connectivity checks leave from the advertised
candidate on multi-NIC hosts. An address whose bind fails is not
advertised. VPN / tunnel interfaces (`tun`, `utun`, `ipsec`, `tap`) are
gathered with a low priority and the default-route address with the
highest: the source address of the route to the configured STUN / TURN
server (without one, no address is preferred and nothing else is probed).
With a STUN server, one more socket per family is bound to the
wildcard address: it advertises no host candidate but maps the route the
OS picks (server-reflexive candidate with `raddr 0.0.0.0`).
`setLocalDescription()` waits only for that socket and the
default-route one; the other interfaces' server-reflexive candidates
trickle through `onicecandidate` before the end-of-candidates `null`.
Set a family to `0.0.0.0` / `::` to gather its enumerated addresses over
wildcard sockets instead.

***

### iceLite

> **iceLite**: `boolean`

Advertise local ICE lite and operate in the controlled role.

***

### iceMessageIntegrity

> **iceMessageIntegrity**: [`MessageIntegrityMode`](../type-aliases/MessageIntegrityMode.md) \| `undefined`

Integrity attributes of the ICE connectivity checks and consent requests
werift sends (RFC 8489 short-term credentials). Applies to ICE transports
created after it is set.
- `undefined` / `"sha1"` (default): MESSAGE-INTEGRITY only. Browsers
  (libwebrtc, Firefox) accept this.
- `"sha256"`: MESSAGE-INTEGRITY-SHA256 only. Only for peers known to
  support it: a peer that does not know the attribute rejects the checks.
- `"both"`: MESSAGE-INTEGRITY followed by MESSAGE-INTEGRITY-SHA256.

Checks and responses from the peer are accepted with either algorithm,
and responses are always signed with the algorithm of the request.

***

### iceNomination

> **iceNomination**: `"semi-aggressive"` \| `"regular"` \| `undefined`

werift extension. How the controlling ICE agent nominates toward a full
ICE peer (`IceOptions.nomination`). `"semi-aggressive"` (default when
undefined, as Chrome): the first pair whose check succeeds is selected at
once and a higher-priority pair that succeeds later replaces it.
`"regular"`: RFC 8445 regular nomination, one nomination after
`iceNominationDelayMs`.

***

### iceNominationDelayMs

> **iceNominationDelayMs**: `number` \| `undefined`

werift extension. With `iceNomination: "regular"`: milliseconds the
controlling ICE agent keeps checking before it nominates a candidate pair,
so a higher-priority candidate trickled shortly after a lower-priority one
succeeded can still be selected. Maps to `IceOptions.nominationDelayMs`:
300 when undefined, 0 nominates the first valid pair at once.

***

### iceOptionIce2

> **iceOptionIce2**: `boolean`

Advertise the `ice2` ice-option (`a=ice-options:trickle ice2`, RFC 8445
§10 / RFC 8839) to declare an RFC 8445 agent. Defaults to false
(`a=ice-options:trickle`). It is only a declaration: werift runs the
RFC 8445 procedures either way. Cannot be changed after construction.

***

### icePasswordPrefix

> **icePasswordPrefix**: `string` \| `undefined`

***

### icePortRange

> **icePortRange**: \[`number`, `number`\] \| `undefined`

Minimum port and Maximum port must not be the same value

***

### iceRenomination

> **iceRenomination**: `boolean`

werift extension. Enable ICE renomination
(draft-thatcher-ice-renomination, as libwebrtc implements it): every
description advertises `a=ice-options:trickle renomination`. When the
remote description advertises `renomination` too, the controlling agent
nominates with the NOMINATION STUN attribute and an increasing value, so
a later, better pair reliably replaces the selection on both sides
(`IceOptions.renomination`). Chrome advertises it only when its SDP is
modified before `setLocalDescription`; as the controlled side it honours
the attribute regardless. Defaults to false.

***

### iceServers

> **iceServers**: [`RTCIceServer`](../type-aliases/RTCIceServer.md)[]

***

### iceStunGatherTimeout

> **iceStunGatherTimeout**: `number` \| `undefined`

Seconds to wait for server-reflexive candidates while gathering.
Defaults to 5 when undefined. With `iceGatheringCompletion: "blocking"`
(the default), `setLocalDescription()` waits for it only on the wildcard
and default-route sockets (see `iceInterfaceAddresses`); with
`"standard"` it does not wait for it at all.

***

### iceTcpPassive

> **iceTcpPassive**: `boolean`

Gather passive (listening) TCP host candidates. Defaults to true.

***

### iceTransportPolicy

> **iceTransportPolicy**: `"all"` \| `"relay"`

***

### iceTurnConnectTimeout

> **iceTurnConnectTimeout**: `number` \| `undefined`

Seconds to wait for a TURN TCP/TLS connection to be established.
Defaults to 8 when undefined. With `iceGatheringCompletion: "blocking"`
(the default), `setLocalDescription()` waits for every TURN allocation.

***

### iceUseDefaultStunServer

> **iceUseDefaultStunServer**: `boolean`

Fall back to the built-in public STUN server (`stun.l.google.com:19302`)
when `iceServers` contains no STUN URL (empty or TURN-only).
Set to false to gather server-reflexive candidates only from the STUN
servers given in `iceServers`. Defaults to true.

***

### iceUseIpv4

> **iceUseIpv4**: `boolean`

***

### iceUseIpv6

> **iceUseIpv6**: `boolean`

***

### iceUseLinkLocalAddress

> **iceUseLinkLocalAddress**: `boolean` \| `undefined`

such as google cloud run

***

### iceUseTcp

> **iceUseTcp**: `boolean`

***

### keyFrameRequestRouting

> **keyFrameRequestRouting**: `"standard"` \| `"fallback"`

Where a PLI / FIR goes when no route has its target SSRC (see
[CompatibilityOptionValues](../variables/CompatibilityOptionValues.md) and [KeyFrameRequestRouting](../type-aliases/KeyFrameRequestRouting.md)).
`setConfiguration()` may change it.
- `"fallback"` (default): the sender whose RTX SSRC it is, else the only video sender.
- `"standard"`: not delivered, as RFC 4585 / RFC 5104 define the target.

Also accepts the names up to v0.27.0: `"compatible"` (= `"fallback"`) and
`"strict"` (= `"standard"`).

***

### maxMessageSize

> **maxMessageSize**: `number`

Advertised local SCTP max-message-size in SDP. Use 0 for unlimited.

***

### midSuffix

> **midSuffix**: `boolean`

***

### mLineReuse

> **mLineReuse**: `"standard"` \| `"aggressive"`

How local SDP marks inactive / stopped m-lines (see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)).
Cannot be changed after construction.
- `"standard"` (default): an accepted `inactive` m-line keeps a non-zero port, as JSEP
  and browsers do. Only rejected (no common codec / remote port 0) or stopped m-lines
  use port 0, and only those negotiated port 0 positions are reused by new transceivers.
- `"aggressive"`: behavior before v0.25.0. `inactive` m-lines are also written with
  port 0, so the remote side treats them as rejected and their positions are reused.

Also accepts the v0.27.0 name `"compatible"` (= `"standard"`).

***

### pendingRtp

> **pendingRtp**: `NonNullable`\<`boolean` \| [`PendingRtpOptions`](../type-aliases/PendingRtpOptions.md) \| `undefined`\>

Queue outbound RTP on each sender until DTLS is connected.
Disabled by default. Pass `true` or `{ enabled: true, maxLength }` to buffer.

***

### retransmissionHistory

> **retransmissionHistory**: [`RetransmissionHistoryOptions`](../type-aliases/RetransmissionHistoryOptions.md)

Bounds of each new sender's NACK retransmission history (werift
extension, [RetransmissionHistoryOptions](../type-aliases/RetransmissionHistoryOptions.md)). Default `{}`: the last
128 media packets, no age limit. For SFU / high-bitrate relays, e.g.
`{ durationMs: 2000, maxPackets: 4096, maxBytes: 8 * 1024 * 1024 }`.
`setConfiguration()` may change it; the new value applies to senders
created afterwards.

#### See

tests/media/retransmissionHistory.test.ts

***

### rtcpMuxPolicy

> **rtcpMuxPolicy**: `"require"`

***

### sctp

> **sctp**: `object`

SCTP outbound packet MTU used for DATA chunk fragmentation.

#### mtu

> **mtu**: `number`

***

### sped?

> `optional` **sped?**: `boolean`

Opt-in SPED (DTLS handshake embedded in ICE Binding).
Omit or false: ICE completes, then DTLS starts (current serial path).
true: this PeerConnection only overlaps ICE checks with DTLS 1.3 handshake.
Requires explicit DTLS 1.3 in `dtls.protocolVersions`
(`dtls.protocolVersions` defaults to empty / DTLS 1.2 only).
Cannot be combined with `dtls.helloRetryRequest: true`
(SPED uses ICE-authenticated address validation, not a DTLS cookie).
Both are validated by the constructor and `setConfiguration()`, which
throw synchronously and leave the configuration unchanged.

***

### transceiverPairing

> **transceiverPairing**: `"standard"` \| `"byKind"`

How a remote offer's m-sections are paired with local transceivers that
have no MID yet (see [CompatibilityOptionValues](../variables/CompatibilityOptionValues.md)). Cannot be changed
after construction.
- `"byKind"` (default): behavior up to v0.27.0. Any unassociated,
  non-stopped transceiver of the same kind is paired (the one at the same
  m-line index first), whatever created it. In glare (perfect negotiation)
  the remote offer can take over a transceiver created with
  `addTransceiver(kind, { direction: "sendonly" })` and its direction
  becomes `sendrecv`.
- `"standard"`: RFC 8829 (JSEP) section 5.10, as browsers do. An
  m-section whose MID no transceiver has is associated only with an
  unassociated, non-stopped transceiver of the same kind that
  `addTrack()` created (or one a rollback promoted to that, JSEP 4.1.8.2),
  and only when the m-section is `sendrecv` or `recvonly`. A transceiver
  created by `addTransceiver()` (with or without a track, also after
  `replaceTrack()` or a later `addTrack()` reusing it) is never paired:
  the offer gets a new transceiver, and the local one keeps its direction
  and `mid === null` until a local offer negotiates it. Use it for the
  perfect negotiation pattern and for code written for browsers.

***

### turnTlsOptions

> **turnTlsOptions**: [`TlsConnectionOptions`](../type-aliases/TlsConnectionOptions.md) \| `undefined`

***

### turnTransport

> **turnTransport**: `"tcp"` \| `"tls"` \| `"udp"` \| `undefined`

***

### turnUdpFamily

> **turnUdpFamily**: `4` \| `6` \| `undefined`

Preferred IP family of the TURN/UDP socket, applied only when the TURN
server is a hostname. Ignored for an IP literal server, whose own family
always selects the socket. Defaults to 4 when undefined.

***

### warp?

> `optional` **warp?**: `object`

WARP early outbound and encrypted-media buffering policy.
- `allowEarlyServerData` (default false): the DTLS server may send
  application data / media before the SDP fingerprint is verified.
  Requires [PeerConfig.sped](#sped) `true` and DTLS 1.3; the constructor
  and `setConfiguration()` throw synchronously otherwise.
- `earlyMediaPolicy` (default `"drop"`): `"buffer"` retains inbound
  encrypted media received before authentication (bounded) instead of
  dropping it. Inbound data is never delivered before authentication.
- `sendBeforeNomination` (default false): once the DTLS handshake is
  done on this side (the DTLS client right after its Finished) and the
  peer is authenticated, send application data and media on a valid
  candidate pair (its own connectivity check succeeded) instead of
  waiting for ICE nomination and consent (RFC 8445 §12.1, SPED
  draft-00 §3.1.2.2). Applies only until a selected pair exists; never
  during an ICE restart or on relay pairs. A peer that drops data
  arriving before its own nomination only loses it like any packet loss
  (SCTP retransmits). Requires [PeerConfig.sped](#sped) `true`; the
  constructor and `setConfiguration()` throw synchronously otherwise.
`setConfiguration()` merges these fields and applies them to every open
DTLS transport, including ones a pending description prepared.

#### allowEarlyServerData?

> `optional` **allowEarlyServerData?**: `boolean`

#### earlyMediaPolicy?

> `optional` **earlyMediaPolicy?**: `"buffer"` \| `"drop"`

#### sendBeforeNomination?

> `optional` **sendBeforeNomination?**: `boolean`
