Combines five pull requests by n0rt0nthec4t, keeping the original commits and authorship, and merges current `develop`.

- #992 perf(rtp): skip property checks when constructing a default `RtpHeader`
- #993 perf(webrtc): count pending TWCC packets instead of enumerating them on every arrival
- #994 fix(webrtc): account for RTP timestamp wrap in receiver jitter
- #995 perf(webrtc): reuse the authenticated RTP header on SRTP receive
- #997 fix(webrtc): bound rounding error in TWCC receive deltas

### What changes compared with `develop`

The source changes are in `receiver/statistics.ts`, `receiver/receiverTwcc.ts` and `rtpReceiver.ts` (building the Receiver Report).

- **#994, extended during review**: the transit difference is a signed 32-bit value, and `jitter_q4` is divided instead of shifted. Jitter no longer goes negative after a timestamp wrap, a long idle period or a difference of exactly 2^31. Before, serializing the Receiver Report could throw a `RangeError`.
- **#993**: feedback is sent at the same points with the same range; only the cost per arrival changes.
- **#997**: each delta is measured from the time the peer reconstructs and rounded to the nearest 250 µs tick. The error stays within 125 µs instead of accumulating. This changes the delta values the sender's bandwidth estimation receives.
- **#992 / #995**: `develop` gained its own implementation of the same improvements while this branch was open, and the merge kept that one. Only their tests remain in this diff.

### Added requirement: fix the remaining problems found in review

The reviews of this ticket found problems that `develop` already had (and one that #997 made visible). They are fixed here too.

| Problem | Fix |
| --- | --- |
| The Receiver Report's `highestSequence` had no sequence number cycles, so it fell back to near 0 every 65,536 packets | The cycles are in the upper 16 bits (RFC 3550 §6.4.1) |
| A cumulative loss over 2^23 − 1 could go past the 24-bit field; the report then threw a `RangeError` and was never sent again | The reported loss stops at 8,388,607. `packetsLost` in `getStats()` is not limited |
| `fractionLost` overflowed int32 when 2^23 packets were lost between two reports | Multiplication instead of a shift |
| A system clock correction counted as jitter | Arrival times come from the monotonic clock |
| Two jumps of about 32,768 within one pending TWCC batch brought the same 16-bit number twice, and one packet was not reported | Pending packets are kept by extended sequence number |
| A gap over about 8.19 s within one TWCC batch did not fit an int16 delta: it was clamped, and with #997 the rest moved into the following deltas | The feedback ends there and the next one starts with its own reference time, as libwebrtc does |
| The test helper `wireTwccFeedback` still used the calculation from before #997 | It rounds like `ReceiverTWCC` |

`changelog.md` and the README describe the jitter, Receiver Report and TWCC changes.

### Tests

- Unit tests for the jitter wrap, long idle periods, 2^31 differences, TWCC counting and TWCC receive times
- Property test `receiverJitter`: the jitter matches a BigInt reference model and fits a Receiver Report
- Property test `receiverReport`: every Receiver Report serializes and its loss and sequence fields match a model over extended sequence numbers, with wraps, late packets, duplicates and losses past the field ranges
- Property test in `receiver`: every receive time read back from the serialized feedback is within 125 µs, over sub-tick gaps, reordering, losses, duplicates, both wraps and gaps beyond the int16 delta; feedback is split only for such a gap. The report-once property now also covers 16-bit numbers that repeat before a feedback is sent
- Unit tests for the cycles, the loss limit through the real RTCP loop, the monotonic clock, the split after 20 s and the repeated number

Undoing each source fix alone makes these tests fail.

### Verification (Node 24.24, Linux)

- Passed: `npm run type`, `npm run sans-io:check`, `npm run test:sim`, `npm run test:interop-develop` (161), upstream WPT at the pinned revision (`npm run wpt`), Chrome E2E (94 and 43 DTLS tests)
- `packages/webrtc` tests: every test passed except `wptJsTest.test.ts`, which needs the `third_party/wpt` submodule; it passes with the submodule checked out
- `pbt:deep` with 1000 seeds each: `receiver`, `receiverReport`, `receiverJitter`, `twcc` and `bwe`, no failure
- `packages/rtp` tests and `npm run doc:check` passed before the added requirement. `packages/rtp` has not changed since; `doc/README.md` was regenerated with `npm run doc`

Not run: Firefox E2E, `npm run sans-io:scriptc`, `npm run native:smoke`