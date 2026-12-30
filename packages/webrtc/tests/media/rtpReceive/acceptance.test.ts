import { afterEach, describe, expect, test, vi } from "vitest";

import {
  RTCRtpCodecParameters,
  type RtcpPacket,
  RtcpRrPacket,
  RtcpTransportLayerFeedback,
  RtpPacket,
  useNACK,
  useSdesMid,
  useTransportWideCC,
  useTWCC,
} from "../../../src";
import { GenericNack, TransportWideCC } from "../../../src/imports/rtp";
import { ReceiverTWCC } from "../../../src/media/receiver/receiverTwcc";
import { microTime } from "../../../src/utils";
import {
  connectedMediaAndDataPeers,
  restartDtlsClient,
} from "../../transport/dtlsPeerRestartUtils";
import { waitUntil } from "../../utils";

/**
 * Acceptance test of ticket 86021259 (#992-#995, #997): what a receiver
 * reports to the sender stays right when the RTP timestamp wraps, when packets
 * arrive between two TWCC ticks, and when the peer restarts DTLS with other
 * sequence numbers. Two real RTCPeerConnections over local ICE / DTLS / SRTP;
 * every report is read where the sender of pc1 receives it.
 */
const TIMEOUT = { timeout: 30_000 };

/** werift が NACK を送るのは映像だけなので、映像で確かめる */
const config = {
  codecs: {
    video: [
      new RTCRtpCodecParameters({
        mimeType: "video/VP8",
        clockRate: 90000,
        rtcpFeedback: [useNACK(), useTWCC()],
      }),
    ],
  },
  headerExtensions: { video: [useSdesMid(), useTransportWideCC()] },
};

/** 送信側に届いた Receiver Report の報告ブロック */
const reportsOf = (rtcp: RtcpPacket[]) =>
  rtcp.flatMap((p) => (p instanceof RtcpRrPacket ? p.reports : []));
/** 送信側に届いた feedback のうち、`type` のもの */
const feedbackOf = <T>(rtcp: RtcpPacket[], type: new (...args: any[]) => T) =>
  rtcp.flatMap((p) =>
    p instanceof RtcpTransportLayerFeedback && p.feedback instanceof type
      ? [p.feedback as T]
      : [],
  );

