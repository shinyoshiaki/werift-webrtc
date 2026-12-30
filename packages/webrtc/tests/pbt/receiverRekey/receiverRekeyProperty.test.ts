import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { Red } from "../../../../rtp/src";
import {
  defaultPeerConfig,
  RtcpSenderInfo,
  RtcpSrPacket,
  type RtpPacket,
  TwccFeedbackAdapter,
} from "../../../src";
import { ReceiverTWCC } from "../../../src/media/receiver/receiverTwcc";
import type { RTCRtpReceiver } from "../../../src/media/rtpReceiver";
import {
  createMediaRtpPacket,
  createPaddingOnlyRtpPacket,
  createRtxRtpPacket,
  createVideoReceiver,
  defaultVideoSsrc,
  getReceiverNack,
} from "../../media/rtpReceiverTestUtils";
import { decodeTwccFeedback, twccSentInfo } from "../../media/twccTestUtils";
import {
  type ReceiverSetup,
  type ReceiverStep,
  randomReceiverGenerations,
  randomReceiverSetup,
  randomTwccGenerations,
} from "./generator";

/** 交渉していない payload type */
const unknownPayloadType = 110;
/** RID の経路で使う RID */
const layerRid = "high";

/**
 * Properties of the receive side after new SRTP keys (the peer restarted its
 * DTLS association), for any numbers the peer continues from
 * (`receiverRekey/generator.ts`):
 *
 * - TWCC: each feedback goes to the peer that holds the current keys, with its
 *   own send history (`TwccFeedbackAdapter`). It reports as received exactly
 *   the packets of its generation that arrived, never one of an earlier
 *   generation, also when the periodic feedback runs before the first packet;
 * - `RTCRtpReceiver`: after the key change it does what a new receiver does
 *   with the same packets, routed by SSRC or RID: the packets delivered (RTX,
 *   RED, padding filter, unnegotiated payload types) and their numbers, the numbers NACK asks for, LSR / DLSR and the loss in the Receiver Report,
 *   except that the cumulative loss continues.
 *
 * CI runs `WERIFT_RECEIVER_REKEY_SEEDS` (default 60) seeds from
 * `WERIFT_RECEIVER_REKEY_SEED` (default 1), `WERIFT_RECEIVER_REKEY_STEPS`
 * (default 200) steps each. A failing title prints the replay environment.
 */
