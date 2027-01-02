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
- `"standard"` (default): each RTCPeerConnection generates its own certificate, as browsers do.
  All DTLS transports of that connection share it. A peer that learns one connection's
  certificate cannot reuse it against another connection (see docs/security/post-quantum.md).
  Generating one costs about 0.2 ms of CPU per connection.
- `"process"` (the default up to v0.29.3): one certificate shared by every RTCPeerConnection
  in the process, so their `a=fingerprint` values are identical. Anyone who connects once
  gets that certificate, and its key protects every other connection of the process.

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

> **dtls**: `Partial`\<\{ `cipherSuites?`: readonly [`CipherSuites`](../type-aliases/CipherSuites.md)[]; `experimentalPeerAuthentication?`: [`DtlsPeerAuthentication`](../type-aliases/DtlsPeerAuthentication.md); `helloRetryRequest?`: `boolean`; `hybridKeyShares?`: [`DtlsHybridKeyShares`](../type-aliases/DtlsHybridKeyShares.md); `keyExchange?`: [`DtlsKeyExchange`](../type-aliases/DtlsKeyExchange.md); `keys`: [`DtlsKeys`](../type-aliases/DtlsKeys.md); `maxEarlyAppDataBytes?`: `number`; `maxEarlyAppDataRecords?`: `number`; `protocolVersions`: readonly [`DtlsVersion`](../enumerations/DtlsVersion.md)[]; \}\>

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

RTP header extensions offered per kind.

- An explicit `id` is kept as given. It must be an integer in 1-255,
  the IDs RFC 8285 §5 allows in `a=extmap` (0 is padding; 4096-4351 are
  offer/answer-only and never sent), and two different URIs must not use
  the same `id`, in one kind or across audio and video (one ID means one
  URI in a BUNDLE group). The constructor and `setConfiguration` throw a
  `TypeError` otherwise and leave the configuration unchanged. The same
  URI may use different explicit IDs in audio and video.
- IDs 1-14 are sent in the one-byte header form, which every receiver
  supports. When a sender negotiates an ID of 15-255, all its packets use
  the two-byte form (RFC 8285 §4.3), so the elements werift writes do
  not mix the forms in one stream. Without negotiated
  `a=extmap-allow-mixed`, the stream keeps one form: one-byte unless an
  ID above 14 or a long SDES value needs two-byte, and forwarded elements
  that do not fit that form are omitted. With `a=extmap-allow-mixed`, a
  forwarded packet whose element does not fit one-byte alone uses the
  two-byte form. A forwarded packet in an RFC 3550 generic profile is
  rebuilt in the stream's RFC 8285 form so negotiated MID / TWCC /
  abs-send-time elements are stamped; the opaque generic extension block
  is not carried in that form. Prefer 1-14 for peers that may not read
  the two-byte form.
