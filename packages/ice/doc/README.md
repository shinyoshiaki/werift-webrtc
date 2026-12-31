**werift-ice**

***

# werift-ice

ICE/STUN-client/TURN-client Implementation for TypeScript  
based on aioice

The TURN client is exercised against the local `werift-ice-server`
reference TURN server over UDP, TCP, and TLS (`turns:`) control transports.

## TURN server endpoint selection

- One allocation keeps one concrete server endpoint for its lifetime. Allocate
  retries, Refresh, CreatePermission, ChannelBind, Send indications and
  ChannelData never look the hostname up again.
- UDP: the socket family comes from an IP literal server address. For a
  hostname it comes from `udpFamily` (`IceOptions.turnUdpFamily`,
  `PeerConfig.turnUdpFamily` in `werift`), default `4`, and the hostname is
  resolved in that family. `udpFamily` is ignored for an IP literal.
- TCP/TLS: the endpoint is the peer the stream connected to
  (`Transport.remoteAddress`); the hostname is not resolved again. TLS still
  verifies the certificate against the configured hostname. SNI is sent only
  when `tlsOptions.servername` is set.
- `TurnProtocol.configuredServer` always holds the configured address.
  `TurnProtocol.server` is the server the allocation lives on (the configured
  one unless the Allocate was redirected, see below); the resolved endpoint
  is `TurnProtocol.serverEndpoint`.

## TURN TCP fallback

A `transport: "udp"` TURN server whose UDP allocation fails is tried over TCP
on the same address. Without an answer UDP fails after about 6.4 seconds.
`IceOptions.turnTcpFallbackDelayMs` (`PeerConfig.iceTurnTcpFallbackDelayMs` in
`werift`) sets when TCP starts while UDP is still running, so that networks
that block UDP do not wait for that failure:

- `undefined` (default): 500 milliseconds after UDP. A negative or non-finite
  value, or one above 2147483647, counts as `undefined`.
- A number: that many milliseconds after UDP, or at once when UDP fails
  earlier; `0` starts both together. An authenticated allocation takes at
  least two round trips, so a delay below twice the round-trip time makes a
  TCP allocation on a working but slow UDP path.
- `false`: TCP starts only after the UDP failure.
- UDP succeeding first gives the server's only relay candidate, and TCP is
  cancelled.
- TCP succeeding first gives a relay candidate at once, and UDP goes on. When
  UDP succeeds too, it adds a second relay candidate that outranks the TCP one
  (see below), and the selected pair moves to it. Both allocations are kept
  until `close()` or `restart()`; the TCP one is a failover backup.
- `gatherCandidates()` returns with the first success. End-of-candidates
  (`localCandidatesEnd`, `waitForLocalCandidatesEnd()`) follows the end of the
  UDP attempt, about 6.4 seconds after its start without an answer.
- The connection stays on TCP when the controlling agent does not replace its
  selection (regular nomination) or an agent is ICE-lite. A peer that was
  never told the UDP candidate (no trickle ICE) learns it as peer-reflexive
  from the checks sent through it; a werift peer then moves as well.
- With `nomination: "regular"`, `undefined` means `false`: while the agent is
  controlling it never moves a selection, so a TCP relay selected first would
  stay. (While controlled it follows the peer's nominations, and negotiated
  `renomination` moves selections too, but neither is certain when gathering
  starts.) With a number the first allocation that
  succeeds is the only one and the other attempt is cancelled.
- A TURN server passes only datagrams from IP addresses the agent sent to. A
  controlled agent therefore checks every pair of the new relay that outranks
  the selection once, 20 ms apart, so that the controlling peer's checks
  arrive whatever unreachable candidates it also signalled.
- Both failing is reported once (`onIceCandidateError`); UDP failing after TCP
  succeeded is not reported. `close()` and `restart()` cancel every running
  attempt at once.
