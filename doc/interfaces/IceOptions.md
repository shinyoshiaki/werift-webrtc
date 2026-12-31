[**werift**](../README.md)

***

[werift](../globals.md) / IceOptions

# Interface: IceOptions

## Properties

### additionalHostAddresses?

> `optional` **additionalHostAddresses?**: `string`[]

Host addresses gathered in addition to the enumerated ones. For a family
bound by `interfaceAddresses`, addresses other than the bound one are
ignored.

***

### connectivityCheckTiming?

> `optional` **connectivityCheckTiming?**: [`ConnectivityCheckTimingOptions`](ConnectivityCheckTimingOptions.md)

Timing of UDP connectivity checks. A pair is checked every `intervalMs`
(default 200, stretched to 20 ms × the pairs still being checked) and
fails after `timeoutMs` (default 7500) without an answer, also when the
check nominates. This is the fixed interval of libwebrtc and pion/ice,
not the backoff from 500 ms of RFC 8445 §14.3. TCP checks are sent once
with a 3 s timeout, regardless of this option.

#### See

ConnectivityCheckTimingOptions

***

### failover?

> `optional` **failover?**: [`IceFailoverOptions`](IceFailoverOptions.md)

Thresholds of the failover of the selected pair without an ICE restart
(semi-aggressive nomination or renomination, full ICE, not ICE-TCP), and
of the `disconnected` state of every non-ICE-lite agent.
Each unset or invalid value keeps its default, which follows libwebrtc.
See [IceFailoverOptions](IceFailoverOptions.md).

***

### filterCandidatePair?

> `optional` **filterCandidatePair?**: (`pair`) => `boolean`

#### Parameters

##### pair

[`CandidatePair`](../classes/CandidatePair.md)

#### Returns

`boolean`

***

### filterStunResponse?

> `optional` **filterStunResponse?**: (`message`, `addr`, `protocol`) => `boolean`

Called for eligible authenticated Binding Requests; return false to skip the response.

#### Parameters

##### message

[`Message`](../classes/Message.md)

##### addr

readonly \[`string`, `number`\]

##### protocol

[`Protocol`](Protocol.md)

#### Returns

`boolean`

***

### forceTurn?

> `optional` **forceTurn?**: `boolean`

***

### iceLite

> **iceLite**: `boolean`

Advertise and operate as an ICE lite agent.

***

### incomingCheckTimeout?

> `optional` **incomingCheckTimeout?**: `number`

Seconds `connect()` waits for a connectivity check from the peer when it
has no candidate pair of its own to check after both sides ended their
candidates: the peer offered only active TCP candidates (RFC 6544), or
none this agent can reach. A check from the peer adds a peer-reflexive
pair and the connection proceeds; without one, `connect()` fails when the
time runs out. An ICE-lite agent, which sends no checks, waits the same
time whenever it has no candidate pair, also while it still gathers. The
deadline is fixed when the wait begins; once the local gathering ended
without a socket that could receive a check, `connect()` fails at once.
It also bounds, from the start of `connect()`, the wait for a late check
after every pair failed (in the role of the RFC 8863 PAC timer).
Defaults to 30; 0 fails at once.

#### See

tests/pbt/checkListGrace/checkListGraceProperty.test.ts "猶予の内に相手が check を始めれば接続し、猶予の後か始めなければ猶予の後に失敗する"

***

### interfaceAddresses?

> `optional` **interfaceAddresses?**: [`InterfaceAddresses`](../type-aliases/InterfaceAddresses.md)

Local addresses to bind the UDP host sockets to, per family.

The address given for a family (`udp4` / `udp6`) is the only host
address of that family: its UDP host candidate advertises the address and
port the socket is actually bound to, even when the address is not among
the enumerated network interfaces (loopback, tun, ...), and its TCP host
candidates use it too. Other enumerated addresses of that family are not
gathered. If the bind fails, the family has no UDP host candidate.

A family left unspecified while the other one is set gathers no
enumerated addresses (only its `additionalHostAddresses`).