- A packet forwarded from another connection is sent with the extensions
  negotiated here only, matched by URI (see
  [PeerConfig.rtpHeaderExtensionMode](#rtpheaderextensionmode)). List every URI to forward.
- An extension without `id` gets one: the explicit `id` of the same URI
  if there is one, else the ID this connection already gave that URI
  (same kind first), else the smallest ID no other URI uses or reserves
  (audio first, then video). One URI therefore gets one ID in both kinds,
  as in Chrome, and `setConfiguration` does not renumber extensions in
  use. An ID that `setConfiguration` drops stays reserved for its URI.
  More than 14 URIs get IDs above 14 (two-byte form); more than 255
  throw a `TypeError`.
- A new m-line fits these IDs to the session: a URI another m-line of the
  same kind uses keeps that ID, and a configured ID that another URI of
  the session holds (also one the peer chose in its offer) moves to a
  free ID, so one ID never names two URIs in the BUNDLE group.
- The given objects are copied; their `id` is not modified.
- `setConfiguration({ headerExtensions })` replaces both lists: a kind the
  input leaves out is cleared (pass both kinds to keep one). IDs of the
  previous configuration stay reserved for that call only; transceivers
  already created keep their lists, and new m-lines are fitted to the
  session as described above, so a cleared or dropped URI's ID is not
  reused within the session.

To keep the IDs of werift 0.x releases before this rule (all extensions
numbered 1, 2, ... in audio then video order), pass those IDs explicitly.

#### See

 - tests/issue/googleMeetInterop.test.ts "明示した extension ID は offer の extmap にそのまま出る"
 - tests/issue/googleMeetInterop.test.ts "ID を明示しない同じ URI は audio と video で同じ ID になり、別の URI は別の ID になる"
 - tests/issue/googleMeetInterop.test.ts "異なる URI が同じ ID を明示した構成と 1〜255 の整数でない ID は TypeError になり、config は変わらない ($name)"
 - tests/issue/googleMeetInterop.test.ts "ID 15 以上の extension を交渉した送信は two-byte header で送られ、受信側で URI どおりに解釈される"
 - tests/issue/googleMeetInterop.test.ts "setConfiguration で外した URI の ID は、新しく足した URI に振られない"
 - tests/issue/googleMeetInterop.test.ts "answer した後に足した m-line は、交渉済みの extension ID を使う"
 - tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts "構成の extension ID は 1〜255 で明示 ID と使用中の ID を保ち、拒否は仕様どおりで何も変えない"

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

### iceConnectivityCheckTiming

> **iceConnectivityCheckTiming**: [`ConnectivityCheckTimingOptions`](ConnectivityCheckTimingOptions.md) \| `undefined`

werift extension. Timing of UDP ICE connectivity checks
(`IceOptions.connectivityCheckTiming`): a candidate pair is checked every
`intervalMs` (default 200, stretched to 20ms × the pairs still being
checked) and fails after `timeoutMs` (default 7500) without an answer.
TCP checks, consent and failover backup probes keep their own deadlines.
`timeoutMs` also applies to nominations; see `iceNomination` for how long
`"regular"` retries them.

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

If provided, is called on eligible authenticated Binding Requests.
Return `true` if a STUN response should be sent, false if it should be skipped.

***

### iceGatheringCompletion

> **iceGatheringCompletion**: `"standard"` \| `"blocking"`

Whether `setLocalDescription()` waits for ICE candidate gathering. A
compatibility option: `compatibility: "standard"` (and so
`werift/polyfill`) sets `"standard"` unless it is given;
`setConfiguration()` changes it from the next `setLocalDescription()`.

- `"blocking"` (default): resolves once the host candidates, every TURN
  allocation and the representative server-reflexive queries are done;
  the description carries them.
- `"standard"` (W3C webrtc-pc / RFC 8838, as browsers): resolves once
  the description is applied, before any candidate. Every candidate
  trickles through `icecandidate` and is added to the local
  description; the end-of-candidates `null` comes once, last. Gathering
  failures are events, never a rejection.

A peer that cannot trickle uses `"blocking"` or the wait in "Trickle
ICE" of the README.

#### See

 - tests/iceGatheringCompletion/acceptance.test.ts "(blocking, the default) 2.1: setLocalDescription() still waits for the TURN allocation"
 - tests/transport/iceGatheringCompletion.test.ts "resolves before any candidate while the TURN allocation and STUN query hang"
 - tests/transport/iceGatheringCompletion.test.ts "trickled candidates are added to localDescription"
 - tests/transport/iceGatheringCompletion.test.ts "with two transports end-of-candidates comes once, after the last candidate"
 - tests/transport/iceGatheringCompletion.test.ts "a TURN authentication failure is an icecandidateerror, not a rejection"
 - tests/transport/iceGatheringCompletion.test.ts "a change applies from the next setLocalDescription()"
 - tests/transport/iceGatheringCompletion.test.ts "compatibility: standard sets standard unless iceGatheringCompletion is given"
 - tests/transport/iceGatheringCompletion.test.ts "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s while it gathers: end-of-candidates still comes once"
 - tests/pbt/gatheringEnd/gatheringEndProperty.test.ts "fixed: %s with an end-of-candidates held: the replaced gathering announces none"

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
without a socket that could receive a check, ICE fails at once. It also
bounds, from the start of the checks, the wait for a late check after
every candidate pair failed (in the role of the RFC 8863 PAC timer).
Defaults to 30 when undefined; 0 fails at once.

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
With a STUN server, one more socket per family (the IPv4 one may be
only a fallback, see `iceWildcardStunSocket`) is bound to the wildcard
address: it advertises no host candidate but maps the route the OS picks
(server-reflexive candidate with `raddr 0.0.0.0`).
`setLocalDescription()` waits only for that socket and the
default-route one (for every host socket when there is neither); the other interfaces' server-reflexive candidates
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
`iceNominationDelayMs`. If its responses are lost it is retried on the
same pair for up to three transactions, then the ICE transport fails,
independently of `iceIncomingCheckTimeout`: about 22.5s after the first
nomination with the default `iceConnectivityCheckTiming`.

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

UDP port range `[min, max]` of the ICE sockets, shared by every ICE
transport. Minimum port and Maximum port must not be the same value.
See `iceWildcardStunSocket` for the sockets that use it.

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

Even when false, a controlling agent that moved off a selected pair that
stopped working (`iceFailover`) sends NOMINATION next to USE-CANDIDATE
from then on, so that a peer such as Pion follows it to a lower-priority
pair. A selection, also the first one after an ICE restart, then takes one
more round trip.

***

### iceServers

> **iceServers**: [`RTCIceServer`](../type-aliases/RTCIceServer.md)[]

***

### iceStunGatherTimeout

> **iceStunGatherTimeout**: `number` \| `undefined`

Seconds to wait for server-reflexive candidates while gathering.
Defaults to 5 when undefined. `setLocalDescription()` waits for it only
on the wildcard and default-route sockets (see `iceInterfaceAddresses`),
and only with `iceGatheringCompletion: "blocking"`.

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
Defaults to 8 when undefined.

***

### iceTurnTcpFallbackDelayMs

> **iceTurnTcpFallbackDelayMs**: `number` \| `false` \| `undefined`

werift extension. Milliseconds after the start of a `turn:` (UDP) URL's
allocation at which its TCP fallback starts while UDP has not completed
(`IceOptions.turnTcpFallbackDelayMs`). Defaults to 500 when undefined;
`0`: together with UDP; `false`: only once UDP failed, about 6.4 s where
UDP is blocked. With `iceNomination: "regular"`, which moves no selection
while werift is controlling (without negotiated renomination), undefined means `false`.
A negative or non-finite value, or one above 2147483647, counts as
`undefined`.

UDP succeeding first gives the server's only relay candidate. When TCP
succeeds first, its candidate is used at once and UDP goes on: a UDP
relay that succeeds later comes through `icecandidate` with a higher
priority and the connection moves to it, unless the controlling peer does
not replace its selection (`iceNomination: "regular"`, an ICE-lite peer).
The TURN server then holds two allocations per URL until the connection
closes or restarts ICE, the TCP one as a failover backup. Gathering
completes only once UDP succeeded or failed (about 6.4 s where UDP is
blocked); `setLocalDescription()` with
`iceGatheringCompletion: "blocking"` does not wait for that. With
`iceNomination: "regular"` here the first allocation is the only one.

The TURN server may keep the allocation of an attempt cancelled before
its Allocate response was processed until its lifetime ends. While TCP
starts early, a UDP URL gets no fallback when the same server and
credential are also configured with `?transport=tcp`; with `false` (also
undefined with `iceNomination: "regular"`) it still falls back once UDP
failed, a second TCP allocation. `setConfiguration()` changes it for the ICE transports
created afterwards.

***

### iceUdpRecvBufferSize

> **iceUdpRecvBufferSize**: `number` \| `undefined`

werift extension. Requested OS receive buffer size (`SO_RCVBUF`), in
bytes, of each UDP socket ICE opens for this connection: the host
sockets, the wildcard sockets of server-reflexive gathering and the TURN
over UDP sockets. TCP / TLS sockets are not affected. Unset
(`undefined`, the default) keeps the OS default.

An integer from 1 to 2147483647; anything else makes the constructor and
`setConfiguration()` throw a `RangeError` and changes nothing.

It is a request, not a guarantee. Linux clamps it to `net.core.rmem_max`
(raise that sysctl to go beyond it), raises a very small value to its
minimum, and reports twice the value it set. macOS and BSD have other
limits and may refuse a value; a refusal is logged and the socket keeps
the OS value. The size is per socket, so the memory it may take grows
with the number of local addresses, TURN servers and ICE transports.

With `setConfiguration()`:
- a new value applies to the ICE transports created afterwards, never to
  an existing one;
- an ICE restart does not apply it either: the transport keeps its UDP
  sockets and the values it was created with;
- an explicit `undefined` does not unset a value given before.

***

### iceUdpSendBufferSize

> **iceUdpSendBufferSize**: `number` \| `undefined`

werift extension. As `iceUdpRecvBufferSize`, for the send buffer
(`SO_SNDBUF`; the Linux limit is `net.core.wmem_max`). The two are
independent: either can be given or updated alone.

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

### iceWildcardStunSocket

> **iceWildcardStunSocket**: `"auto"` \| `"always"` \| `"fallback"`

When an ICE transport opens the IPv4 wildcard STUN socket (see
`iceInterfaceAddresses`) in addition to its host sockets. It has no
effect on the IPv6 wildcard STUN socket.

- `"auto"` (default): as `"fallback"` with `icePortRange`, as `"always"`
  without it.
- `"always"`: always opened, taking a port of the `icePortRange`.
- `"fallback"`: only when no IPv4 host socket could be bound, or
  when the OS sends to the STUN / TURN servers from an address without a
  host socket (an excluded interface). This saves one socket (port)
  per ICE transport otherwise. A remote candidate routed from such an
  address opens it as well; when it arrives after gathering, no candidate
  is signaled for the socket, so a peer behind a NAT may need an ICE
  restart (it signals the candidate) or `"always"`. A DNAT to another
  local address needs `"always"`.

When the path to a peer behind a NAT leaves through another public
address than the path to the STUN server (a VPN), use a TURN server.

Like `icePortRange`, a change by `setConfiguration()` applies to the ICE
transports created afterwards, not to an ICE restart of an existing one.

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

### retransmissionBudget

> **retransmissionBudget**: [`RetransmissionBudgetOptions`](../type-aliases/RetransmissionBudgetOptions.md)

Bitrate and age limits of each new sender's NACK retransmissions (werift
extension, [RetransmissionBudgetOptions](../type-aliases/RetransmissionBudgetOptions.md)). Default `{}`: no limit.
The limit is per sender, not per transport. `setConfiguration()` may
change it; the new value applies to senders created afterwards.

#### See

tests/media/retransmissionBudget.test.ts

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

### rtpHeaderExtensionMode

> **rtpHeaderExtensionMode**: [`RtpHeaderExtensionMode`](../type-aliases/RtpHeaderExtensionMode.md)

How each new sender sends the header extensions of packets given to
`sendRtp()` or received on its track (werift extension,
[RtpHeaderExtensionMode](../type-aliases/RtpHeaderExtensionMode.md)). `setConfiguration()` may change it; the
new value applies to senders created afterwards
(`RTCRtpSender.rtpHeaderExtensionMode` changes one sender).
- `"standard"` (default): for WebRTC peers, also when an SFU forwards a
  received track. Every packet carries the sender's own MID / RID / TWCC /
  abs-send-time. Other extensions both connections negotiated are sent
  under this connection's ID for the same URI; those it did not negotiate
  and a generic RFC 3550 profile block are dropped. A stream keeps one
  RFC 8285 form unless `a=extmap-allow-mixed` was negotiated, so elements
  outside that form are dropped too.
- `"passthrough"`: for a receiver of your own that reads data the SDP does
  not describe. As `"standard"`, but unnegotiated elements keep their ID
  (dropped if this connection uses that ID), a generic RFC 3550 profile
  block is sent unchanged on a packet without werift's extensions (no TWCC
  sequence, so the bandwidth estimator does not see it), and an element
  that does not fit one-byte switches its packet to two-byte, also when the
  peer did not offer `a=extmap-allow-mixed` (RFC 8285 §6).

`RTCRtpSender.getDroppedHeaderExtensionStats()` counts what was dropped.

#### See

 - tests/media/rtpSender.test.ts "rtpHeaderExtensionMode は既定 standard で、指定した値が新しい sender に渡り、setConfiguration 後は以降の sender に使われる"
 - tests/media/headerExtensionForwarding.test.ts

***

### sctp

> **sctp**: `object`

SCTP outbound packet MTU used for DATA chunk fragmentation.

#### mtu

> **mtu**: `number`

***

### sendQueue

> **sendQueue**: [`SendQueueOptions`](../type-aliases/SendQueueOptions.md)

Limits of each new sender's paced (GCC) send queue (werift extension,
[SendQueueOptions](../type-aliases/SendQueueOptions.md)). Default `{}`. `setConfiguration()` may change
it; the new value applies to senders created afterwards.

#### See

tests/media/sendQueue.test.ts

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
