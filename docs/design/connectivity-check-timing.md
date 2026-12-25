# Connectivity check timing

UDP connectivity checks of `packages/ice` go out at a fixed interval, as in
libwebrtc and pion/ice, and a pair fails after 7.5 s without an answer. Before,
a pair was abandoned after five sends and 1.55 s.

## Policy

`connectivityCheckTiming` in `packages/ice/src/connectivityCheck.ts` is the
one policy of the live checklist (`Connection`) and the provisional one
(`ProvisionalChecklist`):

| | Value |
| --- | --- |
| Interval of one UDP pair | `max(200 ms, 20 ms × pairs in Waiting or In-Progress)` |
| Timeout of one UDP pair | 7.5 s from its first check, whatever the number of pairs |
| ICE-TCP | sent once, 3 s (unchanged) |
| Configuration | `IceOptions.connectivityCheckTiming` / `PeerConfig.iceConnectivityCheckTiming`: `intervalMs`, `timeoutMs`, clamped to 60 s |

- **Every check is a transaction of its own** (`PairCheck`), not a
  retransmission. An answer belongs to exactly one request, so its RTT is
  exact also when it is longer than the interval, and an answer to any earlier
  request still counts until the pair fails. USE-CANDIDATE and the ICE role are
  decided anew for each one. `requestsSent` counts them; `retransmissionsSent`
  only counts the repeats of a nomination.
- **The load term keeps the rate of the checklist bounded.** Without it 100
  pairs would repeat 500 checks per second. With it the repeats of the whole
  checklist stay at about 50 per second (one per 20 ms), next to the first
  checks of new pairs, which werift starts at the same rate, and triggered
  checks. It is read again for every check, so the interval shrinks as pairs
  finish.
- **A nomination is one transaction** that repeats the same request at the
  same interval until the timeout (`TransactionRequestOptions.retransmitInterval`):
  the peer sees one nomination, and three unanswered transactions are still
  what ends regular nomination.
- Consent, backup probes, gathering and TURN keep their own schedules
  (`RETRY_RTO` / `RETRY_MAX` are unchanged).

### Compared with RFC 8445, libwebrtc and pion/ice

RFC 8445 §14.3 asks for an RTO of at least 500 ms with the exponential backoff
of STUN. The first version of this change did that (sends at 0 / 0.5 / 1.5 /
3.5 / 5.5 s). It was replaced on purpose: after a loss the next send could be
2 s away, and nothing was sent in the last 2 s. The part of the rule that
protects the network, about one repeat per Ta over the whole checklist, is kept
by the load term.

| | Interval | Pair fails |
| --- | --- | --- |
| werift | 200 ms per pair, about one repeat per 20 ms for the checklist | 7.5 s |
| libwebrtc (`525b2f448`) | 48 ms for the whole channel while it is weak | 15 s |
| pion/ice (`e406bd55a`) | 200 ms per pair | after 8 sends, about 1.6 s |

The libwebrtc and pion/ice values come from reading their sources.

### Measured effect

Both agents on the in-memory network of the tests with the default settings
(virtual time, 2026-12-24), against the backoff schedule of the first version
(`5df18d470`). Loss burst: every datagram of both sides is lost from the
start; RTT 20 ms.

| Loss burst | Backoff: connected after the burst | Fixed interval |
| ---: | ---: | ---: |
| 100 ms | 420 ms | 120 ms |
| 600 ms | 920 ms | 20 ms |
| 1,600 ms | 1,920 ms | 20 ms |
| 3,600 ms | 1,920 ms | 20 ms |
| 5,600 ms | failed | 20 ms |
| 7,000 ms | failed | 20 ms |

Random loss of every datagram, RTT 100 ms, 300 runs, time until both agents
selected the pair:

| Loss | Backoff p50 / p90 / p99 | Fixed interval p50 / p90 / p99 |
| ---: | ---: | ---: |
| 30% | 150 / 2,150 ms / not within 20 s | 200 / 650 / 1,790 ms |
| 50% | 1,700 ms / not within 20 s / not within 20 s | 600 / 1,800 / 3,150 ms |

The price is traffic toward a path that does not answer: 38 checks in 7.5 s
instead of 5, about 5 datagrams of 100 to 200 bytes per second and pair.

## Baseline on develop

The baseline (`develop` `7ec2895b`) used `RETRY_RTO = 50 ms`,
`RETRY_MAX = 6` (shared with gathering, TURN and ice-server) and
`checkRequestOptions` with `{ retransmissions: 4 }`:

- Send times: 0 / 0.05 / 0.15 / 0.35 / 0.75 s (5 sends, 4 retransmissions).
- Failure time: 0.05 + 0.10 + 0.20 + 0.40 + 0.80 = 1.55 s.
- All sends are concentrated in the first 0.75 s.

### Measured reproduction on a develop worktree (`7ec2895b`)

A temporary worktree of `7ec2895b` was run with the same address-dependent
NAT filter (`filterUntilSent`), delayed path, loss burst and unreachable
peers used by the regression tests. `retransmissionsSent` is the sum over
both sides' pairs; non-zero grace scenarios use `incomingCheckTimeout` shown
in the row to keep the measurement bounded.