Without any family set, every enumerated address gets its own UDP host
socket bound to that address (an IPv6 link-local one with its zone), so
the socket's packets leave from the advertised candidate address even on
a host with several network interfaces. An address whose bind fails, or
whose sends fail, loses only its own candidate; the other addresses are
unaffected. An `additionalHostAddresses` entry that is not assigned to a
local interface (a 1:1 NAT public address, for example) is gathered over
a wildcard socket. The enumerated addresses include costly networks (VPN
/ tunnel interfaces: `ipsec`, `tun`, `utun`, `tap`) with a low local
preference; `vmnet` / `veth` interfaces are excluded. The default-route
address gets the highest local preference, so checks start with the path
the OS uses: the source address of the route to the first configured
STUN / TURN server that resolves in the family and has a route (UDP
`connect()`, no packet is sent). A family without such a server has no
default-route address: no other address (no public one) is probed in
its place, and its host candidates keep the gathering order. With a STUN
server, a wildcard socket per family maps the route the
OS picks (see `stunServers`).

A family set to the wildcard address (`0.0.0.0` / `::`) gathers its
enumerated and additional addresses over wildcard sockets instead;
the wildcard address itself is never advertised.

***

### localPasswordPrefix?

> `optional` **localPasswordPrefix?**: `string`

***

### messageIntegrity?

> `optional` **messageIntegrity?**: [`MessageIntegrityMode`](../type-aliases/MessageIntegrityMode.md)

Integrity attributes of the connectivity checks and consent requests this
agent sends (short-term credentials, RFC 8489):
- `"sha1"` (default): MESSAGE-INTEGRITY only, what every browser accepts.
- `"sha256"`: MESSAGE-INTEGRITY-SHA256 only. A peer that does not know
  the comprehension-required 0x001C attribute rejects such checks (420
  or no answer), so use it only with a peer known to support it.
- `"both"`: MESSAGE-INTEGRITY followed by MESSAGE-INTEGRITY-SHA256.

Received requests and responses are accepted with either algorithm, and
a response is always signed with the algorithm of its request
(MESSAGE-INTEGRITY-SHA256 when the request carried it, RFC 8489 §9.1.3).

***

### nomination?

> `optional` **nomination?**: `"semi-aggressive"` \| `"regular"`

How the controlling agent nominates toward a full ICE peer when
renomination is not in use (see `renomination`).

- `"semi-aggressive"` (default, as libwebrtc / Chrome): a check carries
  USE-CANDIDATE while no pair is selected and for every pair that
  outranks the selected one. The first pair whose check succeeds is
  selected at once; checks of higher-priority pairs go on, and one that
  succeeds later replaces the selection. Consent checks of the selected
  pair carry USE-CANDIDATE as well.
- `"regular"`: RFC 8445 §8.1.1 regular nomination. Checks carry no
  USE-CANDIDATE. After `nominationDelayMs` (or end-of-candidates),
  the agent nominates the best valid pair and never replaces it. If all responses
  are lost, it tries up to three USE-CANDIDATE transactions on that
  pair before rejecting connect(), independently of incomingCheckTimeout.
  With the default UDP timing (`connectivityCheckTiming`) this takes
  about 22.5 s (formerly 4.65 s) from the first nomination. A failed live re-check
  of an accepted provisional path takes about 7.5 s, and up to 15 s
  while the peer's checks still arrive on it.

Toward an ICE-lite peer the first valid pair is nominated in either mode.

***

### nominationDelayMs?

> `optional` **nominationDelayMs?**: `number`

With `nomination: "regular"`: milliseconds the controlling agent keeps
checking before it nominates (RFC 8445 §8.1.1 regular nomination). The
default semi-aggressive nomination does not wait. Counted from the later of the first
valid pair and the last pair added that outranks the best valid pair, so
a higher-priority candidate trickled shortly after a lower-priority one
succeeded can still be selected. Once both sides signalled
end-of-candidates and no higher-priority pair is still being checked, the
best valid pair is nominated at once. Defaults to 300; 0 nominates the
best valid pair as soon as one exists. A negative or non-finite value
falls back to the default.

***

### portRange?

> `optional` **portRange?**: \[`number`, `number`\]

