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
| With unchanged keys, a jump ahead of more than 32,768 numbers left `highestSequence` where it was | The first packet after the jump is a new position, on the same terms. SRTP delivers such a jump only in the first cycle of the numbers |
| When the first packet of a stream (or after a restart) was overtaken by the next one, the late one counted as received but not as expected and hid a real loss: 101, 100, 103, 104 gave loss 0 | The expected packets start at the lowest number received |
| DLSR changed with a system clock correction | The receive time of the Sender Report comes from the monotonic clock |
| The pacer, the probes and the bandwidth estimators followed system clock corrections (`milliTime`) | `milliTime` (exported) comes from the monotonic clock |
| A negative cumulative loss was read as unsigned (−1 gave 16,777,215) | Signed 24-bit field in `RtcpReceiverInfo` |
| After 4 GiB of payload the Sender Report's octet count passed 32 bits; the report threw and was never sent again | The reported count wraps. `bytesSent` is not limited |
| The loss fraction of the GCC estimator's `updatePacketsLost` overflowed from 2^23 lost packets | Multiplication instead of a shift |
| The report-once property test timed out under load (one `expect` for each of up to 1.1 million numbers) | It collects the wrong numbers and asserts once |
| The test helper `wireTwccFeedback` still used the calculation from before #997 | It rounds like `ReceiverTWCC` |

Limits that remain (SRTP replay protection is unchanged from `develop` and is not loosened):

- **With unchanged keys, a stream that goes back does not recover.** SRTP drops everything more than its replay window (1,024 packets) behind the highest number, so those packets reach neither the statistics nor the application until the numbers catch up. A peer needs new keys (DTLS restart) to continue behind. Once its numbers are back within the window, the ones there that were never received can show as loss until they arrive.
- SRTP (RFC 3711 index estimation) rejects a forward jump over 32,768 packets except in the first cycle of the sequence numbers. When it lets one through, it looks like a restart and is not counted as loss. A jump that lands within the replay window behind the highest number modulo 2^16 (64,513 or more ahead) is taken for a late packet until the numbers catch up.
- A smaller jump ahead with unchanged keys counts as loss, because it looks the same as one.
- **After new keys, the numbers between the last old packet and the first new one are never counted as loss**, also when the peer continued its numbers (100, new keys, 106: 101 to 105). They look the same as numbers never sent. NACK does not ask for them either, because packets of the old keys can no longer be decrypted, and TWCC does not report them. This is intended.

The following also behave as on `develop` and are not fixed in this ticket. All four were reproduced on this branch with a script:

- After new SRTP keys, this state keeps the old sequence numbers: the recent numbers `RedHandler` uses to drop duplicate RED audio; the renumbering of `filterProbePaddingOnReceiveRtp` (opt-in); and the check for moving a learned SSRC (neither `a=ssrc` nor a RID) to another MID (`highestExt` / `midUpdateExt`).
- After a forward jump over 32,768 with unchanged keys, NACK keeps the old position and asks for nothing until the numbers catch up. SRTP lets such a jump through only in the first cycle of the sequence numbers.

`changelog.md` and the README describe the jitter, Receiver Report and TWCC changes.

### Tests

- Unit tests for the jitter wrap, long idle periods, 2^31 differences, TWCC counting and TWCC receive times
- Property test `receiverJitter`: the jitter matches a BigInt reference model and fits a Receiver Report
- Property test `receiverReport`: packets go through real SRTP sessions, on 1 to 100 streams, with wraps, losses up to almost the whole number space, late packets, duplicates, new keys and jumps with the same keys. Every Receiver Report serializes and matches a model of the packets SRTP delivered; the loss never exceeds the packets really lost, `highestSequence` never goes back, and the jitter stays within the arrival noise. DLSR stays correct under system clock corrections
- Second property in `receiverReport`, through real SRTP: new keys with other or continuing numbers, jumps ahead and streams that go back with the same keys, losses, packets that overtake each other (also the first ones after a restart), and a report after any packet. `fractionLost` and `packetsLost` of every report equal the loss counted from the numbers really sent, and a stream that goes back is dropped by SRTP and changes nothing
- Property test `receptionReport` (`packages/rtp`): the report blocks of RR and SR read back as written, with a signed 24-bit loss
- Property test in `receiver`: every receive time read back from the serialized feedback is within 125 µs, over sub-tick gaps, reordering, losses, duplicates, both wraps and gaps beyond the int16 delta; feedback is split only for such a gap. The report-once property now also covers 16-bit numbers that repeat before a feedback is sent
- Unit tests for the cycles, the loss limit through the real RTCP loop, the monotonic clock, the split after 20 s, the repeated number, 70 SSRCs through the real RTCP loop, a real DTLS restart with other sequence numbers, loss, NACK and TWCC after new keys with other and with continuing numbers, jumps with the same keys through a real `SrtpSession`, 4 GiB sent, the GCC loss fraction and `milliTime`

Undoing each source fix alone makes these tests fail.

### Verification (Node 24.24, Linux)

After the last source change (`statistics.ts`: one packet confirms a jump, expected packets start at the lowest number received):

- Passed: `npm run type`, `npm run sans-io:check`, `npm run doc:check`, `npm run test:sim`, `npm run test:interop-develop` (161), `npm run build`, Chrome E2E (`npm run e2e`: 94 and 43 DTLS tests)
- `packages/webrtc` tests (`--retry=0`): 8174 passed, 218 skipped, 1 failed: `tests/tools/wptJsTest.test.ts`, because the `third_party/wpt` submodule is not checked out here
- `pbt:deep`, no failure: `receiverReport` 3000 seeds; `receiver`, `receiverJitter` and `twcc` 1000 seeds each. A first `receiverReport` search found one counterexample to a test assumption (seed 969: a stream that goes back with the same keys and catches up); it is now listed under the limits and excluded from that one bound
- Breaking the restart handling (statistics, NACK, TWCC) in 14 ways, one at a time, makes the tests fail each time

Before it (since then, source changes only in `statistics.ts`):

- Passed: `npm run test:sans-io`, `npm run sans-io:scriptc`, `npm run native:check`, `npm run test:types --workspace import-test`, upstream WPT at the pinned revision (`npm run wpt`), `tests/tools/wptJsTest.test.ts` with the submodule checked out
- `packages/rtp` tests: 2067 passed. `npm run test:browser --workspace packages/rtp` passed; `packages/rtp` has not changed since
- `pbt:deep`, no failure: `bwe`, `sender`, `simulcastRtx` and `retransmissionHistory` 1000 seeds each, `receptionReport` (`packages/rtp`) 2000 seeds

Not run: Firefox E2E, `npm run native:smoke`