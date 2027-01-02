/**
 * The deep property searches of `packages/webrtc` (`npm run pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 *
 * Default suites (the deep searches of AGENTS.md Do 7):
 *   fuzz      tests/pbt/fuzz/negotiationTransactionProperty.test.ts, 300 seeds x 20 steps
 *   scenario  tests/pbt/scenario/negotiationScenarioProperty.test.ts, 300 seeds
 *   model     tests/pbt/model/negotiationModelProperty.test.ts, 300 seeds x 10 steps
 *   leak      tests/pbt/leak/negotiationLeakProperty.test.ts, 300 seeds x 10 steps
 *             (P1 and P2 with 6 cycles) and P3 (heap slope over 200 cycles:
 *             retained heap and code spaces judged apart) for
 *             `--heap-seeds` (default 4) seeds
 *   gatheringEnd tests/pbt/gatheringEnd/gatheringEndProperty.test.ts, 300 seeds x 8 steps
 *             (end-of-candidates of `iceGatheringCompletion: "standard"`)
 *   gatheringConfig tests/pbt/gatheringConfig/gatheringConfigProperty.test.ts,
 *             300 seeds x 8 steps (`iceGatheringCompletion` values, preset, setConfiguration)
 *   heapVerdict tests/pbt/heapVerdict/heapVerdictProperty.test.ts, 300 seeds
 *             (the P3 heap verdicts on synthetic series)
 *   dtlsAssociationPlan tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts,
 *             300 seeds x 50 steps (reuse / new association / reject of a
 *             remote description's DTLS parameters, issue 927)
 *   handoverCarrier tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts,
 *             300 seeds x 30 steps (the carriers, fingerprint comparison and
 *             readiness / SRTP reset of a DTLS association handover, issue 927)
 *   mediaAdmission tests/pbt/mediaAdmission/mediaAdmissionProperty.test.ts,
 *             300 seeds x 60 steps (the media admission and replaced-pair flag
 *             of an ICE datagram against the develop order, issue 927)
 *   sackFlush tests/pbt/sackFlush/sackFlushProperty.test.ts, 300 seeds
 *             (the early return of the SACK notification against develop's
 *             unconditional DataChannel flush)
 * Media suites (not in the default list; pass them with `--suite`):
 *   twcc      tests/pbt/twcc/twccProperty.test.ts, 300 seeds x 3000 steps
 *   bwe       tests/pbt/bwe/bweProperty.test.ts, 300 seeds x 3 phases
 *   sender    tests/pbt/sender/senderProperty.test.ts, 300 seeds x 300 steps
 *   receiver  tests/pbt/receiver/receiverProperty.test.ts, 300 seeds x 300 steps
 *   receiverJitter tests/pbt/receiverJitter/receiverJitterProperty.test.ts, 300 seeds x 60 steps
 *             (receiver jitter against a BigInt model over timestamp wraps, pauses and jumps)
 *   receiverReport tests/pbt/receiverReport/receiverReportProperty.test.ts, 300 seeds x 800 steps
 *             (loss and sequence fields of Receiver Reports against a model)
 *   senderReport tests/pbt/senderReport/senderReportProperty.test.ts, 300 seeds x 60 steps
 *             (Sender Report counts and `outbound-rtp` stats over 2^32 packets and octets)
 *   receiverRekey tests/pbt/receiverRekey/receiverRekeyProperty.test.ts, 300 seeds x 200 steps
 *             (receivers and TWCC feedback after new SRTP keys against a new receiver)
 *   nackPosition tests/pbt/nackPosition/nackPositionProperty.test.ts, 300 seeds x 200 arrivals
 *             (numbers NACK asks for with FID RTX, media and RTX behind their own SRTP replay window)
 *   simulcastRtx tests/pbt/simulcastRtx/simulcastRtxProperty.test.ts, 300 seeds x 300 steps
 *   retransmissionHistory tests/pbt/retransmissionHistory/retransmissionHistoryProperty.test.ts,
 *             300 seeds x 300 steps (a fifth of them per sender seed)
 *   retransmissionBudget tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts,
 *             300 seeds x 300 steps (a fifth of them per sender seed)
 *   outgoingQueue tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts, 300 seeds x 300 steps
 *             (drops, order and completion of the GCC send FIFO)
 *   sendQueue tests/pbt/sendQueue/sendQueueProperty.test.ts, 300 seeds x 300 steps
 *             (encoder target and wait of the GCC send FIFO under any load)
 *   writtenTimeline tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts, 300 seeds x 60 steps
 *   wallclockTimestampStep tests/pbt/wallclockTimestampStep/wallclockTimestampStepProperty.test.ts,
 *             300 seeds x 40 boundaries
 *   notifySourceChanged tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts, 300 seeds
 *   remotePlayerSeek tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts, 300 seeds x 12 positions
 *   remotePlayerStream tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts, 300 seeds
 *             (one real-time playback each)
 *   spooledFile tests/pbt/spooledFile/spooledFileProperty.test.ts, 300 seeds x 30 reference operations
 *   h264ProfileLevel tests/pbt/h264ProfileLevel/h264ProfileLevelProperty.test.ts, 300 seeds x 200 pairs
 * SDP suites (not in the default list either):
 *   sdpCodecRules tests/pbt/sdpCodecRules/sdpCodecRulesProperty.test.ts, 300 seeds x 24 lines
 *   payloadTypeAssignment tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts, 300 seeds
 *   headerExtensionIds tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts, 150 seeds x 8 steps
 *             (configured, new m-line and answer RTP header extension IDs)
 *   headerExtensionNegotiation tests/pbt/headerExtensionIds/negotiationSequenceProperty.test.ts, 100 seeds x 12 operations
 *             (offer extension IDs over unapplied offers, negotiations, rollbacks, setConfiguration and stop)
 *   headerExtensionMode tests/pbt/headerExtensionMode/headerExtensionModeProperty.test.ts, 300 seeds x 8 packets
 *             (`"standard"` / `"passthrough"` header extension IDs, forms and drops of forwarded packets
 *             and of their NACK retransmissions, with or without RTX)
 *   headerExtensionForwarding tests/pbt/headerExtensionForwarding/headerExtensionForwardingProperty.test.ts, 100 seeds x 6 rounds
 *             (received extensions forwarded by URI, upstream with / without BUNDLE and renegotiated)
 *   sdpHpke tests/pbt/sdpHpke/sdpHpkeProperty.test.ts, 300 seeds x 4 exchanges
 *             (experimental SDP HPKE: edited `a=hpke` lines never give both sides the same keys; every key is handed over or erased)
 *   sdpHpkeRenegotiation tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts, 100 seeds x 5 negotiations
 *             (experimental SDP HPKE: adds, stops and offers from either side; mode changes before the first transport)
 *   sdpHpkeMedia tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts, 100 seeds x 6 operations
 *             (experimental SDP HPKE: RTP both ways over ICE restarts, rollbacks and lost DTLS)
 *   peerAuthMatrix tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts, 200 seeds
 *             (experimental peer authentication: every pair of modes connects as expected or not at all)
 *   peerAuthConfiguration tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts, 300 seeds x 8 operations
 *             (experimental peer authentication: which configurations and mode changes are accepted)
 *   sdpHpkeTampering tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts, 200 seeds
 *             (experimental SDP HPKE: changed descriptions are rejected or never connect)
 *   answerCodecs tests/pbt/answerCodecs/answerCodecsProperty.test.ts, 300 seeds x 30 scenarios
 *             (`resolveAnswerCodecs`: send / receive sets, auxiliary codecs, acceptance)
 *   codecHelpers tests/pbt/codecHelpers/codecHelpersProperty.test.ts, 300 seeds x 30 draws
 *             (`use*` codec helper defaults and options)
 *   wptDummyMedia tests/pbt/wptDummyMedia/wptDummyMediaProperty.test.ts, 300 seeds x 2 tracks
 *             (WPT runner dummy video track payloads)
 *   wptBrowserConfig tests/pbt/wptBrowserConfig/wptBrowserConfigProperty.test.ts, 300 seeds x 30 configs
 *             (WPT browser-compatible PeerConnection config)
 *
 *   npm run pbt:deep -- --suite twcc,bwe,sender,receiver,receiverJitter,receiverReport,senderReport,receiverRekey,nackPosition,simulcastRtx,retransmissionHistory,retransmissionBudget,outgoingQueue,sendQueue,writtenTimeline,wallclockTimestampStep,notifySourceChanged,remotePlayerSeek,remotePlayerStream,spooledFile,h264ProfileLevel
 *   npm run pbt:deep -- --suite sdpCodecRules,payloadTypeAssignment,headerExtensionIds,headerExtensionNegotiation,headerExtensionMode,headerExtensionForwarding,answerCodecs,codecHelpers,wptDummyMedia,wptBrowserConfig
 * DataChannel suites (not in the default list either):
 *   earlyMessage tests/pbt/earlyMessage/earlyMessageProperty.test.ts, 300 seeds per
 *             property (E1 with 6 actions): a message before the DATA_CHANNEL_ACK
 *   datachannelSend tests/pbt/datachannelSend/datachannelSendProperty.test.ts, 300 seeds
 *             x 12 sends (CI runs 6 seeds): input kinds, connecting / steady / queued timing,
 *             rejected inputs (unsupported values, over max-message-size)
 *
 *   npm run pbt:deep -- --suite earlyMessage,datachannelSend
 * The heap slope verdicts of P3 are statistical (`DeepShard.statistical`, the
 * `expect`s marked with `STATISTICAL_FAILURE_MARKER` whose message matches
 * `HEAP_VERDICT`): its failure counts in the exit code only when the
 * `--baseline` revision does not fail the same verdict at least as far past
 * its thresholds (`heapVerdictExcess`); without `--baseline` it is reported
 * as statistical. Other failures of P3 (an operation that threw, a timeout, a
 * crash) and P1 / P2 always count.
 *
 * Before review, compare with develop so failures develop also has are
 * reported as pre-existing instead of failing the run:
 *   git worktree add --detach /tmp/werift-develop origin/develop
 *   # link or install the dependencies of the worktree (root and packages/*)
 *   npm run pbt:deep -- --baseline /tmp/werift-develop
 * The fixed scenes and regression seeds run once in their own shard. Every
 * shard is its own vitest process running one file, so the leak property's
 * process-wide measurements (active resources, heap) never mix with another
 * shard's.
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const bytes = String.raw`-?\d+(?:\.\d+)? (?:B|KiB|MiB)`;
const slope = String.raw`slope ${bytes}/cycle \(R²=-?\d+\.\d+\) exceeds ${bytes}/cycle`;
const margin = String.raw`final median ${bytes} exceeds baseline ${bytes} \+ margin ${bytes}`;
const tailGrowth = String.raw`grew ${bytes}/cycle over the last \d+ cycles, more than ${bytes}/cycle`;
const RETAINED = "retainedHeapUsed: ";
const TAIL = ["codeHeapUsed: ", "heapUsed: "] as const;

/**
 * The message of a P3 heap verdict without `STATISTICAL_FAILURE_MARKER`
 * (`DeepShard.statisticalVerdict`).
 * @see tests/pbt/suites.test.ts "the split verdict $name is statistical and its excess grows with the leak"
 * @see tests/pbt/suites.test.ts "another assertion of the heap test does not match"
 */