UDP ports `[min, max]` the host, wildcard STUN and TURN/UDP sockets and
the passive TCP listeners are bound within; any free port when unset.
Agents may share a range. By default the IPv4 wildcard STUN socket is
then opened only as a fallback, see [IceOptions.wildcardStunSocket](#wildcardstunsocket).

***

### renomination?

> `optional` **renomination?**: `boolean`

Renomination (draft-thatcher-ice-renomination, as libwebrtc implements
it). When enabled the agent advertises `a=ice-options:renomination`
(packages/webrtc). When the peer advertised it too, the controlling agent
nominates with the NOMINATION attribute (0xC001) and an increasing value
instead of USE-CANDIDATE: it nominates the first valid pair, keeps
checking higher-priority pairs and renominates a better one when its
check succeeds. This replaces `nomination` for that session.

The controlled agent always honours the NOMINATION attribute: it selects
the pair with the largest value. Defaults to false.

Even without it, a controlling agent that moves off a selected pair that
stopped working (see `failover`) sends NOMINATION next to USE-CANDIDATE
from then on. Ordinary checks then carry neither, as with negotiated
renomination, so each selection, also the first one after an ICE restart,
takes one more round trip for the nominating check.

***

### stunGatherTimeout?

> `optional` **stunGatherTimeout?**: `number`

Seconds to wait for server-reflexive candidates while gathering.
Defaults to 5. Where UDP is blocked these STUN queries are never answered,
so the wait always runs to the timeout; agents that must not stall on such
networks can lower it.

`gatherCandidates()` waits only for the representative sockets' queries
(see `stunServers`); the other host sockets' queries continue up to this
timeout in the background and end-of-candidates follows them.

***

### ~~stunServer?~~

> `optional` **stunServer?**: readonly \[`string`, `number`\]

#### Deprecated

Use [IceOptions.stunServers](#stunservers). Kept as their first entry.

***

### stunServers?

> `optional` **stunServers?**: (readonly \[`string`, `number`\])[]

STUN servers queried while gathering, in priority order. Every IPv4 UDP
host socket queries each of them in parallel; equal mappings are
advertised once, different ones (a NAT that maps per destination) each.

Without `interfaceAddresses`, each family with a STUN server also gets a
UDP socket bound to the wildcard address that advertises no host
candidate: the OS picks its route (a full-tunnel VPN, an interface the
host sockets do not cover), and its server-reflexive candidates carry
the related address `0.0.0.0` / `::` (the IPv4 one may be
only a fallback, see `wildcardStunSocket`). The IPv4 wildcard socket queries
every server, the IPv6 one only the IPv6 literal servers. It checks only
the remote candidates whose route leaves from an address no UDP host
socket is bound to, so a peer on a covered path learns no
peer-reflexive candidate from it.

`gatherCandidates()` returns once the representative sockets answered or
`stunGatherTimeout` ran out: the wildcard sockets and the host socket of
the default-route address (every host socket when a family has neither).
The other host sockets' server-reflexive candidates trickle through
`onIceCandidate`, and `localCandidatesEnd` follows the last of them
(`waitForLocalCandidatesEnd()`), so an interface that cannot reach the
STUN server does not delay the description.

Merged with the deprecated `stunServer`: the singular one comes first,
duplicates are dropped (see [normalizeIceServerOptions](../functions/normalizeIceServerOptions.md)).

***

### stunServerUrls?

> `optional` **stunServerUrls?**: [`StunServerUrl`](../type-aliases/StunServerUrl.md)[]

The application's names (URLs) of [IceOptions.stunServers](#stunservers), by
address. Metadata only, reported in IceServerRef.urls of
`Connection.onIceCandidateError`; replaced together with the STUN
servers (see [mergeIceServerOptions](../functions/mergeIceServerOptions.md)).

***

### tcpPassive?

> `optional` **tcpPassive?**: `boolean`

Gather passive TCP host candidates (opens a listening TCP server per
interface). Defaults to true. Send-only agents that never accept inbound
connections can set this false to avoid the listener while still gathering
active TCP candidates.

***

### turnConnectTimeout?

> `optional` **turnConnectTimeout?**: `number`

Seconds to wait for a TURN TCP/TLS connection to be established.
Defaults to 8.

***

### ~~turnPassword?~~

> `optional` **turnPassword?**: `string`

#### Deprecated

Use [TurnServerOptions.password](../type-aliases/TurnServerOptions.md#password) of [IceOptions.turnServers](#turnservers).

***

### ~~turnServer?~~

> `optional` **turnServer?**: readonly \[`string`, `number`\]

#### Deprecated

Use [IceOptions.turnServers](#turnservers). Kept as their first entry.

***

### turnServers?

> `optional` **turnServers?**: [`TurnServerOptions`](../type-aliases/TurnServerOptions.md)[]

TURN servers allocated on while gathering, in priority order. Each one
gets its own allocation with its own credential and transport; one that
fails or times out does not stop the others. Gathering ends when the
slowest allocation completes or fails (`turnConnectTimeout` bounds a
TCP/TLS connection, the STUN transaction timeout an unanswered request).
The allocation of a UDP server includes its TCP fallback, which follows
the UDP failure or `turnTcpFallbackDelayMs`: gathering waits for the
first of the two that succeeds, and a UDP allocation that goes on beside
TCP may add a relay candidate later, before end-of-candidates.
Relay candidates rank by the transport used to reach the server: UDP
above TCP above TLS.
`turnTlsOptions`, `turnUdpFamily`, `turnConnectTimeout`,
`turnTcpFallbackDelayMs`, `portRange` and `interfaceAddresses` apply to
every TURN server.

Merged with the deprecated `turnServer` / `turnUsername` /
`turnPassword` / `turnTransport`: the singular one comes first,
duplicates are dropped and an entry without username / password is
ignored (see [normalizeIceServerOptions](../functions/normalizeIceServerOptions.md)).

***

### turnTcpFallbackDelayMs?

> `optional` **turnTcpFallbackDelayMs?**: `number` \| `false`

Milliseconds after the start of a TURN server's UDP allocation at which
the TCP fallback starts while UDP has not completed. Applies to the
`transport: "udp"` entries of `turnServers`.

- a positive value (500 when `undefined`): UDP goes on beside TCP; UDP
  failing earlier starts TCP at once. An authenticated allocation takes
  at least two round trips, so a delay below twice the round-trip time
  makes a TCP allocation although UDP works.
- `0`: UDP and TCP start together.
- `false`: TCP starts only once UDP failed, about 6.4 s where UDP is not
  answered. Also the default with `nomination: "regular"`, which never
  moves from a TCP relay to a slower UDP one while the agent is
  controlling (while controlled, or with negotiated `renomination`, it
  may): a number starts TCP early there too.

A negative or non-finite value, or one above 2147483647, counts as
`undefined`.

- UDP succeeds first: it gives the server's only relay candidate and TCP
  is cancelled.
- TCP succeeds first: its relay candidate is used at once and UDP goes
  on. `gatherCandidates()` does not wait for it, but end-of-candidates
  does (about 6.4 s where UDP is not answered). When UDP succeeds too, it
  adds a second relay candidate with a higher priority, and a selection
  that may still be replaced moves to it. The server then holds two
  allocations until the agent closes or restarts: the TCP one stays as a
  failover backup.

The connection stays on TCP when the controlling agent does not replace
its selection (`nomination: "regular"` or a peer that nominates once), or
when either agent is ICE-lite. With `nomination: "regular"` on this agent
the first allocation that succeeds is the only one, and the other attempt
is cancelled.

A cancelled attempt that allocated all the same is deleted on the server;
one cancelled before its Allocate response was processed may stay there
until its lifetime ends (600 s requested).

While TCP starts early (a delay applies), a UDP entry gets no fallback
when `turnServers` also has a `transport: "tcp"` entry of the same
address (compared as text), username and password: that entry allocates
over TCP by itself, and gathering waits for both. With `false` (also
unset with `nomination: "regular"`) the UDP entry still falls back once
UDP failed, which makes a second TCP allocation.

#### See

 - tests/ice/turn-tcp-fallback-delay.test.ts
 - tests/ice/turn-tcp-then-udp.test.ts
 - tests/ice/turn-late-relay.test.ts

***

### turnTlsOptions?

> `optional` **turnTlsOptions?**: [`TlsConnectionOptions`](../type-aliases/TlsConnectionOptions.md)

Applied to every TLS TURN server.

***

### ~~turnTransport?~~

> `optional` **turnTransport?**: `"tcp"` \| `"tls"` \| `"udp"`

#### Deprecated

Use [TurnServerOptions.transport](../type-aliases/TurnServerOptions.md#transport) of [IceOptions.turnServers](#turnservers).

***

### turnUdpFamily?

> `optional` **turnUdpFamily?**: `4` \| `6`

Preferred IP family of a TURN/UDP socket, applied (to every TURN server)
only when the server is a hostname. Ignored for an IP literal server,
whose own family always selects the socket. Defaults to 4.

***

### ~~turnUsername?~~

> `optional` **turnUsername?**: `string`

#### Deprecated

Use [TurnServerOptions.username](../type-aliases/TurnServerOptions.md#username) of [IceOptions.turnServers](#turnservers).

***

### udpRecvBufferSize?

> `optional` **udpRecvBufferSize?**: `number`

Requested OS receive buffer size (`SO_RCVBUF`), in bytes, of each UDP
socket this agent opens for ICE: the host sockets, the wildcard sockets
(see `stunServers`) and the TURN over UDP sockets. TCP / TLS sockets are
not affected. An integer from 1 to 2147483647; anything else makes the
`Connection` constructor throw a `RangeError`. Unset keeps the OS default.

It is a request, not a guarantee. Linux clamps it to `net.core.rmem_max`
(raise that sysctl to go beyond it), raises a very small value to its
minimum, and reports twice the value it set. macOS and BSD have other
limits and may refuse a value; a refusal is logged and the socket keeps
the OS value. The size is per socket, so the memory it may take grows
with the number of local addresses, TURN servers and agents.

An ICE restart keeps the UDP host and wildcard sockets, so their sizes.

***

### udpSendBufferSize?

> `optional` **udpSendBufferSize?**: `number`

As `udpRecvBufferSize`, for the send buffer (`SO_SNDBUF`; the Linux limit
is `net.core.wmem_max`). The two are independent.

***

### useDefaultStunServer?

> `optional` **useDefaultStunServer?**: `boolean`

Whether the built-in public STUN server (stun.l.google.com:19302) is used
when no STUN server is given. Defaults to true; false gathers no
server-reflexive candidate unless a STUN server is set.

***

### useIpv4

> **useIpv4**: `boolean`

***

### useIpv6

> **useIpv6**: `boolean`

***

### useLinkLocalAddress?

> `optional` **useLinkLocalAddress?**: `boolean`

***

### useTcp

> **useTcp**: `boolean`

***

### wildcardStunSocket?

> `optional` **wildcardStunSocket?**: `"auto"` \| `"always"` \| `"fallback"`

When the IPv4 wildcard STUN socket (see `stunServers`) is opened in
addition to the host sockets. It has no effect on the IPv6 one.

- `"auto"` (default): as `"fallback"` with `portRange`, as `"always"`
  without it.
- `"always"`: at every gathering, taking a port of the `portRange`.
- `"fallback"`: only when the IPv4 UDP host sockets (kept by an ICE
  restart or new) do not cover the route to the STUN / TURN servers: none
  is bound, or the OS sends to the servers from an address without a host
  socket (an excluded interface). Otherwise the host sockets query the
  STUN servers and one socket (port) per agent is saved. An unknown route (no
  server resolves or is routed) counts as covered. A covering host socket
  that does not reach the STUN server is not replaced: the server is
  reported as not reached (701).
  It is also opened, until a pair is selected, for an IPv4 UDP remote
  candidate routed from an address without a host socket. Known while
  gathering (an answerer), the socket is gathered as usual. Added later,
  it only sends checks and no candidate is signaled for it, so a peer
  behind a NAT that drops packets from unknown addresses is not reached
  before an ICE restart, which keeps the socket and signals its candidate.
  A DNAT to another local address needs `"always"`.

No value reaches such a peer when the path to it leaves through another
public address than the path to the STUN server: use a TURN server.