describe("acceptance: the reports of an RTP receiver are right", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test(
    "#994: RTP timestamp が 2^32 で一周しても、Receiver Report が届き続け、jitter が正しい範囲に収まる",
    TIMEOUT,
    async () => {
      // Arrange: 一周する直前の timestamp から始める
      const peers = await connectedMediaAndDataPeers(config, "video");
      try {
        // Act: 一周と同時に、timestamp だけが 1 秒先へ進む (止まっていた映像がまとめて届く) 40 個を送る
        await peers.sendRtp(20, 0, { timestampOffset: -20 * 960 });
        await peers.sendRtp(20, 20, { timestampOffset: -20 * 960 + 90_000 });

        // Assert: 一周した後の最後の番号まで報告する Receiver Report が届く
        const last = () => reportsOf(peers.rtcp).at(-1);
        await waitUntil(() => last()?.highestSequence === 39, "no RR");
        expect(peers.received[19].header.timestamp).toBeGreaterThan(2 ** 31);
        expect(peers.received[20].header.timestamp).toBe(90_000);
        // Assert: 損失はなく、jitter は 1 秒の差の 1/16 と到着の揺らぎの分 (90 kHz で 100 ms 未満) に収まる
        expect(last()).toMatchObject({ packetsLost: 0, fractionLost: 0 });
        expect(last()!.jitter).toBeLessThan(9_000);
      } finally {
        await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
      }
    },
  );

  test(
    "#993・#997: TWCC feedback は 11 個ごとに届き、送信側が復元する到着時刻の誤差は 125 µs 以下",
    TIMEOUT,
    async () => {
      // Arrange: 受信側で、番号ごとの到着時刻を前後から挟んで記録する
      const arrivals = new Map<number, { from: bigint; to: bigint }>();
      const handleTWCC = ReceiverTWCC.prototype.handleTWCC;
      vi.spyOn(ReceiverTWCC.prototype, "handleTWCC").mockImplementation(
        function (this: ReceiverTWCC, tsn) {
          const from = microTime();
          handleTWCC.call(this, tsn);
          arrivals.set(tsn, { from, to: microTime() });
        },
      );
      const peers = await connectedMediaAndDataPeers(config, "video");
      try {
        // Act: 定期送信 (100 ms) を待たずに 11 個たまる速さで 110 個送る
        await peers.sendRtp(110, 0, { intervalMs: 1 });
        const results = () =>
          feedbackOf(peers.rtcp, TransportWideCC).flatMap(
            (f) => f.packetResults,
          );
        await waitUntil(() => results().length >= 110, "no TWCC feedback");

        // Assert: 1 回の feedback は 11 個以下で、全パケットを 1 回ずつ受信済みと報告する
        for (const f of feedbackOf(peers.rtcp, TransportWideCC)) {
          expect(f.packetStatusCount).toBeLessThanOrEqual(11);
        }
        expect(results().map((r) => r.sequenceNumber)).toEqual([
          ...arrivals.keys(),
        ]);
        expect(results().every((r) => r.received)).toBe(true);
        // Assert: 復元した時刻は、記録した到着時刻から 125 µs (tick の半分) 以内
        const cycleUs = 2 ** 24 * 64_000;
        const errors = results().map((r) => {
          const { from, to } = arrivals.get(r.sequenceNumber)!;
          const us = r.receivedAtMs * 1_000;
          const early = Number(from % BigInt(cycleUs)) - us;
          const late = us - Number(to % BigInt(cycleUs));
          return Math.max(early, late);
        });
        // 復元した ms の浮動小数点の誤差だけ余裕を持たせる
        expect(Math.max(...errors)).toBeLessThanOrEqual(125.01);
      } finally {
        await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
      }
    },
  );

  test(
    "#992・#995: 受信パケットは送ったとおりに届き、認証済みのヘッダーを解析し直さない",
    TIMEOUT,
    async () => {
      // Arrange: 復号後の再解析を数える
      const peers = await connectedMediaAndDataPeers(config, "video");
      const parsedAgain = vi.spyOn(RtpPacket, "deSerialize");
      try {
        // Act: 20 個送る
        await peers.sendRtp(20, 100);
        await waitUntil(() => peers.received.length >= 20, "no RTP");

        // Assert: 番号、timestamp、payload が送ったものと同じ
        expect(
          peers.received.map(({ header, payload }) => [
            header.sequenceNumber,
            header.timestamp,
            ...payload,
          ]),
        ).toEqual(
          Array.from({ length: 20 }, (_, i) => [
            100 + i,
            (100 + i) * 960,
            100 + i,
          ]),
        );
        // Assert: ヘッダーの解析は SRTP の認証時の 1 回だけ
        expect(parsedAgain).not.toHaveBeenCalled();
      } finally {
        await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
      }
    },
  );

  test.each([
    { from: 5_000, direction: "後ろ", highest: 0x10000 + 5_020 },
    { from: 25_000, direction: "先", highest: 25_020 },
  ])(
    "追加要件: 相手が DTLS を張り直して別の番号 $from ($direction) から再開しても、跳びは損失にならず、本当の欠落だけを NACK と Receiver Report で伝える",
    TIMEOUT,
    async ({ from, highest }) => {
      // Arrange: 20000〜20019 を受信し、損失 0 の報告が届いている
      const peers = await connectedMediaAndDataPeers(config, "video");
      try {
        const last = () => reportsOf(peers.rtcp).at(-1);
        await peers.sendRtp(20, 20_000);
        await waitUntil(() => last()?.highestSequence === 20_019, "no RR");
        const receiver = peers.pc2.dtlsTransports[0];
        const { srtp } = receiver;

        // Act: DTLS を張り直し、別の番号から再開して 11 個目だけを欠落させる
        await restartDtlsClient(peers.client);
        await waitUntil(() => receiver.srtp !== srtp, "pc2 did not re-key");
        await peers.sendRtp(10, from);
        await peers.sendRtp(10, from + 11);

        // Assert: 最大番号は後退せず、後ろの番号は次の周として届く
        await waitUntil(
          () => last()?.highestSequence === highest,
          "no RR after the restart",
        );
        // Assert: 損失は本当に欠落した 1 個だけで、NACK もその番号だけを求める
        expect(last()).toMatchObject({ packetsLost: 1 });
        const nacks = feedbackOf(peers.rtcp, GenericNack);
        expect(new Set(nacks.flatMap((n) => n.lost))).toEqual(
          new Set([from + 10]),
        );
        // Assert: 再開後の 20 個もアプリに届いている
        expect(peers.received).toHaveLength(40);
      } finally {
        await Promise.allSettled([peers.pc1.close(), peers.pc2.close()]);
      }
    },
  );
});