export const HEAP_VERDICT = new RegExp(
  String.raw`^\[.*\]: (?:(?:${RETAINED})?(?:${slope}(?: and ${margin})?|${margin})|(?:${TAIL.join("|")})${tailGrowth}): expected true to be false // Object\.is equality$`,
);

const unit = { B: 1, KiB: 1024, MiB: 1024 * 1024 } as const;
const toBytes = (value: string, name: string) =>
  Number(value) * unit[name as keyof typeof unit];
const amount = String.raw`(-?\d+(?:\.\d+)?) (B|KiB|MiB)`;

/**
 * How far a heap verdict went past its thresholds, in bytes
 * (`DeepShard.statisticalExcess`).
 * @see tests/pbt/suites.test.ts "the excess is in bytes over each threshold"
 * @see tests/pbt/suites.test.ts "the excess of the %s tail verdict is its slope over the threshold"
 * @see tests/pbt/suites.test.ts "an excess that cannot be read is NaN and stays confirmed: %s"
 */
export function heapVerdictExcess(message: string) {
  const verdict = message.match(/^\[.*?\]: ((?:retainedH|codeH|h)eapUsed: )?/);
  const prefix = verdict?.[1];
  if (prefix && (TAIL as readonly string[]).includes(prefix)) {
    const g = message.match(
      new RegExp(
        String.raw`^\[.*?\]: ${prefix}grew ${amount}/cycle over the last \d+ cycles, more than ${amount}/cycle: `,
      ),
    );
    return g ? [toBytes(g[1], g[2]) - toBytes(g[3], g[4])] : undefined;
  }
  const excess: number[] = [];
  const s = message.match(
    new RegExp(
      String.raw`slope ${amount}/cycle \(R²=[^)]*\) exceeds ${amount}/cycle`,
    ),
  );
  if (s) excess.push(toBytes(s[1], s[2]) - toBytes(s[3], s[4]));
  const m = message.match(
    new RegExp(
      String.raw`final median ${amount} exceeds baseline ${amount} \+ margin ${amount}`,
    ),
  );
  if (m) {
    excess.push(
      toBytes(m[1], m[2]) - toBytes(m[3], m[4]) - toBytes(m[5], m[6]),
    );
  }
  return excess.length > 0 ? excess : undefined;
}

