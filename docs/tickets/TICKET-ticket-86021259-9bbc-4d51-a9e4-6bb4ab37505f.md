Combines five pull requests by n0rt0nthec4t, keeping the original commits and authorship, and merges current `develop`.

- #992 perf(rtp): skip property checks when constructing a default `RtpHeader`
- #993 perf(webrtc): count pending TWCC packets instead of enumerating them on every arrival
- #994 fix(webrtc): account for RTP timestamp wrap in receiver jitter
- #995 perf(webrtc): reuse the authenticated RTP header on SRTP receive
- #997 fix(webrtc): bound rounding error in TWCC receive deltas

### What changes compared with `develop`

Only two source files differ: `receiver/statistics.ts` and `receiver/receiverTwcc.ts`.

- **#994, extended during review**: the transit difference is a signed 32-bit value, and `jitter_q4` is divided instead of shifted. Jitter no longer goes negative after a timestamp wrap, a long idle period or a difference of exactly 2^31. Before, serializing the Receiver Report could throw a `RangeError`.
- **#993**: feedback is sent at the same points with the same range; only the cost per arrival changes.
- **#997**: each delta is measured from the time the peer reconstructs and rounded to the nearest 250 µs tick. For deltas that fit int16, the error stays within 125 µs instead of accumulating. This changes the delta values the sender's bandwidth estimation receives.
- **#992 / #995**: `develop` gained its own implementation of the same improvements while this branch was open, and the merge kept that one. Only their tests remain in this diff.

`changelog.md` and the README describe the jitter and TWCC changes.

### Tests

- Unit tests for the jitter wrap, long idle periods, 2^31 differences, TWCC counting and TWCC receive times
- Property test `receiverJitter`: the jitter matches a BigInt reference model and fits a Receiver Report
- Property test in `receiver`: receive times read back from the serialized feedback are within 125 µs whenever the delta fits int16, over sub-tick gaps, reordering, losses, duplicates and both wraps; a larger gap is clamped and the rest is carried into the following deltas

### Known limits, unchanged from `develop`

- The Receiver Report's `highestSequence` does not include the sequence number cycles.
- `ReceiverTWCC` keeps pending packets by 16-bit sequence number. If two jumps of about 32,768 fall within one pending batch (at most 11 packets), the numbers repeat and one packet is not reported. `pbt:deep` finds this with `WERIFT_RECEIVER_SEED=697`; the default 300 seeds do not reach it.

### Verification (Node 24.24, Linux)

At `b427734a7`; the two source files have not changed since:

- Passed: `npm run type`, `npm run sans-io:check`, `npm run doc:check`, all `packages/rtp` tests, `npm run test:interop-develop`
- `packages/webrtc` tests: 7945 passed, 218 skipped, 1 failed (`wptJsTest.test.ts`, because the `third_party/wpt` submodule is not initialized)

After adding the receive time property test:

- `npm run type` passed, and so did the media, `receiver`, `receiverJitter` and `twcc` tests (1613)
- `pbt:deep` with 1000 seeds: `receiverJitter` and `twcc` passed; `receiver` passed except seed 697 above, which fails on `develop` too
- The new receive time property fails for every CI seed on `develop`'s `receiverTwcc.ts`

Not run: browser E2E, WPT, `npm run sans-io:scriptc`, `npm run native:smoke`