# Connectivity check RTO and replay cache lifetime

This change revises UDP connectivity check timing in `packages/ice` so that a
reachable pair is not abandoned after the old 1.55 s schedule.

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

### S2 develop vs this change (same condition, real time)

The S2 deadlock condition (both `filterUntilSent` NAT filters, `b` starts
0.2 s before `a`, both lose every outgoing STUN send for the first 1.0 s,
`incomingCheckTimeout: 3`) was re-run in real time on a temporary worktree of
the then-current develop (`93c400b1b`, `git worktree add --detach`) and on
this branch with default settings (no `connectivityCheckRto`), 3 runs each
with identical results:

| Revision | Outcome | Elapsed | `requestsSent` (a / b) | `retransmissionsSent` (both sides) | Pair states |
| --- | --- | --- | --- | --- | --- |
| develop `93c400b1b` | **failed / failed** | 3.20 s (grace 3 s) | 1 / 1 | 8 | all FAILED |
| this change (defaults) | **connected / connected** | 1.72 s | 2 / 1 | 4 | all SUCCEEDED |
| develop `93c400b1b`, no loss burst (control) | connected / connected | 0.35 s | 1 / 1 | 3 | all SUCCEEDED |

On develop every one of the 5 sends per side (0 / 0.05 / 0.15 / 0.35 / 0.75 s)
falls in the 1.0 s burst, both pairs fail at 1.55 / 1.75 s and no check is
left to trigger recovery, so both sides fail at the grace. With the new
schedule the sends after the burst (1.5 s of `b`, 1.7 s of `a`) open the
filters, and the first check that gets through makes the other side check at
once ("Triggered check of an In-Progress pair" below), without a FAILED pair.

The same comparison is fixed as an executable A/B pair in
`packages/ice/tests/ice/connectivity-check-scenarios.test.ts` at 0.5 scale
(shared Arrange `runBothFilteredLossBurst` in `packages/ice/tests/utils.ts`):

- `S2 baseline: the develop schedule deadlocks ...` injects the develop
  schedule (`developConnectivityCheckRto`: 50 / 100 / 200 / 400 / 800 ms,
  never capped, same transaction code path) and asserts both sides reject at
  the grace with all pairs FAILED, `requestsSent` 1 / 1 and
  `retransmissionsSent` 8 — the values measured on develop above.
- `S2: the same condition connects with the new default schedule` runs the
  identical condition with the scaled default schedule and asserts both
  sides connect within the first transaction's lifetime with `requestsSent`
  of at most 2 per side.
- The `develop schedule baseline` block of the same file fixes the other
  develop rows of the table above under the identical conditions: S1 with a
  1.6 s delayed answer only recovers through a triggered check of the FAILED
  pair (`requestsSent >= 2`), S3 with a 2.5 s RTT
  fails on both sides, and S4 with 0.8 / 2 / 4 s bursts fails with all pairs
  FAILED and `retransmissionsSent` 8. Each scenario therefore has a
  develop-schedule test that must fail (or need a triggered check) next to
  the new-schedule test that must succeed.

The regression tests use the shared `filterUntilSent` NAT filter helper
(`packages/ice/tests/utils.ts`) for S1/S2. The S4 baseline uses fake timers
to preserve the 5 ms gap between the last scaled send and the end of the
shortest burst. The default schedule itself is checked in real time in
`tests/ice/connectivity-check-rto.test.ts`. The S2 regression reproduces the
measured develop deadlock condition (both filters + offset + initial burst)
and succeeds with the new schedule; S3 and S4 have fixed tests for every
listed RTT/burst length plus a seeded random-loss property in
`tests/pbt/holePunching/` that also covers finite failure (S5).

### S1 develop vs this change (RTCPeerConnection, real time)

Two `RTCPeerConnection`s on loopback, the offerer behind `filterUntilSent`,
the answerer checking first. The time is from the offerer's
`setRemoteDescription(answer)` to its data channel opening (median of 3
runs, 2026-12-22). "Schedule only" is this change without the triggered
check of an In-Progress pair (`8745f086d`).

