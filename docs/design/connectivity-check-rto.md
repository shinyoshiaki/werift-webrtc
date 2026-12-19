# Connectivity check RTO and replay cache lifetime

This change revises UDP connectivity check timing in `packages/ice` so that a
reachable pair is not abandoned after the old 1.55 s schedule.

## Baseline on develop

The baseline (`develop` `5b5a3a8`, source identical to `fb6773cb` before this
change) used `RETRY_RTO = 50 ms`, `RETRY_MAX = 6` (shared with gathering,
TURN and ice-server) and `checkRequestOptions` with
`{ retransmissions: 4 }`:

- Send times: 0 / 0.05 / 0.15 / 0.35 / 0.75 s (5 sends, 4 retransmissions).
- Failure time: 0.05 + 0.10 + 0.20 + 0.40 + 0.80 = 1.55 s.
- All sends are concentrated in the first 0.75 s.

Conditions that fail early on develop:

- **S4 initial loss burst**: a burst longer than 0.75 s drops all 5 sends; the
  pair fails at 1.55 s. Both sides' pairs can fail this way (deadlock) or a
  single pair loses a reachable path.
- **S3 high RTT**: an RTT approaching or above about 1.55 s cannot complete
  the last wait (at 1.55 s the transaction ends, and the RTT itself delays
  the response beyond the remaining wait).
- **S1/S2 delayed answer / NAT filter**: a one-sided delayed answer or an
  address-dependent filter (`filterUntilSent`) can recover on develop through
  a triggered check within the 30 s `incomingCheckTimeout` grace when the
  later side sends a check to a failed pair. If both sides' pairs fail without
  either side's checks reaching the other (loss burst, both filters plus
  delayed start, or `incomingCheckTimeout: 0`), no trigger exists and the
  connection fails at the grace (or immediately with grace 0).
- **`incomingCheckTimeout: 0`**: connection failure occurs at 1.55 s.

The regression tests use the shared `filterUntilSent` NAT filter helper
(`packages/ice/tests/utils.ts`) for S1/S2 and scaled real-time scenarios for
S1-S5; the default schedule itself is checked in real time in
`tests/ice/connectivity-check-rto.test.ts`.

## New policy

`connectivityCheckTransactionOptions` in `packages/ice/src/connectivityCheck.ts`
is the single policy used by both the live checklist (`Connection`) and the
provisional checklist (`ProvisionalChecklist` via `ProvisionalHost`):

- UDP initial RTO: `min(maxMs, max(500 ms, 20 ms × load, 2 × RTT + 200 ms))`,
  where `load` is the number of pairs in Waiting or In-Progress on that
  checklist and `RTT` is `pair.rtt` when known.
- UDP retransmissions: 4 (5 sends).
- UDP RTO cap (`maxResponseTimeout`): 2000 ms by default.
  Default schedule: 500 / 1000 / 2000 / 2000 / 2000 ms, sends at
  0 / 0.5 / 1.5 / 3.5 / 5.5 s, lifetime 7.5 s (up to 10 s at maximum load).
- TCP: 1 send, 3000 ms timeout, unchanged.
- Consent, failover backup, gathering and TURN keep their own options;
  `TransactionRequestOptions.maxResponseTimeout` is optional and unset keeps
  the unbounded doubling.
- `IceOptions.connectivityCheckRto` (and `PeerConfig.iceConnectivityCheckRto`)
  allows overriding `initialMs`, `maxMs` and `retransmissions`; tests inject
  short values through the same option.

## Replay cache lifetime

The SPED Binding Response replay cache TTL is derived from
`connectivityCheckMaxLifetimeMs(config)` instead of the shared
`RETRY_RTO/RETRY_MAX` constants. The default maximum is 10 s (5 sends × 2 s
cap), at least the longest UDP schedule the configured options can produce
and at least the 3 s TCP check timeout. `RETRY_RTO` and `RETRY_MAX` themselves
are unchanged, so gathering, TURN and ice-server keep their timing.

## Lifecycle

Close, local/remote ICE restart, provisional generation end/replacement,
checklist completion (handle resolve) and 487/401 retries cancel the
transaction via existing `AbortSignal` paths; the longer schedule adds no new
timers that outlive those paths. Tests cover close, restart, provisional
replacement and handle cancellation with the new option-driven schedule.