const config: DeepSearchConfig = {
  defaultSuites: [
    "fuzz",
    "scenario",
    "model",
    "leak",
    "gatheringEnd",
    "gatheringConfig",
    "heapVerdict",
    "dtlsAssociationPlan",
    "handoverCarrier",
    "mediaAdmission",
    "sackFlush",
  ],
  env: {
    WERIFT_NEGOTIATION_MODEL_SHRINK: "0",
    WERIFT_NEGOTIATION_LEAK_SHRINK: "0",
  },
  // 1 分割あたりの時間が長い順 (leak、20 step の fuzz、…) に並べ、最後に待つ時間を減らす。
  suites: {
    constructorProps: {
      file: "tests/pbt/constructorProps/constructorPropsProperty.test.ts",
      prefix: "WERIFT_WEBRTC_CONSTRUCTOR_PROPS",
    },
    leak: {
      file: "tests/pbt/leak/negotiationLeakProperty.test.ts",
      steps: 10,
      description:
        "P1 / P2 (6 cycles) per seed, P3 heap slope for --heap-seeds seeds",
      shards: ({ seeds, steps, ranges, option }) => {
        const file = "tests/pbt/leak/negotiationLeakProperty.test.ts";
        const heapSeeds = Number(option("heap-seeds") ?? 4);
        return [
          {
            label: "leak fixed scenes",
            file,
            pattern: "fixed: |close timing: ",
            env: { WERIFT_NEGOTIATION_LEAK_SEEDS: "0" },
          },
          ...ranges(seeds).map(({ first, count }) => ({
            label: `leak seeds ${first}-${first + count - 1}`,
            file,
            pattern: "seed \\d+ \\(replay",
            env: {
              WERIFT_NEGOTIATION_LEAK_SEED: String(first),
              WERIFT_NEGOTIATION_LEAK_SEEDS: String(count),
              WERIFT_NEGOTIATION_LEAK_STEPS: steps ?? "10",
              WERIFT_NEGOTIATION_LEAK_CYCLES: "6",
            },
          })),
          // P3 (heap slope) は 1 seed を 1 プロセスで実行する (heap を他の seed と混ぜない)。
          // 閾値の判定 (STATISTICAL_FAILURE_MARKER の assertion) の失敗だけは
          // 統計的なものとして、--baseline の比較でだけ判定する。
          ...ranges(heapSeeds, 1).map(({ first }) => ({
            label: `leak heap seed ${first}`,
            file,
            pattern: "heap seed \\d+ ",
            env: {
              WERIFT_NEGOTIATION_LEAK_SEED: String(first),
              WERIFT_NEGOTIATION_LEAK_SEEDS: "1",
              WERIFT_NEGOTIATION_LEAK_HEAP: "1",
            },
            statistical: true,
            statisticalVerdict: HEAP_VERDICT,
            statisticalExcess: heapVerdictExcess,
          })),
        ];
      },
    },
    fuzz: {
      file: "tests/pbt/fuzz/negotiationTransactionProperty.test.ts",
      steps: 20,
      shards: ({ seeds, steps, ranges }) => {
        const file = "tests/pbt/fuzz/negotiationTransactionProperty.test.ts";
        return [
          // 回帰 seed は FUZZ_SEED を指定しない実行にだけ含まれる。
          {
            label: "fuzz regressions",
            file,
            pattern: "regression seed",
            env: {},
          },
          ...ranges(seeds).map(({ first, count }) => ({
            label: `fuzz seeds ${first}-${first + count - 1}`,
            file,
            // Vitest 5 joins describe and test names with " > " (Vitest 4: " ").
            pattern: "^negotiation transaction property (> )?seed ",
            env: {
              WERIFT_NEGOTIATION_FUZZ_SEED: String(first),
              WERIFT_NEGOTIATION_FUZZ_SEEDS: String(count),
              WERIFT_NEGOTIATION_FUZZ_STEPS: steps ?? "20",
            },
          })),
        ];
      },
    },
    model: {
      file: "tests/pbt/model/negotiationModelProperty.test.ts",
      shards: ({ seeds, steps, ranges }) => {
        const file = "tests/pbt/model/negotiationModelProperty.test.ts";
        return [
          {
            label: "model fixed scenes",
            file,
            pattern: "fixed: ",
            env: { WERIFT_NEGOTIATION_MODEL_SEEDS: "0" },
          },
          ...ranges(seeds).map(({ first, count }) => ({
            label: `model seeds ${first}-${first + count - 1}`,
            file,
            pattern: " seed \\d+ \\(replay",
            env: {
              WERIFT_NEGOTIATION_MODEL_SEED: String(first),
              WERIFT_NEGOTIATION_MODEL_SEEDS: String(count),
              ...(steps ? { WERIFT_NEGOTIATION_MODEL_STEPS: steps } : {}),
            },
          })),
        ];
      },
    },
    scenario: {
      file: "tests/pbt/scenario/negotiationScenarioProperty.test.ts",
      shards: ({ seeds, steps, ranges }) => {
        const file = "tests/pbt/scenario/negotiationScenarioProperty.test.ts";
        return [
          { label: "scenario fixed scenes", file, pattern: "fixed: ", env: {} },
          ...ranges(seeds).map(({ first, count }) => ({
            label: `scenario seeds ${first}-${first + count - 1}`,
            file,
            pattern: " seed \\d+$",
            env: {
              WERIFT_NEGOTIATION_SCENARIO_SEED: String(first),
              WERIFT_NEGOTIATION_SCENARIO_SEEDS: String(count),
              ...(steps ? { WERIFT_NEGOTIATION_SCENARIO_STEPS: steps } : {}),
            },
          })),
        ];
      },
    },
    gatheringEnd: {
      file: "tests/pbt/gatheringEnd/gatheringEndProperty.test.ts",
      prefix: "WERIFT_GATHERING_END",
    },
    gatheringConfig: {
      file: "tests/pbt/gatheringConfig/gatheringConfigProperty.test.ts",
      prefix: "WERIFT_GATHERING_CONFIG",
    },
    heapVerdict: {
      file: "tests/pbt/heapVerdict/heapVerdictProperty.test.ts",
      prefix: "WERIFT_HEAP_VERDICT",
    },
    dtlsAssociationPlan: {
      file: "tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts",
      prefix: "WERIFT_DTLS_ASSOCIATION_PLAN",
    },
    handoverCarrier: {
      file: "tests/pbt/handoverCarrier/handoverCarrierProperty.test.ts",
      prefix: "WERIFT_HANDOVER_CARRIER",
    },
    mediaAdmission: {
      file: "tests/pbt/mediaAdmission/mediaAdmissionProperty.test.ts",
      prefix: "WERIFT_MEDIA_ADMISSION",
    },
    sackFlush: {
      file: "tests/pbt/sackFlush/sackFlushProperty.test.ts",
      prefix: "WERIFT_SACK_FLUSH",
    },
    sender: {
      file: "tests/pbt/sender/senderProperty.test.ts",
      prefix: "WERIFT_SENDER",
    },
    receiver: {
      file: "tests/pbt/receiver/receiverProperty.test.ts",
      prefix: "WERIFT_RECEIVER",
    },
    simulcastRtx: {
      file: "tests/pbt/simulcastRtx/simulcastRtxProperty.test.ts",
      prefix: "WERIFT_SIMULCAST_RTX",
    },
    retransmissionHistory: {
      file: "tests/pbt/retransmissionHistory/retransmissionHistoryProperty.test.ts",
      prefix: "WERIFT_RETRANSMISSION_HISTORY",
    },
    retransmissionBudget: {
      file: "tests/pbt/retransmissionBudget/retransmissionBudgetProperty.test.ts",
      prefix: "WERIFT_RETRANSMISSION_BUDGET",
    },
    outgoingQueue: {
      file: "tests/pbt/outgoingQueue/outgoingQueueProperty.test.ts",
      prefix: "WERIFT_OUTGOING_QUEUE",
    },
    sendQueue: {
      file: "tests/pbt/sendQueue/sendQueueProperty.test.ts",
      prefix: "WERIFT_SEND_QUEUE",
    },
    bwe: { file: "tests/pbt/bwe/bweProperty.test.ts", prefix: "WERIFT_BWE" },
    twcc: {
      file: "tests/pbt/twcc/twccProperty.test.ts",
      prefix: "WERIFT_TWCC",
    },
    writtenTimeline: {
      file: "tests/pbt/writtenTimeline/writtenTimelineProperty.test.ts",
      prefix: "WERIFT_WRITTEN_TIMELINE",
    },
    wallclockTimestampStep: {
      file: "tests/pbt/wallclockTimestampStep/wallclockTimestampStepProperty.test.ts",
      prefix: "WERIFT_WALLCLOCK_STEP",
    },
    notifySourceChanged: {
      file: "tests/pbt/notifySourceChanged/notifySourceChangedProperty.test.ts",
      prefix: "WERIFT_SOURCE_CHANGE_STEP",
    },
    remotePlayerSeek: {
      file: "tests/pbt/remotePlayerSeek/remotePlayerSeekProperty.test.ts",
      prefix: "WERIFT_REMOTE_PLAYER_SEEK",
    },
    sdpHpke: {
      file: "tests/pbt/sdpHpke/sdpHpkeProperty.test.ts",
      prefix: "WERIFT_SDP_HPKE",
    },
    sdpHpkeRenegotiation: {
      file: "tests/pbt/sdpHpkeRenegotiation/sdpHpkeRenegotiationProperty.test.ts",
      prefix: "WERIFT_SDP_HPKE_RENEGOTIATION",
      seeds: 100,
      steps: 5,
    },
    sdpHpkeMedia: {
      file: "tests/pbt/sdpHpkeMedia/sdpHpkeMediaProperty.test.ts",
      prefix: "WERIFT_SDP_HPKE_MEDIA",
      seeds: 100,
      steps: 6,
    },
    peerAuthMatrix: {
      file: "tests/pbt/peerAuthMatrix/peerAuthMatrixProperty.test.ts",
      prefix: "WERIFT_PEER_AUTH_MATRIX",
      seeds: 200,
    },
    sdpHpkeTampering: {
      file: "tests/pbt/sdpHpkeTampering/sdpHpkeTamperingProperty.test.ts",
      prefix: "WERIFT_SDP_HPKE_TAMPERING",
      seeds: 200,
    },
    peerAuthConfiguration: {
      file: "tests/pbt/peerAuthConfiguration/peerAuthConfigurationProperty.test.ts",
      prefix: "WERIFT_PEER_AUTH_CONFIGURATION",
      steps: 8,
    },
    spedKeyShare: {
      file: "tests/pbt/spedKeyShare/spedKeyShareProperty.test.ts",
      prefix: "WERIFT_SPED_KEY_SHARE",
    },
    remotePlayerStream: {
      file: "tests/pbt/remotePlayerStream/remotePlayerStreamProperty.test.ts",
      prefix: "WERIFT_REMOTE_PLAYER_STREAM",
    },
    spooledFile: {
      file: "tests/pbt/spooledFile/spooledFileProperty.test.ts",
      prefix: "WERIFT_SPOOLED_FILE",
    },
    h264ProfileLevel: {
      file: "tests/pbt/h264ProfileLevel/h264ProfileLevelProperty.test.ts",
      prefix: "WERIFT_H264_PROFILE_LEVEL",
    },
    sdpCodecRules: {
      file: "tests/pbt/sdpCodecRules/sdpCodecRulesProperty.test.ts",
      prefix: "WERIFT_SDP_CODEC_RULES",
    },
    payloadTypeAssignment: {
      file: "tests/pbt/payloadTypeAssignment/payloadTypeAssignmentProperty.test.ts",
      prefix: "WERIFT_PAYLOAD_TYPE_ASSIGNMENT",
    },
    headerExtensionIds: {
      file: "tests/pbt/headerExtensionIds/headerExtensionIdsProperty.test.ts",
      prefix: "WERIFT_HEADER_EXTENSION_IDS",
    },
    headerExtensionNegotiation: {
      file: "tests/pbt/headerExtensionIds/negotiationSequenceProperty.test.ts",
      prefix: "WERIFT_HEADER_EXTENSION_NEGOTIATION",
    },
    headerExtensionMode: {
      file: "tests/pbt/headerExtensionMode/headerExtensionModeProperty.test.ts",
      prefix: "WERIFT_HEADER_EXTENSION_MODE",
    },
    headerExtensionForwarding: {
      file: "tests/pbt/headerExtensionForwarding/headerExtensionForwardingProperty.test.ts",
      prefix: "WERIFT_HEADER_EXTENSION_FORWARDING",
    },
    answerCodecs: {
      file: "tests/pbt/answerCodecs/answerCodecsProperty.test.ts",
      prefix: "WERIFT_ANSWER_CODECS",
    },
    codecHelpers: {
      file: "tests/pbt/codecHelpers/codecHelpersProperty.test.ts",
      prefix: "WERIFT_CODEC_HELPERS",
    },
    wptDummyMedia: {
      file: "tests/pbt/wptDummyMedia/wptDummyMediaProperty.test.ts",
      prefix: "WERIFT_WPT_DUMMY_MEDIA",
    },
    wptBrowserConfig: {
      file: "tests/pbt/wptBrowserConfig/wptBrowserConfigProperty.test.ts",
      prefix: "WERIFT_WPT_BROWSER_CONFIG",
    },
    earlyMessage: {
      file: "tests/pbt/earlyMessage/earlyMessageProperty.test.ts",
      prefix: "WERIFT_EARLY_MESSAGE",
    },
    datachannelSend: {
      file: "tests/pbt/datachannelSend/datachannelSendProperty.test.ts",
      prefix: "WERIFT_DATACHANNEL_SEND",
    },
    receiverJitter: {
      file: "tests/pbt/receiverJitter/receiverJitterProperty.test.ts",
      prefix: "WERIFT_RECEIVER_JITTER",
    },
    receiverReport: {
      file: "tests/pbt/receiverReport/receiverReportProperty.test.ts",
      prefix: "WERIFT_RECEIVER_REPORT",
    },
    senderReport: {
      file: "tests/pbt/senderReport/senderReportProperty.test.ts",
      prefix: "WERIFT_SENDER_REPORT",
    },
    nackPosition: {
      file: "tests/pbt/nackPosition/nackPositionProperty.test.ts",
      prefix: "WERIFT_NACK_POSITION",
    },
    receiverRekey: {
      file: "tests/pbt/receiverRekey/receiverRekeyProperty.test.ts",
      prefix: "WERIFT_RECEIVER_REKEY",
    },
  },
};

export default config;
