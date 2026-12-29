Combines five pull requests by n0rt0nthec4t, keeping the original commits and authorship, and merges current `develop`.

- #992 perf(rtp): skip property checks when constructing a default `RtpHeader`
- #993 perf(webrtc): count pending TWCC packets instead of enumerating them on every arrival
- #994 fix(webrtc): account for RTP timestamp wrap in receiver jitter
- #995 perf(webrtc): reuse the authenticated RTP header on SRTP receive
- #997 fix(webrtc): bound rounding error in TWCC receive deltas

### What changes compared with `develop`

The source changes are in `receiver/statistics.ts`, `receiver/receiverTwcc.ts` and `rtpReceiver.ts` (building the Receiver Report). The added requirement below also touches `sender/senderStats.ts`, `gccBwe.ts` and `utils.ts` in `packages/webrtc`, and `rtcp/rr.ts` in `packages/rtp`.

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
| With 32 or more received SSRCs the 5-bit block count of the Receiver Report overflowed and the report could not be parsed | Reports of at most 31 blocks, each in its own datagram |
| After a peer restarted DTLS and continued from other sequence numbers, the receive statistics, NACK and TWCC kept the old position: no NACK and no TWCC feedback until the numbers caught up, or the skipped numbers reported as lost | The first packet after new SRTP keys is the new position of each. Skipped numbers are not loss, the timestamp jump is not jitter, and `highestSequence` does not go back |
| With unchanged keys, a stream that continued far behind left `highestSequence` where it was | Two consecutive packets more than 3,000 numbers behind are a new position, on the same terms |
| A Receiver Report sent between those two packets counted the first one as received but not yet as expected: the next report showed a loss that did not happen (50%), or a real loss before the restart was hidden | Packets of an unconfirmed position are left out of the loss until it is confirmed, then expected and received in the same interval |
| DLSR changed with a system clock correction | The receive time of the Sender Report comes from the monotonic clock |
| The pacer, the probes and the bandwidth estimators followed system clock corrections (`milliTime`) | `milliTime` (exported) comes from the monotonic clock |
| A negative cumulative loss was read as unsigned (−1 gave 16,777,215) | Signed 24-bit field in `RtcpReceiverInfo` |
| After 4 GiB of payload the Sender Report's octet count passed 32 bits; the report threw and was never sent again | The reported count wraps. `bytesSent` is not limited |
| The loss fraction of the GCC estimator's `updatePacketsLost` overflowed from 2^23 lost packets | Multiplication instead of a shift |
| The report-once property test timed out under load (one `expect` for each of up to 1.1 million numbers) | It collects the wrong numbers and asserts once |
| The test helper `wireTwccFeedback` still used the calculation from before #997 | It rounds like `ReceiverTWCC` |

Limits that remain, as on `develop`: SRTP itself (RFC 3711 index estimation) rejects a forward jump over 32,768 packets except in the first cycle of the sequence numbers, so such a loss does not reach the statistics. When it does, it looks like a restart and is not counted as loss. A restart ahead of the highest number with unchanged keys still counts as loss.

The following also behave as on `develop` and are not fixed in this ticket. They were found by reading the code and have not been reproduced:

- After new SRTP keys, this state keeps the old sequence numbers: the recent numbers `RedHandler` uses to drop duplicate RED audio; the renumbering of `filterProbePaddingOnReceiveRtp` (opt-in); and the check for moving a learned SSRC (neither `a=ssrc` nor a RID) to another MID (`highestExt` / `midUpdateExt`).
- After a forward jump over 32,768 with unchanged keys, NACK keeps the old position. SRTP lets such a jump through only in the first cycle of the sequence numbers.

`changelog.md` and the README describe the jitter, Receiver Report and TWCC changes.

### Tests

- Unit tests for the jitter wrap, long idle periods, 2^31 differences, TWCC counting and TWCC receive times
- Property test `receiverJitter`: the jitter matches a BigInt reference model and fits a Receiver Report
- Property test `receiverReport`: packets go through real SRTP sessions, on 1 to 100 streams, with wraps, losses up to almost the whole number space, late packets, duplicates, new keys and restarted numbers. Every Receiver Report serializes and matches a model of the packets SRTP delivered; the loss never exceeds the packets really lost, `highestSequence` never goes back, and the jitter stays within the arrival noise. DLSR stays correct under system clock corrections
- Second property in `receiverReport`: with restarts under new and unchanged keys and a report after any packet, `fractionLost` and `packetsLost` of every report equal the loss counted from the numbers really sent. It fails without the fix
- Property test `receptionReport` (`packages/rtp`): the report blocks of RR and SR read back as written, with a signed 24-bit loss
- Property test in `receiver`: every receive time read back from the serialized feedback is within 125 µs, over sub-tick gaps, reordering, losses, duplicates, both wraps and gaps beyond the int16 delta; feedback is split only for such a gap. The report-once property now also covers 16-bit numbers that repeat before a feedback is sent
- Unit tests for the cycles, the loss limit through the real RTCP loop, the monotonic clock, the split after 20 s, the repeated number, 70 SSRCs through the real RTCP loop, a real DTLS restart with other sequence numbers, NACK and TWCC after new keys, 4 GiB sent, the GCC loss fraction and `milliTime`

Undoing each source fix alone makes these tests fail.

### Verification (Node 24.24, Linux)

After the last source change (unconfirmed restarts in `statistics.ts`):

- Passed: `npm run type`, `npm run sans-io:check`, `npm run doc:check`, `npm run test:sim`, `npm run test:interop-develop` (161)
- Passed: `npm run build` and Chrome E2E (`npm run e2e`): 94 and 43 DTLS tests, no failure
- `packages/webrtc` tests (`--retry=0`): 8171 passed, 218 skipped, 1 failed: `tests/tools/wptJsTest.test.ts`, because the `third_party/wpt` submodule is not checked out here. One unit test row was added afterwards; its file passes
- `pbt:deep`, 1000 seeds each, no failure: `receiver`, `receiverReport`, `receiverJitter`, `twcc`
- Breaking that change in 8 ways, one at a time, makes the tests fail each time

Before it (only `statistics.ts`, its tests and documents changed since):

- Passed: `npm run type`, `npm run sans-io:check`, `npm run test:sans-io`, `npm run sans-io:scriptc`, `npm run native:check`, `npm run build`, `npm run test:types --workspace import-test`, `npm run test:sim`, `npm run test:interop-develop` (161), upstream WPT at the pinned revision (`npm run wpt`), Chrome E2E (94 and 43 DTLS tests)
- `packages/webrtc` tests: 8106 passed, 218 skipped. `tests/tools/wptJsTest.test.ts` needs the `third_party/wpt` submodule and was run with it checked out
- `packages/rtp` tests: 2067 passed. `npm run test:browser --workspace packages/rtp` passed; `packages/rtp` has not changed since
- `pbt:deep`, 1000 seeds each, no failure: `receiver`, `receiverReport`, `receiverJitter`, `twcc`, `bwe`, `sender`, `simulcastRtx` and `retransmissionHistory`. `receptionReport` (`packages/rtp`): 2000 seeds, no failure
- Generated docs were updated with `npm run doc`

Not run: Firefox E2E, `npm run native:smoke`