Brings #1001 by n0rt0nthec4t up to date with `develop`, keeping the original commit and authorship. #1001 conflicts with the TWCC receiver changes merged in #1012.

When a feedback has reported a packet as not received and the packet arrives later, the receiver now reports it as received, once. This covers the last 256 reported transport sequence numbers. Consecutive corrections share one feedback, and the next regular feedback still starts where the previous one ended.

### Changes on top of #1001

- Corrections go through the feedback splitting from #1012, so late arrivals more than about 8.19 s apart keep correct receive times.
- New SRTP keys also clear the remembered holes. Otherwise a number lost under the old keys could be reported to the new peer.
- The receiver property test assumed that one flush sends several feedbacks only for gaps above 8.19 s. It now also checks corrections: only numbers reported as lost, only inside the window, at most once, and the correct final status for every packet.
- Send side: `TwccFeedbackAdapter` marks late and corrected packets (`TwccPacketFeedback.late` / `correction`) and recognizes a correction whose loss report did not arrive from `fbPktCount` and the reported ranges.
- The lightweight estimator measures only packets reported in order. Packets whose report is missing count with the size and send time the sender recorded, at the received share of the reported bytes. From the first missing feedback on, it counts only from one reported end of a burst (video frame) to another, or 100 ms units of sending without bursts, and publishes after 100 ms of them; under 20% reported it publishes nothing. An unfinished frame counts neither its bytes nor its time. The next measurement goes on from the last complete unit. Such a measurement leaves out pauses of the source above 500 ms and starts over after 3 s; it returns to counting every packet when a measurement without missing feedback times out. Before, one correction could lower `availableBitrate` to about a third of the real rate.
- A fixed test covers large frames under sustained feedback loss (10 to 15 fps, 100 to 200 packets per frame, 10 to 30% loss), and an opt-in test compares the same runs with `develop`.
- Known effect: an older werift sender does not know corrections, so its lightweight estimate drops temporarily on late arrivals when only the receiving side is updated (libwebrtc receivers have the same effect). Described in the changelog and the README.
- GCC counts a corrected packet for loss and the acknowledged bitrate, not for probes, delay or RTT. Before, one late probe packet could halve the start bitrate.
- The bandwidth property test runs reordered paths through `ReceiverTWCC`, with lost and reordered feedback, and compares with and without corrections. It also draws video streams (2 to 60 fps, 3 to 300 packets per frame), with and without pauses of the source, rate changes and an older receiver, and checks that every published value is finite and, when measured across missing feedback, close to the real rate.
- Two unit tests (new keys, split corrections), a changelog entry, the `GCC_KNOWN_DIFFERENCES` text, and regenerated docs.

### Review

- Read every changed line of #1001. No network, file, or dynamic-code additions, no hidden characters, and no changes to dependencies, CI, or build scripts.
- werift's sender keeps lost packets in its history until a feedback reports them as received, so corrections match. Its estimators had to be changed to not take the late arrival for a slower path (see above).
- Cost: reordering adds RTCP packets, one per run of consecutive corrections. The largest burst was 11 feedbacks in about 1.17 million simulated arrivals.
- A packet that arrives after the 256-number window stays reported as lost, as before.

### Verification of the first version (Node 22, Linux)

- Passed: `npm run type`, `npm run sans-io:check`, `npm run doc:check`, Biome on the changed files, `npm run test:sim`
- `npm run pbt:deep -- --suite twcc,bwe,sender,receiver,receiverRekey`: 5,400 passed, 0 failed
- `packages/webrtc` tests: 39 failures, the same 39 as on `develop` in this environment
- Not run: browser E2E, `npm run test:interop-develop`, and the other media suites of `pbt:deep`

### Acceptance test

`packages/webrtc/tests/media/twcc.acceptance.test.ts` (5 tests, about 1.5 s): (1) two real peers, one RTP packet held in front of the socket: reported as not received, then as received exactly once, and the regular reports go on without a gap; (2, 3) lightweight stays within 0.8 to 1.1 times the real rate with 1% late packets, without and with 30% feedback loss; (4) lightweight with large frames and 30% feedback loss; (5) GCC with one late probe packet at the start. 2 to 5 run on a simulated clock, 5 also with a simulated receiver. All 5 fail on `develop` (`a0573c733`).

Each mechanism broken on its own, and the tests that failed:

| Broken | Failed |
|---|---|
| Receiver drops the late packet | 1, 2, 3 |
| A correction moves the regular report position | 1, 3 |
| Lightweight measures late packets | 2 |
| Lightweight keeps a correction whose loss report did not arrive | 3 |
| Lightweight ignores missing reports | 3, 4 |
| `CumulativeResult` counts every packet after missing reports | 3, 4 |
| GCC uses corrections for probes and delay | 5 |
| The adapter does not mark corrections | 5 |

Changed while writing it: 3 first checked only the lower bound and did not detect the fourth row, whose effect is a rate up to twice the real one, so it now also has an upper bound. Not covered here, only by unit and property tests: the 256-number window, new SRTP keys, and the split of corrections.

---
_Generated by [Claude Code](https://claude.ai/code)_