| Answer applied after | develop `b9c4b6271` | Schedule only | This change |
| ---: | ---: | ---: | ---: |
| 100 ms | 68 ms | 412 ms | 39 ms |
| 250 ms | 112 ms | 261 ms | 28 ms |
| 600 ms | 158 ms | 915 ms | 29 ms |
| 1,000 ms | 2,510 ms | 515 ms | 29 ms |
| 1,600 ms | 29 ms | 1,929 ms | 28 ms |
| 2,000 ms | 38 ms | 1,527 ms | 29 ms |
| 3,000 ms | 29 ms | 528 ms | 31 ms |
| 3,600 ms | 28 ms | 1,910 ms | 31 ms |
| 6,000 ms | 33 ms | 2,515 ms | 32 ms |
| 7,000 ms | 28 ms | 2,511 ms | 28 ms |

The answerer's `pair.rtt` was 0.5 to 5.5 s with "schedule only" (the wait
for the retransmission) for answers of up to 3.6 s, and is at most 8 ms now.
`tests/ice/triggered-check.test.ts` fixes the bound in virtual time with the
default schedule: both agents select within 6 one-way delays + 20 ms.

## New policy

`connectivityCheckTransactionOptions` in `packages/ice/src/connectivityCheck.ts`
is the single policy used by both the live checklist (`Connection`) and the
provisional checklist (`ProvisionalChecklist` via `ProvisionalHost`):

- UDP initial RTO: `max(500 ms, 20 ms × load, min(maxMs, 2 × RTT + 200 ms))`,
  where `load` is the number of pairs in Waiting or In-Progress on that
  checklist and `RTT` is `pair.rtt` when known. The RFC load floor is not
  reduced by `maxMs`: 101 pairs give 2020 ms with the default 2000 ms cap,
  and the effective cap is raised to the initial wait. The load term is kept
  exactly for every realistic load up to Node's timer safety bound
  (`2^31 - 1` ms rounded down to a Ta step: 2,147,483,640 ms at 107,374,182
  pairs); larger or infinite numeric input saturates at that timer bound so
  the RTO stays a valid `setTimeout` delay. There is no artificial checklist
  pair-count cap. This is separate from the 10 s configured timer bound
  (`initialMs` / `maxMs` / RTT term).
- UDP retransmissions: integer 0..8, default 4 (5 sends). Out-of-range or
  non-integer values keep the default, so every lifetime computation is
  constant-time (at most 9 iterations) even for 2^53 / MAX_SAFE_INTEGER /
  Infinity input.
- Timer values (`initialMs`, `maxMs`) are positive finite and clamp to 10 s.
- UDP RTO cap (`maxResponseTimeout`): 2000 ms by default.
  Default schedule: 500 / 1000 / 2000 / 2000 / 2000 ms, sends at
  0 / 0.5 / 1.5 / 3.5 / 5.5 s, lifetime 7.5 s. The supported timer safety
  bound keeps even extreme loads representable (worst case with the maximum
  8 retransmissions and load is 9 × 2,147,483,640 ms).
- TCP: 1 send, 3000 ms timeout, unchanged.
- Consent, failover backup, gathering and TURN keep their own options;
  `TransactionRequestOptions.maxResponseTimeout` is optional and unset keeps
  the unbounded doubling.
- `IceOptions.connectivityCheckRto` (and `PeerConfig.iceConnectivityCheckRto`)
  allows overriding `initialMs`, `maxMs` and `retransmissions`; tests inject
  short values through the same option.

## Triggered check of an In-Progress pair

A longer schedule alone makes the usual NAT case slower: the first agent's
checks are dropped until the peer sends, and the peer's check then only
answered the peer. The first agent went on waiting for its next
retransmission (up to 2 s), or failed the pair when the peer started after
the last send (5.5 to 7.5 s), while the peer had already validated it. On
develop the same gap was 0.75 to 1.55 s.