| Scenario (develop defaults) | Outcome | Elapsed | `requestsSent` per side | `retransmissionsSent` | Note |
| --- | --- | --- | --- | --- | --- |
| S1 delayed answer 0.5 s, offerer NAT filter | connected | 0.76 s | 1 / 1 | 4 | original transaction succeeds |
| S1 delayed answer 1.6 s | connected | 1.62 s | 1 / 2 | 4 | answerer's original pair failed at 1.55 s and recovered through a triggered check |
| S1 delayed answer 3 s | connected | 3.02 s | 1 / 2 | 4 | triggered check recovery |
| S1 delayed answer 5 s | connected | 5.02 s | 1 / 2 | 4 | triggered check recovery |
| S2 both NAT filters, 0.3 s start offset | connected | 0.35 s | 1 / 1 | 3 | NAT filters + offset alone do not deadlock on develop: the first side's checks open its mapping and the later side's check triggers recovery |
| **S2 both NAT filters, 0.2 s start offset + 1.0 s initial loss burst (all 5 sends dropped)** | **failed** | **3.20 s** (grace 3 s) | 1 / 1 | 8 | both pairs FAILED at 1.55/1.75 s; no check left to trigger recovery (the develop deadlock condition) |
| S3 RTT 1.0 s | connected | 1.00 s | 1 / 1 | 8 | succeeds while the transaction is still open |
| S3 RTT 1.5 s | connected | 1.51 s | 1 / 1 | 8 | just inside the 1.55 s deadline |
| **S3 RTT 2.5 s** | **failed** | **3.15 s** (grace 2 s) | 2 / 2 | 16 | responses arrive after the 1.55 s transaction |
| **S4 burst 0.8 s** | **failed** | **2.00 s** (grace 2 s) | 1 / 1 | 8 | burst covers every send (last at 0.75 s) |
| **S4 burst 2 s** | **failed** | **2.00 s** (grace 2 s) | 1 / 1 | 8 | same |
| **S4 burst 4 s** | **failed** | **2.00 s** (grace 2 s) | 1 / 1 | 8 | same |
| S5 unreachable, grace 2 s | failed | 2.00 s | 1 / 1 | 8 | both pairs FAILED at 1.55 s, reject at grace |

Conditions that fail early on develop:

- **S4 initial loss burst**: a burst longer than 0.75 s drops all 5 sends; the
  pair fails at 1.55 s. Both sides' pairs can fail this way (deadlock) or a
  single pair loses a reachable path.
- **S3 high RTT**: an RTT above the 1.55 s transaction lifetime cannot
  complete; 1.0 / 1.5 s barely succeed on develop, 2.5 s fails.
- **S1/S2 delayed answer / NAT filter**: a one-sided delayed answer or an
  address-dependent filter (`filterUntilSent`) alone can recover on develop
  through a triggered check within the 30 s `incomingCheckTimeout` grace when
  the later side sends a check to a failed pair. Both sides exhausting their
  pairs requires both filters + a start offset + an initial loss burst
  covering all sends (0.2 s offset / 1.0 s burst measured above, or symmetric
  initial loss without a NAT filter); then no trigger exists and the
  connection fails at the grace (or immediately with grace 0).
- **`incomingCheckTimeout: 0`**: connection failure occurs at 1.55 s.

### S1 and S2 over real sockets

S2: both NAT filters, `b` starts 0.2 s before `a`, both lose every outgoing
STUN send for the first 1.0 s, grace 3 s, default settings, 3 runs each.

| Revision | Outcome | Elapsed |
| --- | --- | --- |
| develop `93c400b1b` | **failed / failed** | 3.20 s (the grace) |
| this change | **connected / connected** | 1.01 to 1.03 s |

On develop every one of the 5 sends per side falls in the burst, both pairs
fail and no check is left to trigger recovery.

S1: two `RTCPeerConnection`s on loopback, the offerer behind
`filterUntilSent`, the answerer checking first. The time is from the offerer's
`setRemoteDescription(answer)` to its data channel opening (median of 3 runs;
develop 2026-12-22, this change 2026-12-24).

| Answer applied after | develop `b9c4b6271` | This change |
| ---: | ---: | ---: |
| 100 ms | 68 ms | 51 ms |
| 250 ms | 112 ms | 44 ms |
| 600 ms | 158 ms | 32 ms |
| 1,000 ms | 2,510 ms | 46 ms |
| 1,600 ms | 29 ms | 30 ms |
| 2,000 ms | 38 ms | 31 ms |
| 3,000 ms | 29 ms | 41 ms |
| 3,600 ms | 28 ms | 29 ms |
| 6,000 ms | 33 ms | 33 ms |
| 7,000 ms | 28 ms | 30 ms |

### Tests

- `tests/ice/connectivity-check-timing.test.ts`: the default schedule on the
  wire, the load term, RTTs above the interval, and that nothing is sent after
  close, restart, a replacement pranswer or the end of the checklist.
- `tests/pbt/checkTiming/`: send times, outcome and RTT against a model.
- `tests/ice/connectivity-check-scenarios.test.ts`: S1 to S5, with the 1.55 s
  timeout of develop as the control that must fail.