- A cancelled attempt that allocated all the same is deleted on the server (see
  [Releasing the TURN allocation on close](#releasing-the-turn-allocation-on-close)).
  One cancelled before its Allocate response was processed may stay there
  until its lifetime ends (600 seconds requested).
- While TCP starts early, a UDP entry gets no fallback when `turnServers` has
  a `transport: "tcp"` entry with the same address (compared as text),
  username and password. Gathering then still waits for the UDP entry to fail.
  With `false` (also `undefined` with `nomination: "regular"`) the UDP entry
  still falls back once UDP failed, which makes a second TCP allocation.

Relay candidates rank by the transport actually used to reach the TURN server,
UDP above TCP above TLS, with or without this option and also for servers
configured with `transport: "tcp"` / `"tls"`. The candidate's own `transport`
is `"udp"` in every case. Relays stay below host, server-reflexive and
peer-reflexive candidates.

## UDP socket buffer sizes

`udpRecvBufferSize` / `udpSendBufferSize` of `IceOptions` (in bytes) request the OS
receive / send buffer size (`SO_RCVBUF` / `SO_SNDBUF`) of the UDP sockets one
`Connection` opens. Both are optional and independent; unset keeps the OS
default.

```ts
const connection = new Connection(true, {
  udpRecvBufferSize: 4 * 1024 * 1024,
  udpSendBufferSize: 1024 * 1024,
});
```

- Applied to the host sockets, the wildcard sockets of server-reflexive
  gathering and the TURN over UDP sockets, not to TCP / TLS sockets.
  `createTurnClient()` takes the same two options, used only with
  `transport: "udp"`.
- An integer from 1 to 2147483647. Anything else makes the `Connection`
  constructor throw a `RangeError` (`createTurnClient()` rejects with it).
- The value is a request. Linux clamps it to `net.core.rmem_max` /
  `net.core.wmem_max` (raise these sysctls to go beyond them), raises a very
  small one to its minimum, and reports twice the value it set. macOS and BSD
  have other limits and may refuse a value; a refusal is logged
  (`DEBUG=werift*`) and the socket keeps the OS value.
- The size is per socket: a connection opens one per local address, wildcard
  family and TURN server.
- The values are fixed when the `Connection` is created: `setIceServers()` keeps
  them, and an ICE restart keeps the UDP host and wildcard sockets. In `werift`,
  `PeerConfig.iceUdpRecvBufferSize` / `iceUdpSendBufferSize` set them, and a
  `setConfiguration()` change applies to the ICE transports created afterwards.

## TURN 300 (Try Alternate)

An Allocate answered with `300 (Try Alternate)` is retried against its
`ALTERNATE-SERVER` (RFC 8656 §7.4, RFC 8489 §10):

- Same transport protocol and the same username/password. The alternate
  starts with an unauthenticated Allocate and its own 401 realm/nonce; the
  previous server's realm/nonce are not reused.
- After the redirect, the allocation and every later Refresh,
  CreatePermission, ChannelBind and data packet are pinned to the alternate.
- When a 300 carries several `ALTERNATE-SERVER` attributes (e.g. one per IP
  family), the first one the socket's IP family can reach is used.
- UDP keeps the same socket. An alternate of the other IP family only fails
  with `AddressFamilyMismatch` when no listed alternate matches.
- TCP/TLS (via `createTurnClient`) close the stream and connect to the
  alternate. TLS validates the alternate's certificate against
  `ALTERNATE-DOMAIN` when present, otherwise against the name the original
  server is validated with (`tlsOptions.servername`, else the configured
  host). `new TurnProtocol(...)` over a stream needs the `reconnect` option to
  follow a redirect.
- Only Allocate is redirected. A redirect fails with `TurnRedirectError`
  (`reason`: `missing-alternate`, `loop` for a server already tried by this
  Allocate, including the resolved IP of a configured host name, `too-many-redirects` beyond `maxAllocateRedirects` (default 3),
  or `unsupported-transport`).

## Releasing the TURN allocation on close

- `TurnProtocol.close()` (and so `Connection.close()` and an ICE restart,
  which allocates afresh) deletes the allocation on the server with a
  `Refresh` of `LIFETIME` 0 (RFC 8656 §8.1) before it closes the socket, over
  UDP, TCP and TLS. The same local port can then allocate again at once
  instead of getting 437 (Allocation Mismatch) or no answer.
- It waits for the answer for 500 ms at most, a 438 (Stale Nonce) retry
  included. An error response, a send error or a lost connection ends the
  wait early. Several allocations are released in parallel, so
  `Connection.close()` does not take longer with more TURN servers.
- Refresh, permission and channel requests, relayed data and events stop as
  soon as `close()` is called.
- The deletion is best effort and never makes `close()` reject. If the
  request or its answer is lost, or if `close()` runs before the Allocate
  response was processed, the server may keep the allocation until its
  lifetime ends. A server may also answer before it deletes: coturn 4.19.2
  keeps rejecting the same 5-tuple with 437 for about one second after its
  success response. ICE gathering then falls back to TCP as before.
- With `portRange`, a TURN/UDP allocation of an ICE restart waits for the
  previous allocation's release (500 ms at most), because that one still
  occupies a port of the range. Host and server-reflexive candidates do not
  wait.

## Connectivity check timing

UDP connectivity checks (live and provisional checklists) are sent at a fixed
interval, as in libwebrtc and pion/ice, not with the exponential backoff of
RFC 8445 §14.3:

- A pair is checked every 200 ms until it answers and fails after 7.5 s. The
  interval is stretched to 20 ms × the pairs still being checked (40 pairs:
  800 ms), so many pairs do not send faster; the timeout is not.
- Every check is a new transaction, counted in `requestsSent`. Its RTT is
  exact, and an answer slower than the interval is still accepted.
- A check from the peer on a pair whose own check is in flight triggers the
  next check at once (RFC 8445 §7.3.1.4). A pair that receives checks but
  never an answer fails within twice the timeout.
- TCP checks are unchanged: one send with a 3 s timeout.
- Override with `IceOptions.connectivityCheckTiming` (`intervalMs`,
  `timeoutMs`, at most 60 s each; `PeerConfig.iceConnectivityCheckTiming` in
  `werift`). For example, `{ timeoutMs: 15_000 }` waits as long as libwebrtc.

### How long connection and recovery can take

By default an unanswered UDP pair fails after 7.5 s, formerly 1.55 s. With no reachable pair, the 30 s incoming-check grace runs
from the start of `connect()`, alongside the checks. With
`incomingCheckTimeout: 0`, a single unreachable pair costs the full 7.5 s.

With `nomination: "regular"`, the controlling agent retries the same pair
if the peer may already have selected it. Losing all replies to the first
USE-CANDIDATE transaction costs 7.5 s before the next attempt. Losing all
three causes rejection after about 22.5 s from the first nomination
(previously 4.65 s), even with default grace. A failed live re-check of an
accepted provisional path costs about 7.5 s, and up to
15 s while the peer's checks still arrive on it.

Backup probes retain their deadlines. A restored path can take about 6 s
longer to rediscover when an ordinary connectivity check times out before
the next retry. At the longest retry interval, that sequence can take
7.5 s + 16 s. See `docs/design/connectivity-check-timing.md` for measurements.

## MESSAGE-INTEGRITY-SHA256 (RFC 8489)

Connectivity checks and consent requests use the ICE short-term credential
(`ice-pwd`) as the HMAC key with either integrity attribute:

- Receiving: `parseMessage(data, key)` verifies `MESSAGE-INTEGRITY` (HMAC-SHA1)
  and `MESSAGE-INTEGRITY-SHA256` (HMAC-SHA256, truncated to 16-32 bytes in
  steps of 4). When both are present only `MESSAGE-INTEGRITY-SHA256` is
  verified (RFC 8489 §9.1.4); a malformed truncation length is rejected.
  Attributes after `MESSAGE-INTEGRITY` other than `MESSAGE-INTEGRITY-SHA256` /
  `FINGERPRINT`, and after `MESSAGE-INTEGRITY-SHA256` other than
  `FINGERPRINT`, are ignored (RFC 8489 §14.5 / §14.6).
  `Message.integrityAlgorithm` tells which one a message is signed with.
  Responses signed with only SHA-256 are accepted over UDP, TCP and TURN.
- Responding: a Binding success or error response is signed with
  `MESSAGE-INTEGRITY-SHA256` when the request carried it, otherwise with
  `MESSAGE-INTEGRITY` (RFC 8489 §9.1.3).
- Sending: `IceOptions.messageIntegrity` (`PeerConfig.iceMessageIntegrity` in
  `werift`) selects `"sha1"` (default), `"sha256"` or `"both"`. The default
  stays SHA-1 because `MESSAGE-INTEGRITY-SHA256` (0x001C) is a
  comprehension-required attribute that libwebrtc / Firefox do not implement
  for ICE: a peer that does not know it can reject the check (420) or drop it.
  Use `"sha256"` / `"both"` only with peers known to support it.
- Building messages: `Message.addMessageIntegritySha256(key, length = 32)`,
  or `addIntegrity(key, mode)` for the attributes `mode` selects, in the order
  `MESSAGE-INTEGRITY` -> `MESSAGE-INTEGRITY-SHA256` -> `FINGERPRINT`.
  `TransactionRequestOptions.integrityAlgorithm` passes the choice to
  `Protocol.request()`.

The `ice2` ice-option (RFC 8445 §10) is only a declaration and does not
negotiate SHA-256. `Connection.setRemoteIceOptions()` records the remote
`a=ice-options` tokens and `Connection.remoteIce2` reports `ice2`; werift
already runs the RFC 8445 procedures, so no token changes its behavior.

Incoming connectivity checks require a known local ufrag in a colon-separated
USERNAME and a valid MESSAGE-INTEGRITY or MESSAGE-INTEGRITY-SHA256. Invalid
requests are silently dropped rather than answered with 400 or 401.

Not covered here:

- TURN long-term credentials follow the server: a challenge with
  `PASSWORD-ALGORITHMS` (RFC 8489 §9.2.5) is answered with the first of MD5 /
  SHA-256 it lists, `PASSWORD-ALGORITHM(S)` and `MESSAGE-INTEGRITY-SHA256`; one
  without it (coturn, pion/turn) with `MESSAGE-INTEGRITY` and the MD5 key.
  `USERHASH` (username anonymity) is not implemented, so a nonce cookie
  announcing it is not retried.

## Consent freshness (RFC 7675)

- The selected pair gets a consent check every 4–6 s (5 s × 0.8–1.2, measured
  between request starts; every 900 ms while the pair is weak, see "The
  selected pair's liveness"). Each check is sent once (no retransmission)
  with a fresh transaction ID.
- A check's transaction stays open for 30 s (`CONSENT_TIMEOUT`), whatever the
  RTT estimate: a later check does not cancel it, so a response that arrives
  after the next check (an RTT that rose after the selection, an RTT longer
  than the interval, responses out of order) still refreshes the consent, as
  §5.1 allows ("the response may be for a previous request"). At most
  `CONSENT_MAX_OUTSTANDING_REQUESTS` (35: 30 s of the 900 ms failover weak
  interval, plus one) are open at once; beyond that the oldest one ends, so a
  limit never ends a request that can still be answered within 30 s.
- The response must come from the pair's remote address, with a valid
  MESSAGE-INTEGRITY (the remote password), for the current selected pair,
  remote generation and consent session. The current RTT of the pair is taken
  from the newest request answered.
- 30 s without such a response, consent expires: the agent stops sending on
  the pair (`failed`, or failover's grace), and every open consent transaction
  is discarded, so a response that arrives later does not bring consent back.
  `close()`, an ICE restart and a new selection discard them as well.

## Failover of the selected pair (no ICE restart)

With semi-aggressive nomination (the default) or negotiated renomination,
a full ICE agent keeps checking one backup pair per local socket after the
selection, as libwebrtc (Chrome) keeps pinging its connections, and moves
the selection to a working backup when the selected pair stops answering,
without an ICE restart (TURN server down, NAT rebinding, Wi-Fi ↔ cellular,
a path broken in one direction).

- Backups: one pair per local socket (a UDP socket, whose host and
  server-reflexive candidates share one path, or a TURN allocation over UDP /
  TCP / TLS): its highest-priority pair that did not fail, above or below the
  selection and whatever the role. On the selected pair's own socket it is a
  pair to another remote address, so the agent also fails over when only
  the remote side of the path breaks (the peer's host goes away while its
  relay still answers); after such a move only the old remote address waits
  for its 3 responses. One exception: a controlling agent leaves the pairs
  that outrank the selection on its socket to the checks that move the
  selection up; those are retried after 1, 2, 4, 8, 16 s and then every
  16 s, and checked at once when the selection is unwritable with no
  writable backup. A backup that never answers (5 checks and 5 s) or receives
  nothing for 30 s fails and the next pair of its socket follows, up to 3
  pairs; then the socket starts again from its best pair after 1, 2, 4, 8,
  16 s, and then every 16 s for as long as the selection lasts, so a path
  that comes back after a long outage is found again. Candidates gathered or trickled after the selection still form
  backup pairs, and one that outranks a socket's backup replaces it. Backups are checked without a nomination, every 900 ms
  until they answered 3 times (and while a check goes unanswered), then
  every 2.5 s (0.8–1.2 times), without waiting for a check still in
  flight. Until a backup answered, its response timeout is 3 s
  (`BACKUP_UNKNOWN_RTT_RESPONSE_TIMEOUT`, libwebrtc's `DEFAULT_RTT`).
- The selected pair is checked by the consent checks (every 4–6 s). While it
  is weak they are sent every 900 ms: after an unanswered check, and as soon
  as nothing (response, request or data) was received for 2.5 s, so an idle
  pair is checked about every 2.5 s, from the first check after a selection
  on. Checks keep this pacing while earlier
  ones still wait for a response: a slow response is
  never cancelled and still counts, and a dead high-RTT path is still told
  within the bound (about 8.7 s with an RTT of 1.2 s). A check counts as
  unanswered at its RTT-based deadline, but its transaction stays open for
  30 s as every consent check's does (see "Consent freshness" below), so a
  late response (a busy event loop, a delayed path) still counts. The 900 ms
  pacing of a weak selected pair is shorter than the 4 s minimum of RFC 7675
  §5.1; it follows libwebrtc, which checks a weak selected connection the same
  way, and applies only while the pair is weak (in every mode that sends
  consent checks, see "The selected pair's liveness"). The pair is unwritable once 5
  checks in a row went unanswered and 5 s passed since its last response
  (libwebrtc's `CONNECTION_WRITE_CONNECT_FAILURES` /
  `CONNECTION_WRITE_CONNECT_TIMEOUT`), about 5–10 s after the path broke.
  A controlling agent with a receiving backup usually moves before that, by
  the receiving state (see "Choosing the selected pair" below).
- Controlling agent: it then nominates the best writable backup (one that is
  not weak first) with the next `NOMINATION` value, next to `USE-CANDIDATE`
  unless renomination was negotiated; the selection, consent and application
  data move to it when the peer answers. The old pair stays a backup of its
  socket, and the selection moves back to that socket only after it answered
  3 checks in a row. This also holds when the old pair answers again while
  the failover nomination is in flight: the nomination is not withdrawn (the
  peer may already have taken it), and when it succeeds the selection moves
  and the old socket waits for its 3 responses.
- Peers that follow the move: a controlled agent has to move with the
  nomination, or it keeps sending on the dead path. Some follow
  `USE-CANDIDATE` only to a higher-priority pair, and a backup usually has a
  lower one. So from its first failover on, across ICE restarts, a
  controlling agent sends `NOMINATION` (0xC001) with increasing values next to
  `USE-CANDIDATE` even when `renomination` was not negotiated (beyond
  draft-thatcher-ice-renomination, which negotiates it first). The attribute is
  comprehension-optional: a peer that does not know it ignores it. From then on
  a separate check nominates, as with negotiated renomination, so a selection
  (also the first one after an ICE restart) takes one more round trip. Before
  a failover nothing changes. In tests, Chrome, werift and pion/ice v4.2.3 and
  later moved to the backup. Firefox and earlier pion/ice versions stayed on
  the old path: the peer's data stops until that path works again or an ICE
  restart, and werift may stay `connected` meanwhile, because the peer still
  answers its checks on the backup. Detect the silence in the application if
  you need to restart ICE sooner.
- Stopped receiving (libwebrtc's `receiving` and `receiving_switching_delay`):
  the controlling agent does not wait for the unwritable rule once the
  selected pair has not been receiving for 1 s (from the later of 2.5 s of
  silence and one of its checks going unanswered); it moves to a backup that
  is receiving, about 4 s after a path broke both ways. The switch, its hold
  and the backup it picks (receiving state, priority, RTT) are described in
  "Choosing the selected pair". An idle pair whose checks are answered, a
  slow path whose checks are answered before their deadline, a shorter loss
  burst and a break of one direction only (the peer's data still arrives)
  keep the unwritable rule.
- A path reported gone fails over at once (as libwebrtc drops the
  connections of a port that is gone): the protocol's `onPathBroken` makes
  the monitored pairs on it unwritable until one of their checks is
  answered again. A UDP socket reports a routing error of a send
  (`ENETUNREACH`, `EHOSTUNREACH`, `ENETDOWN`, `EHOSTDOWN`, `EADDRNOTAVAIL`,
  `EPERM`: `PATH_BROKEN_SEND_ERRORS`) for that remote address; STUN messages
  are always sent with a completion callback (`TransportSendOptions.confirm`)
  and application data one datagram per 100 ms per socket
  (`DATA_SEND_CONFIRM_INTERVAL_MS`), so a route that goes away while data
  flows is seen within about 100 ms. A TURN allocation reports every path of
  it (`TurnProtocol.onAllocationLost`) when its TCP / TLS connection to the
  server closes, a Refresh fails, or the server cannot be reached. The
  selected pair is then checked at the weak interval, so a path that comes
  back is seen within about 1 s. A path that is gone without an error (a
  remote host that went away, a firewall that drops) still takes the
  receiving / unwritable rules.
- A role change (role-conflict repair) cancels the checks in flight that
  carry the old role, backups' and the selected pair's consent requests
  alike; they are not counted as unanswered, and monitoring goes on under
  the new role.
- Controlled agent: it monitors the same way but never nominates; it follows
  the peer's nomination and the pair the peer sends data on. While its
  selected pair is down or stopped receiving, a nomination as strong as the
  selection's
  (USE-CANDIDATE again) of a valid pair moves the selection at once, without
  waiting for data, as libwebrtc's controlled agent ranks writability first.
- State: `disconnected` while the selected pair is unwritable and no backup
  is writable, back to `connected` only once the selected pair works again:
  it answers again, or the selection moved to a backup (a backup that merely
  answers again does not end `disconnected`). When the selected pair's
  consent expires (30 s, RFC 7675) nothing more is sent on it and it is not
  checked again: with no writable backup the agent is `failed`; with one it
  is `disconnected` and waits up to 10 s
  (`FAILOVER_CONSENT_EXPIRED_GRACE`) for the selection to move to a backup
  (its own failover nomination, or the peer's when controlled), then fails.
  An ICE restart recovers a `failed` agent.
- Not covered (no backup checks, no grace: `failed` when consent expires):
  regular nomination (`nomination: "regular"`; RFC 8445 §8.1.1 allows no
  other pair without an ICE restart), ICE-TCP selections (a closed selected
  TCP connection fails the agent at once) and ICE-lite on either side. Except
  for a local ICE-lite agent, these still tell a dead selected pair as
  `disconnected` (see "The selected pair's liveness").
- The constants are exported from `iceBase.ts`
  (`WEAK_OR_STABILIZING_WRITABLE_CONNECTION_PING_INTERVAL`,
  `STABLE_WRITABLE_CONNECTION_PING_INTERVAL`,
  `CONNECTION_WRITE_CONNECT_FAILURES`, `RECEIVING_SWITCHING_DELAY`, ...),
  with their libwebrtc names.
- Thresholds (`IceOptions.failover`, `PeerConfig.iceFailover` in `werift`),
  after libwebrtc's `RTCConfiguration` fields; each unset or invalid value
  keeps its default:

  | Option | Default | libwebrtc |
  | --- | --- | --- |
  | `unwritableMinChecks` | 5 | `ice_unwritable_min_checks` |
  | `unwritableTimeout` (ms) | 5000 | `ice_unwritable_timeout` |
  | `receivingTimeout` (ms) | 2500 | `receiving_timeout` |
  | `receivingSwitchingDelay` (ms) | 1000 | `receiving_switching_delay` |

  ```ts
  new Connection(true, {
    failover: { receivingTimeout: 1000, receivingSwitchingDelay: 0 },
  });
  ```

  Lower values fail over sooner, and also on a shorter loss burst.

## The selected pair's liveness (`disconnected` in every mode)

The selected pair's liveness (the weak 900 ms consent pacing, the unwritable
rule and the `disconnected` state of the failover section) applies to every
agent that sends consent checks, also where failover does not: regular
nomination, an ICE-lite peer (an SFU such as mediasoup or Janus) and an
ICE-TCP selected pair whose path breaks without a FIN / RST. With no backup to
move to, the agent is `disconnected` once the selected pair is unwritable
(5 unanswered checks and 5 s since its last response: about 5–10 s after the
path broke, as Chrome; worst case below), back to the state it replaced at the next valid
consent response, and `failed` 30 s after the last one (RFC 7675, no grace).

The slowest detection is a cut right after an answer: the next check waits
the longest consent interval, 6 s after the answered check was sent, i.e.
6 s − RTT after the cut. Outside failover's scope a check still unanswered
after 900 ms makes the pacing weak (as libwebrtc pings a connection whose
ping is not answered yet), so the fifth check is sent 3.6 s later, 9.6 s −
RTT after the cut. No check counts as unanswered when it is sent or before
its answer could have come back: the first at its RTT-based deadline D
(`consentResponseTimeoutMs`: 500 ms for a measured RTT up to 150 ms, 1 s
while the RTT is unknown, `2 × RTT + 200 ms` above), a check sent once one
already counted at libwebrtc's conservative estimate `2 × RTT` (at least
100 ms, at most D). A check whose deadline passes after a check sent later
was answered is not counted (it says nothing about the path any more). So
the slowest detection is 9.6 s + RTT after the cut (fake-timer matrix:
within 10 s up to an RTT of 400 ms; 10.8 s at 1.2 s, 11.3 s at 1.7 s), and
four lost checks followed by one answered in time never make the pair
`disconnected`. That is also what keeps a slow but healthy path, or one
whose RTT just rose above its estimate, from being mistaken for a lost one.
(A worst case within 10 s on slower paths would need checking a silent
healthy pair more often than every 4–6 s, or counting checks before their
answer could come back.)
Inside failover's scope silence shortens it to about 7 s. The 5 unanswered checks and 5 s thresholds are `IceOptions.failover`.

- Only consent responses make the pair writable. Media or data silence never
  makes it unwritable: a receive-only or muted stream whose consent checks
  are answered stays `connected`. Inside failover's scope silence also makes
  the next check come sooner (about every 2.5 s); outside it the checks keep
  the 4–6 s consent interval while each is answered within 900 ms; a check
  still waiting after 900 ms (a lost path, or an RTT above 900 ms) brings the
  next one 900 ms after it, until an answer comes. An
  application does not need a receive-inactivity heuristic to detect a lost
  path.
- `disconnected` changes nothing on the wire: consent is still fresh, so
  application data is still sent until it expires.
- Against an ICE-lite peer the controlling agent's consent checks carry
  `USE-CANDIDATE`, also those at the weak interval.
- The thresholds are those of `IceOptions.failover` (`unwritableMinChecks`,
  `unwritableTimeout`, `receivingTimeout`).
- A local ICE-lite agent sends no consent checks and never becomes
  `disconnected` (unchanged).

## Choosing the selected pair (receiving state, priority, RTT)

Within the failover scope above, a controlling agent compares its selection
with each backup in the order of libwebrtc's ICE controller
(`BasicIceController::ShouldSwitchConnection`), each time a check, consent
check or backup check is answered or goes unanswered:

1. A backup that is not writable is never switched to; a writable one wins
   over a selection that is not (the failover above).
2. Receiving state: a pair is not receiving once nothing was received on it
   for 2.5 s (`receivingTimeout`, `WEAK_CONNECTION_RECEIVE_TIMEOUT`) and a
   check sent to it went unanswered. A receiving backup wins over a selection that is not
   receiving only once the selection has not been receiving for 1 s
   (`receivingSwitchingDelay`, `RECEIVING_SWITCHING_DELAY`, libwebrtc's `receiving_switching_delay`):
   the decision is checked again then, and a selection that answered or
   received data meanwhile stays. After such a move the old pair waits for
   its 3 responses, as after a failover. A pair counts as not receiving from
   the later of the two conditions (2.5 s of silence, the unanswered check),
   so a selected path that breaks is left about 3.5 s after its last received
   packet when the check goes unanswered in time (2.5 s, then 1 s), and 1 s
   after the unanswered check when that is confirmed later (the hold is never
   shorter than 1 s). A switch made within the hold (for example by RTT) is
   not a failover: the old pair is not demoted.
3. Priority: a higher-priority pair wins (the moves up of semi-aggressive
   nomination and renomination, as before).
4. RTT: between pairs of equal priority (for example relays on two TURN
   servers) the selection moves only to a pair whose smoothed RTT is at least
   10 ms lower (`RTT_SWITCH_MIN_IMPROVEMENT`, libwebrtc's `kMinImprovement`).
   The smoothed RTT (`CandidatePair.smoothedRtt`) is the median of the last 5
   samples (`RTT_SMOOTHING_SAMPLES`) and needs 3 of them
   (`RTT_SMOOTHING_MIN_SAMPLES`), so one outlier never causes a switch.
   `getStats()`'s `currentRoundTripTime` stays the last sample.

Each move nominates the new pair (`USE-CANDIDATE` with semi-aggressive
nomination, the next `NOMINATION` value with renomination, both after a
failover without negotiated renomination). A controlled
agent never switches by itself: it follows the peer's nominations and, between
equal ones, the pair the peer sends data on. The network cost libwebrtc also
compares (Wi-Fi / cellular) is not known in Node.js and is not used, and the
RTT values are constants (not options).

## pion TURN interop (opt-in)

Default `npm test` skips third-party TURN tests. To exercise werift ICE against
[pion/turn](https://github.com/pion/turn) in Docker (dynamic free UDP port, plus a TCP-control-connection server on a free TCP port exported as `PION_TURN_TCP_PORT`):

```bash
# Recommended: start → run tests → always docker compose down (trap)
npm run test:pion-turn --workspace packages/ice

# Or manually:
eval "$(./packages/ice/scripts/run-pion-turn.sh --print-env)"
# exports: PION_TURN_HOST, PION_TURN_PORT, PION_TURN_USERNAME, PION_TURN_PASSWORD, ...
PION_TURN_HOST="$PION_TURN_HOST" PION_TURN_PORT="$PION_TURN_PORT" \
  PION_TURN_USERNAME="$PION_TURN_USERNAME" PION_TURN_PASSWORD="$PION_TURN_PASSWORD" \
  npm test --workspace packages/ice -- pion-turn
./packages/ice/scripts/run-pion-turn.sh --down
```

| Env | Required | Default |
|-----|----------|---------|
| `PION_TURN_HOST` | yes (opt-in gate) | set by script (`127.0.0.1`) |
| `PION_TURN_PORT` | no | script dynamic port / `3478` |
| `PION_TURN_USERNAME` | no | `username` |
| `PION_TURN_PASSWORD` | no | `password` |
| `PION_TURN_PUBLIC_IP` | no | `127.0.0.1` |

Scripts: `packages/ice/scripts/run-pion-turn.sh`  
Compose: `packages/ice/docker/pion-turn/` (`network_mode: host`, free `UDP_PORT`), `packages/ice/docker/pion-turn-tcp/` (free `TCP_PORT`)