`PairCheck` (`packages/ice/src/pairCheck.ts`, both checklists) follows
RFC 8445 §7.3.1.4 when the peer's authenticated check arrives on an
In-Progress pair:

- The transaction in flight is canceled as the RFC defines it: it is not
  retransmitted (`TransactionRequestOptions.stopRetransmissions`), but its
  response is accepted until its deadline. Two agents whose checks cross on a
  path slower than the RTO therefore still finish with their first request.
- A new transaction with its own full schedule starts at once. A new
  transaction, not another send of the old one, keeps the answer
  attributable to one send, so its RTT is known.
- Triggers are paced: 20 ms (Ta) after the previous start, doubling with
  each trigger, and none after the lifetime of the first transaction. A path
  that delivers the peer's checks but never an answer therefore fails within
  two lifetimes (15 s by default); a pair that hears nothing still fails
  after one (7.5 s).
- ICE-TCP is excluded: its request is not lost and it is sent once.

`requestsSent` counts the triggered transaction; `retransmissionsSent` keeps
counting only the repeats within a transaction.

## RTT of a retransmitted check

A response does not tell which send it answers, so a transaction that was
retransmitted records no RTT (Karn's algorithm). Measuring from the first
send recorded the retransmission wait as RTT, which stretched the consent
deadline (`2 × RTT + 200 ms`), the SPED DTLS timer and
`currentRoundTripTime`. Until the first consent response (sent once, so
always measurable) `pair.rtt` may be undefined; consent then uses its
default 1 s deadline.

## Replay cache lifetime

The SPED Binding Response replay cache TTL is a fixed protocol value from
`connectivityCheckReplayCacheTtlMs()` (19,327,382,760 ms = 9 sends ×
2,147,483,640 ms timer safety bound + 30 s network margin; at most 32 LRU
entries), not the receiver's own `connectivityCheckRto` config.
A peer with an independent configuration can therefore retransmit the same
Binding Request at 3.5 s / 5.5 s (or on another implementation's schedule)
while a receiver configured with `retransmissions: 0` still replays the exact
same response bytes instead of reprocessing the request after an early cache
expiry. Tests cover independent receiver/sender configs and a lost-response
retransmission in `packages/ice/tests/sped/response-cache-lifetime.test.ts`.
`RETRY_RTO` and `RETRY_MAX` themselves are unchanged, so gathering, TURN and
ice-server keep their timing.

## Lifecycle

Close, local/remote ICE restart, provisional generation end/replacement,
checklist completion (handle resolve) and 487/401 retries cancel the
transaction via existing `AbortSignal` paths; the longer schedule adds no new
timers that outlive those paths. Tests cover close, restart, provisional
replacement and check-handle (checklist completion) cancellation with real
transactions and option-driven schedules and assert that no send or timer
remains after the stop point.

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
`5112324e2` and on `1dcae22f7`. The times include test setup and scheduling.
Run `npm test --workspace packages/ice -- -t "nomination over real sockets"`
to repeat the scenarios.

| What the controlling agent observes | develop | New defaults | Unanswered transactions |
| --- | ---: | ---: | ---: |
| All regular nomination responses lost, connect rejects | 4,673 ms | 22,535 ms | 3 |
| First nomination transaction lost, both peers connect | 1,554 ms | 7,511 ms | 1 |
| Accepted provisional path fails its live re-check, connect rejects | 1,618 ms | 7,570 ms (12.5 s now, see below) | 1 |

Keep one UDP policy for these checks. A previous success does not guarantee
that the next response will arrive promptly. After an unanswered nomination
the controlled peer may already have selected the path, so the controlling
agent retries the same pair. Each attempt has a new transaction ID and its
own retransmissions. For a constant lifetime L, regular nomination can spend
3 × L waiting for responses. At low load and RTT that is 22.5 s instead of
4.65 s. The total starts at the first nomination, excludes earlier checks
and nomination delay, and can grow with load, RTT or configuration.
The `nominationTimeout` property checks three distinct transactions with
varying RTO settings, in virtual time so a loaded host cannot change the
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