- `tests/ice/triggered-check.test.ts`, `tests/pbt/triggeredCheck/`: both agents
  select within 6 one-way delays + 20 ms, whenever the peer starts.

## Triggered check of an In-Progress pair

The peer's authenticated check on an In-Progress pair shows that its path (its
NAT) just opened, so `PairCheck` sends the next check at once (RFC 8445
§7.3.1.4) instead of up to one interval later:

- Triggered checks are spaced 20 ms (Ta) from the previous check, doubling up
  to the interval.
- Each gives the pair another 7.5 s from then on, so a peer that starts just
  before the pair would fail still connects. None is triggered once the first
  7.5 s passed: a path that delivers the peer's checks but never an answer
  fails within 15 s, one that hears nothing after 7.5 s.
- ICE-TCP is excluded: its request is not lost and it is sent once.

## Replay cache lifetime

With SPED, a repeated Binding Request must get the same response bytes. Only a
nomination repeats a request, for at most the largest configurable timeout
(60 s), so the cache keeps a response for 90 s
(`CONNECTIVITY_CHECK_REPLAY_CACHE_TTL_MS`, at most 32 LRU entries). The value
does not depend on the receiver's own `connectivityCheckTiming`: the peer that
repeats the request has its own. Test:
`tests/sped/response-cache-lifetime.test.ts`.

## Lifecycle

Close, local or remote ICE restart, the end or replacement of the provisional
generation, the end of the checklist (its handles resolve) and 487 / 401
retries stop a check through its `AbortSignal`: the requests in flight, the
next one and the timeout.

### A check whose socket closed

A check whose handle or generation ended changes nothing, and a pair the peer
already nominated is checked again at once. A check that ends because its own
socket closed is different: the pair fails. Treating it as cancelled too
started the next check on the same closed socket without any wait, an endless
loop that exhausted the memory of the process.

The loop also exists on develop. A USE-CANDIDATE check of the peer that was
still in flight during an ICE restart reaches the old TURN allocation, waits
in `earlyChecks`, and the gathering closes that allocation before
`connect()`. Triggered checks put more such requests in flight, so
`tests/ice/turn-restart.test.ts` hit it in 11 of 16 runs under load (develop:
0 of 16). `connect()` therefore no longer replays an early check on a socket
the generation stopped using; it only learns the address of a peer of the
live generation, as for the checks carried over a commit.

## From one UDP transaction to connection failure

The review measured these real-socket tests in
`packages/ice/tests/ice/nomination.test.ts` on develop at the merge base
`5112324e2` and on `1dcae22f7` (before the fixed interval; the timeout is the
same). The times include test setup and scheduling.
Run `npm test --workspace packages/ice -- -t "nomination over real sockets"`
to repeat the scenarios.

| What the controlling agent observes | develop | This change | Unanswered transactions |
| --- | ---: | ---: | ---: |
| All regular nomination responses lost, connect rejects | 4,673 ms | 22,535 ms | 3 |
| First nomination transaction lost, both peers connect | 1,554 ms | 7,511 ms | 1 |
| Accepted provisional path fails its live re-check, connect rejects | 1,618 ms | 7.5 to 15 s, see below | 1 |

Keep one UDP policy for these checks. A previous success does not guarantee
that the next response will arrive promptly. After an unanswered nomination
the controlled peer may already have selected the path, so the controlling
agent retries the same pair. Each attempt has a new transaction ID and is
repeated at the fixed interval. Regular nomination can spend three timeouts
waiting for responses, by default 22.5 s instead of 4.65 s. The total starts
at the first nomination, excludes earlier checks and nomination delay, and
follows `timeoutMs`.
The `nominationTimeout` property checks three distinct transactions with
varying timing, in virtual time so a loaded host cannot change the
result.

- The default 30 s incoming-check grace runs from the start of `connect()`.
  It covers ordinary checklist exhaustion. Abandoning a nomination ends
  negotiation directly. A pending higher-priority pair can defer ordinary
  nomination until the quiet period expires (default 300 ms).
- The preferred provisional path has a separate wait to *appear* (at least
  3 s). Once present, its live check runs to completion. Failure abandons
  the nomination to avoid selecting a conflicting path. It takes 7.5 s when
  nothing is heard on the path. In the measured test only the agent's
  requests are lost: the peer's checks still arrive and trigger new ones, so
  it takes about 12.5 s, and at most two lifetimes (15 s).
- After a role change, `confirmSelection` can also spend three transactions
  confirming an existing selection. This is a background operation.
- A higher-priority alternative checked after selection can time out before
  the next failover retry. At the 16 s retry interval the sequence takes
  7.5 + 16 = 23.5 s instead of 1.55 + 16 = 17.55 s. This explains the
  25 s minimum settling time in `failoverMatrix`. The backup probe itself
  retains its separate single-send timeout.
- One nominating check is in flight at a time. If the selected path breaks
  while a nomination goes unanswered, the failover gives that nomination up
  once its pair is not writable and another backup is, instead of waiting
  for its transaction. `failoverMatrix` cuts half of its controlling cases
  with such a nomination in flight.