describe(
  "the receive side after new SRTP keys (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_RECEIVER_REKEY",
      { seeds: 60, steps: 200 },
    );
    const coverage = {
      "packets pending at a key change": 0,
      "pending number sent again by the new peer": 0,
      "timer between a key change and the next packet": 0,
      "TWCC loss reported": 0,
      "sequence number wrap": 0,
      "NACK holes at the key change": 0,
      "NACK holes after the key change": 0,
      "RTX before media": 0,
      "padding before the key change": 0,
      "Sender Report before the key change": 0,
      "RED block recovered after the key change": 0,
      "loss before the key change": 0,
      "loss after the key change": 0,
      "report between the key change and the next packet": 0,
      "unknown payload first after the key change, padding before (ssrc)": 0,
      "unknown payload first after the key change, padding before (rid)": 0,
      "only unknown payloads before the key change, padding filtered after": 0,
    };

    test.each(cases)(
      title(
        "TWCC feedback reports only what the peer of the current keys sent",
      ),
      ({ seed }) => {
        // Arrange: 鍵ごとに、送信履歴を持つ相手が 1 つある
        const stream = randomTwccGenerations(seededRandom(seed), steps);
        const newPeer = () => ({
          history: new TwccFeedbackAdapter(Number.POSITIVE_INFINITY),
          sent: new Set<number>(),
          arrived: [] as number[],
          reported: [] as number[],
          lost: new Set<number>(),
        });
        let peer = newPeer();
        const transport = {
          srtp: {},
          // 送信時の鍵を持つ相手だけが feedback を読める
          sendRtcp: async (packets: { serialize(): Buffer }[]) => {
            for (const packet of packets) {
              for (const { extSeq, received } of peer.history.onFeedback(
                decodeTwccFeedback(packet),
                0,
              )) {
                if (received) peer.reported.push(extSeq);
                else peer.lost.add(extSeq);
              }
            }
          },
        };
        const receiver = new ReceiverTWCC(transport as never, 1, 2);
        receiver.twccRunning = false;
        /** まだ報告していない、今の鍵で届いた番号 */
        let pending: number[] = [];
        let pendingBefore: number[] = [];
        let rekeyed = false;

        const flush = () => {
          (receiver as any).sendTWCC();
          pending = [];
          // Assert: 今の相手から届いた分だけが、1 回ずつ受信済みになる
          expect(peer.reported).toEqual(peer.arrived);
          // Assert: 未受信とされた番号は、今の相手が送って届かなかったもの
          const arrived = new Set(peer.arrived);
          const wrong = [...peer.lost].filter(
            (ext) => !peer.sent.has(ext) || arrived.has(ext),
          );
          expect(wrong).toEqual([]);
          if (peer.lost.size > 0) coverage["TWCC loss reported"]++;
        };

        for (const step of stream) {
          if (step.kind === "rekey") {
            // Act: 鍵が入れ替わり、相手は送信履歴のない状態から始める
            if (pending.length > 0)
              coverage["packets pending at a key change"]++;
            pendingBefore = pending;
            pending = [];
            transport.srtp = {};
            peer = newPeer();
            rekeyed = true;
          } else if (step.kind === "timer") {
            // Act: 周期送信が走る
            if (rekeyed && pendingBefore.length > 0) {
              coverage["timer between a key change and the next packet"]++;
            }
            flush();
          } else {
            // Act: 相手が送り、欠落しなければ届く
            const { ext, lost } = step;
            peer.history.onSent(twccSentInfo(ext, 1200, 0));
            peer.sent.add(ext);
            if (pendingBefore.some((old) => ((old ^ ext) & 0xffff) === 0)) {
              coverage["pending number sent again by the new peer"]++;
            }
            if (ext > 0xffff) coverage["sequence number wrap"]++;
            if (lost) continue;
            rekeyed = false;
            peer.arrived.push(ext);
            pending.push(ext);
            receiver.handleTWCC(ext & 0xffff);
            if (pending.length > 10) pending = [];
            // Assert: 今の鍵で 11 個届くまでは、報告を早めない
            expect(peer.arrived.length - peer.reported.length).toBe(
              pending.length,
            );
          }
        }
        flush();
      },
    );

    /** Arrange: 届いた packet を記録する受信器 */
    const recordedReceiver = (
      kind: "video" | "audio",
      { route, ...options }: ReceiverSetup,
    ) => {
      const { receiver, track, dtls } = createVideoReceiver({
        ...(kind === "audio" ? { kind, red: true } : { nack: true, rtx: true }),
        peerConfig: { ...defaultPeerConfig, ...options },
      });
      receiver.trackByRID[layerRid] = track;
      dtls.srtp = {} as typeof dtls.srtp;
      const delivered: string[] = [];
      track.onReceiveRtp.subscribe(({ header, payload }, _extensions, info) => {
        delivered.push(`${info?.type} ${header.sequenceNumber} ${payload}`);
      });
      /** 媒体の SSRC の packet を、SSRC か RID の経路で渡す */
      const deliver = (packet: RtpPacket) =>
        route === "rid"
          ? receiver.handleRtpByRid(packet, layerRid, {})
          : receiver.handleRtpBySsrc(packet, {});
      return { receiver, dtls, delivered, deliver };
    };

    /** Act: 1 step を受信器に渡す。payload には世代と番号が入る */
    const receive = (
      { receiver, deliver }: ReturnType<typeof recordedReceiver>,
      step: ReceiverStep,
      generation: string,
      rtxSeq: number,
    ) => {
      const payload = (seq: number) => Buffer.from(`${generation}:${seq}`);
      if (step.kind === "sr") {
        receiver.handleRtcpPacket(
          new RtcpSrPacket({
            ssrc: defaultVideoSsrc,
            senderInfo: new RtcpSenderInfo({
              ntpTimestamp: BigInt(step.ntpSeconds) << 32n,
              rtpTimestamp: 0,
              packetCount: 0,
              octetCount: 0,
            }),
          }),
        );
      } else if (step.kind === "red") {
        const red = new Red();
        for (let back = step.redundant; back > 0; back--) {
          red.blocks.push({
            block: payload((step.seq - back) & 0xffff),
            blockPT: 96,
            timestampOffset: back * 960,
          });
        }
        red.blocks.push({ block: payload(step.seq), blockPT: 96 });
        deliver(
          createMediaRtpPacket({
            sequenceNumber: step.seq,
            payloadType: 111,
            payload: red.serialize(),
          }),
        );
      } else if (step.kind === "padding") {
        deliver(createPaddingOnlyRtpPacket({ sequenceNumber: step.seq }));
      } else if (step.kind === "unknown") {
        deliver(
          createMediaRtpPacket({
            sequenceNumber: step.seq,
            payloadType: unknownPayloadType,
            payload: payload(step.seq),
          }),
        );
      } else if (step.kind === "media" || step.kind === "rtx") {
        const media = createMediaRtpPacket({
          sequenceNumber: step.seq,
          payload: payload(step.seq),
        });
        if (step.kind === "media") deliver(media);
        // RTX の SSRC は記述 (FID) で媒体と組になっている
        else
          receiver.handleRtpBySsrc(createRtxRtpPacket(media, 97, rtxSeq), {});
      }
    };

    /** Act: Receiver Report の、媒体の SSRC の block を読む */
    const readReport = (receiver: RTCRtpReceiver) =>
      (receiver as any)
        .buildReceiverReports()
        .flatMap((rr: { reports: { ssrc: number }[] }) => rr.reports)
        .find((r: { ssrc: number }) => r.ssrc === defaultVideoSsrc);

    test.each(
      cases.flatMap(({ seed }) => [
        { seed, kind: "video" as const },
        { seed, kind: "audio" as const },
      ]),
    )(
      title("a receiver ($kind) continues like a new one"),
      ({ seed, kind }) => {
        // Arrange: 鍵が入れ替わる受信器と、入れ替え後に作った受信器
        const rng = seededRandom(seed);
        const setup = randomReceiverSetup(rng);
        const [before, after] = randomReceiverGenerations(rng, steps, kind);
        let nowMs = 1_000;
        const clock = vi
          .spyOn(performance, "now")
          .mockImplementation(() => nowMs);
        const rekeyed = recordedReceiver(kind, setup);
        const fresh = recordedReceiver(kind, setup);
        const nack = getReceiverNack(rekeyed.receiver);
        try {
          before.forEach((step, i) => {
            if (step.kind === "wait") nowMs += step.ms;
            else receive(rekeyed, step, "old", i);
            if (step.kind === "padding") {
              coverage["padding before the key change"]++;
            }
            if (step.kind === "sr") {
              coverage["Sender Report before the key change"]++;
            }
          });
          // 累積の損失を控える。報告はまだしていない損失が残っていることもある
          const lostBefore: number =
            (rekeyed.receiver as any).remoteStreams[defaultVideoSsrc]
              ?.packets_lost ?? 0;
          if (lostBefore > 0) coverage["loss before the key change"]++;
          const kinds = (steps: ReceiverStep[]) =>
            steps.flatMap((s) => ("seq" in s ? [s.kind] : []));
          if (
            setup.deliverUnknownPayloadRtp &&
            setup.filterProbePaddingOnReceiveRtp
          ) {
            if (
              kinds(before).includes("padding") &&
              kinds(after)[0] === "unknown"
            ) {
              coverage[
                `unknown payload first after the key change, padding before (${setup.route})`
              ]++;
            }
            if (
              kinds(before).every((k) => k === "unknown") &&
              kinds(after).includes("padding")
            ) {
              coverage[
                "only unknown payloads before the key change, padding filtered after"
              ]++;
            }
          }
          if (nack.lostSeqNumbers.length > 0) {
            coverage["NACK holes at the key change"]++;
          }
          rekeyed.delivered.length = 0;

          // Act: 鍵が入れ替わる
          rekeyed.dtls.srtp = {} as typeof rekeyed.dtls.srtp;
          let media = false;
          after.forEach((step, i) => {
            const at = `step ${i} ${JSON.stringify(step)}`;
            if (step.kind === "wait") {
              nowMs += step.ms;
            } else if (step.kind === "report") {
              // Act: 両方の Receiver Report を作る
              const actual = readReport(rekeyed.receiver);
              const expected = readReport(fresh.receiver);
              // Assert: 累積の損失は前の分に足され、ほかは新しい受信器と同じ
              if (expected) {
                expect(
                  {
                    fractionLost: actual.fractionLost,
                    packetsLost: actual.packetsLost - lostBefore,
                    lastSequence: actual.highestSequence & 0xffff,
                    lsr: actual.lsr,
                    dlsr: actual.dlsr,
                  },
                  at,
                ).toEqual({
                  fractionLost: expected.fractionLost,
                  packetsLost: expected.packetsLost,
                  lastSequence: expected.highestSequence & 0xffff,
                  lsr: expected.lsr,
                  dlsr: expected.dlsr,
                });
                if (expected.packetsLost > 0) {
                  coverage["loss after the key change"]++;
                }
              } else if (actual) {
                coverage["report between the key change and the next packet"]++;
                // Assert: 新しい鍵で何も届く前は、前の区間の損失を伝えない
                expect(actual.fractionLost, at).toBe(0);
              }
            } else {
              // Act: 両方に同じ packet を渡す
              if (step.kind === "rtx" && !media) coverage["RTX before media"]++;
              if (step.kind === "media") media = true;
              receive(rekeyed, step, "new", i);
              receive(fresh, step, "new", i);
            }
            // Assert: NACK が求める番号は新しい受信器と同じ
            const holes = getReceiverNack(fresh.receiver).lostSeqNumbersOf(
              defaultVideoSsrc,
            );
            if (step.kind !== "wait") {
              expect(nack.lostSeqNumbersOf(defaultVideoSsrc), at).toEqual(
                holes,
              );
            }
            if (holes.length > 0) coverage["NACK holes after the key change"]++;
          });

          // Assert: アプリに届く packet と番号は新しい受信器と同じ
          expect(rekeyed.delivered).toEqual(fresh.delivered);
          if (kind === "audio") {
            const arrived = new Set(
              after.flatMap((s) => (s.kind === "red" ? [s.seq] : [])),
            );
            coverage["RED block recovered after the key change"] +=
              fresh.delivered.filter(
                (d) => !arrived.has(Number(d.split(" ")[1])),
              ).length;
          }
        } finally {
          rekeyed.receiver.stop();
          fresh.receiver.stop();
          clock.mockRestore();
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered every situation the properties are about",
      () => {
        // Assert: 場面がすべて出た
        for (const [key, hits] of Object.entries(coverage)) {
          expect(hits, key).toBeGreaterThan(0);
        }
      },
    );
  },
);
