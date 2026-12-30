import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  RTCRtpSender,
  RTP_EXTENSION_URI,
  RtpPacket,
} from "../../../src";
import {
  MAX_RETRANSMISSION_HISTORY_PACKETS,
  RetransmissionHistory,
  type RetransmissionHistoryOptions,
  resolveRetransmissionHistoryOptions,
} from "../../../src/media/sender/retransmissionHistory";
import {
  attachPacedFifoEstimator,
  buildSenderReportAt,
  createReceiverReport,
  createRtpPacket,
  lsrOf,
  mockMonotonicClock,
} from "../../fixture";
import {
  decodeRetransmission,
  historyPacket,
  nack,
  renegotiationCases,
} from "../../media/retransmissionHistoryTestUtils";
import {
  connectedDtlsTransport,
  flushMicrotasks,
  prepareConnectedSender,
} from "../../media/twccTestUtils";
import {
  randomHistoryScript,
  randomRawOptions,
  randomSenderScript,
  randomSnapshotRestoreScript,
  randomSustainedTraffic,
} from "./generator";

/**
 * NACK retransmission history property test (`retransmissionHistory.ts` and
 * its use by `RTCRtpSender`), for any input a seed draws (`generator.ts`):
 * - options: any raw value resolves to the documented bounds, and every bound
 *   is finite once `durationMs` is set.
 * - model: the history equals a send-order FIFO reference model (contents,
 *   packets, bytes with RED, every counter) under gaps, duplicates, wrap,
 *   clear, and retransmissions written late, out of order or cancelled.
 * - sustained: N viewers of 1080p60-like (and higher) traffic never exceed
 *   the bounds and keep exactly the newest packets the bounds allow.
 * - sender: a connected sender answers NACK exactly for the media sent since
 *   the last source switch / detach / format change within the bounds, and
 *   every retransmission decodes, with the codecs negotiated now, to the
 *   codec, seq and payload it was sent with (RTX or not, RED, renegotiation,
 *   padding, repeated NACKs, minRetransmitIntervalMs / Rtt).
 *
 * CI runs `WERIFT_RETRANSMISSION_HISTORY_SEEDS` (default 12) seeds per
 * property from `WERIFT_RETRANSMISSION_HISTORY_SEED` (default 1);
 * `WERIFT_RETRANSMISSION_HISTORY_STEPS` (default 300) operations per model
 * seed (a fifth of them per sender seed). A failing title prints the replay
 * environment. Deterministic (mocked clock), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_RETRANSMISSION_HISTORY",
  { seeds: 12, steps: 300 },
);

const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const sameCodec = (a: RTCRtpCodecParameters, b: RTCRtpCodecParameters) =>
  a.payloadType === b.payloadType &&
  a.mimeType.toLowerCase() === b.mimeType.toLowerCase() &&
  a.clockRate === b.clockRate &&
  (a.parameters ?? "") === (b.parameters ?? "");

/** 仕様どおりの再送間隔 (undefined: 抑制しない)。RTT 未計測なら固定間隔だけ。 */
const intervalOf = (
  bounds: ReturnType<typeof resolveRetransmissionHistoryOptions>,
  rttMs: number | undefined,
) => {
  const fixed = bounds.minRetransmitIntervalMs;
  const factor = bounds.minRetransmitIntervalRtt;
  if (fixed === 0 && factor === 0) return undefined;
  return rttMs === undefined ? fixed : Math.max(fixed, factor * rttMs);
};

describe("retransmission history property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "options: どの値も既定・丸め・上限で解釈され、時間指定時は全上限が有限",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let i = 0; i < steps; i++) {
        // Arrange: 省略・不正値・小数・巨大値を含む生の設定
        const raw = randomRawOptions(rng);

        // Act
        const resolved = resolveRetransmissionHistoryOptions(
          raw as RetransmissionHistoryOptions,
        );

        // Assert: 正の有限値だけを使い、それ以外は既定 (時間指定時は 4096 / 8 MiB) に戻る
        const timed = positive(raw.durationMs);
        expect(resolved).toEqual({
          durationMs: timed ? raw.durationMs : Infinity,
          maxPackets: positive(raw.maxPackets)
            ? Math.min(
                Math.max(1, Math.floor(raw.maxPackets)),
                MAX_RETRANSMISSION_HISTORY_PACKETS,
              )
            : timed
              ? 4096
              : 128,
          maxBytes: positive(raw.maxBytes)
            ? raw.maxBytes
            : timed
              ? 8 * 1024 * 1024
              : Infinity,
          minRetransmitIntervalMs: positive(raw.minRetransmitIntervalMs)
            ? raw.minRetransmitIntervalMs
            : 0,
          minRetransmitIntervalRtt: positive(raw.minRetransmitIntervalRtt)
            ? raw.minRetransmitIntervalRtt
            : 0,
        });
        // Assert: パケット数は 1..32768 の整数 (seq 空間の半分) で、時間を指定すれば byte も有限
        expect(Number.isInteger(resolved.maxPackets)).toBe(true);
        expect(resolved.maxPackets).toBeGreaterThanOrEqual(1);
        expect(resolved.maxPackets).toBeLessThanOrEqual(0x8000);
        if (timed) expect(Number.isFinite(resolved.maxBytes)).toBe(true);
      }
    },
  );

  const modelCoverage = {
    hits: 0,
    misses: 0,
    suppressed: 0,
    suppressedByRtt: 0,
    suppressedPendingWithoutRtt: 0,
    evictedByAge: 0,
    evictedByCount: 0,
    evictedByBytes: 0,
    wrapped: 0,
    gapped: 0,
    replaced: 0,
    red: 0,
    lateWrite: 0,
    cancelled: 0,
    suppressedInQueue: 0,
    staleSettle: 0,
    staleCancel: 0,
    cleared: 0,
  };

  test.each(cases)(
    title(
      "model: 送信順 FIFO の参照モデルと中身・数・byte・統計が一致し、上限を超えない",
    ),
    ({ seed }) => {
      // Arrange: ランダムな上限と、送信・NACK・書き込み/取消・clear・時間経過の列
      const {
        options,
        startSeq,
        steps: script,
      } = randomHistoryScript(seededRandom(seed), steps);
      const bounds = resolveRetransmissionHistoryOptions(options);
      const history = new RetransmissionHistory(options);
      // 送信キューの有無 (推定器の入れ替えで変わる)。台本の乱数列は変えない
      const queueRng = seededRandom(seed + 1_000_003);
      let waitsInQueue = queueRng.chance(0.5);
      type ModelEntry = {
        seq: number;
        packet: RtpPacket;
        size: number;
        sentAt: number;
        lastWritten: number;
        pending: boolean;
      };
      let model: ModelEntry[] = [];
      const stats = {
        hits: 0,
        misses: 0,
        suppressed: 0,
        evictedByAge: 0,
        evictedByCount: 0,
        evictedByBytes: 0,
      };
      const bytesOf = () => model.reduce((t, e) => t + e.size, 0);
      // 参照モデルの破棄: 最古から、件数 → byte → 時間の順に理由を数える
      const evictModel = (now: number) => {
        while (model.length > 0) {
          if (model.length > bounds.maxPackets) stats.evictedByCount++;
          else if (bytesOf() > bounds.maxBytes) stats.evictedByBytes++;
          else if (now - model[0].sentAt > bounds.durationMs)
            stats.evictedByAge++;
          else return;
          model.shift();
        }
      };
      const current = (packet: RtpPacket) =>
        model.find((e) => e.packet === packet);
      let now = 0;
      let rttMs: number | undefined;
      let nextSeq = startSeq;
      const sentSeqs: number[] = [];
      let lastNackIndex: number | undefined;
      // 取り出して、まだ書き込みも取消もしていない再送
      const attempts: RtpPacket[] = [];

      /** Act: `seq` を送る (RED なら主 payload 付き) / Assert: RTX で送る中身。 */
      const put = (seq: number, bytes: number, redPrimaryBytes?: number) => {
        if (sentSeqs.length > 0 && seq < sentSeqs.at(-1)!)
          modelCoverage.wrapped++;
        sentSeqs.push(seq);
        const packet = historyPacket(seq, bytes);
        const primary =
          redPrimaryBytes === undefined
            ? undefined
            : new RtpPacket(packet.header, Buffer.alloc(redPrimaryBytes));
        if (primary) modelCoverage.red++;
        history.put(packet, now, primary);
        model = model.filter((e) => e.seq !== seq);
        model.push({
          seq,
          packet,
          size: bytes + (redPrimaryBytes ?? 0),
          sentAt: now,
          lastWritten: -Infinity,
          pending: false,
        });
        evictModel(now);
        // Assert: 保持中なら、RTX で送る中身は RED 化前の主 payload (RED でなければ packet 自身)
        if (current(packet)) {
          expect(history.rtxSourceOf(packet)).toBe(primary ?? packet);
        }
      };
      /** Act: sentSeqs[index] (負なら未送信の seq) を NACK する / Assert: 参照モデルどおりに返す。 */
      const nackAt = (index: number) => {
        const seq = index >= 0 ? sentSeqs[index] : (startSeq - 1) & 0xffff;
        if (queueRng.chance(0.1)) waitsInQueue = !waitsInQueue;
        const inQueue = waitsInQueue;
        const got = history.getForRetransmission(seq, now, rttMs, inQueue);
        evictModel(now);
        const entry = index >= 0 ? model.find((e) => e.seq === seq) : undefined;
        const interval = intervalOf(bounds, rttMs);
        // Assert: 参照モデルが保持し、抑制対象でない seq だけを、最後に送った中身で返す
        if (!entry) {
          stats.misses++;
          expect(got).toBeUndefined();
        } else if (
          (entry.pending && (inQueue || interval !== undefined)) ||
          (interval !== undefined && now - entry.lastWritten < interval)
        ) {
          if (
            !entry.pending &&
            now - entry.lastWritten >= bounds.minRetransmitIntervalMs
          )
            modelCoverage.suppressedByRtt++;
          if (entry.pending && interval === 0)
            modelCoverage.suppressedPendingWithoutRtt++;
          if (interval === undefined) modelCoverage.suppressedInQueue++;
          stats.suppressed++;
          expect(got).toBeUndefined();
        } else {
          stats.hits++;
          if (inQueue || interval !== undefined) entry.pending = true;
          expect(got).toBe(entry.packet);
          attempts.push(got!);
        }
      };
      /** Act: 試行 `packet` を書き込む / 取り消す。 */
      const settle = (packet: RtpPacket, written: boolean, late: boolean) => {
        const entry = current(packet);
        if (!entry) modelCoverage.staleSettle++;
        if (written) {
          history.retransmissionWritten(packet, now);
          if (entry) {
            if (late) modelCoverage.lateWrite++;
            entry.lastWritten = now;
            entry.pending = false;
          }
          return;
        }
        history.cancelRetransmission(packet);
        modelCoverage.cancelled++;
        // 置き換えられた古い試行の取り消しは、新しいエントリの保留を解かない
        const replacedBy = model.find(
          (e) => e.seq === packet.header.sequenceNumber,
        );
        if (!entry && replacedBy?.pending) modelCoverage.staleCancel++;
        // 取り消しは保留だけを解き、書き込み済みの時刻は戻さない
        if (entry) entry.pending = false;
      };

      for (const step of script) {
        now += step.advanceMs;
        if (step.type === "put") {
          // Act: 次の seq (飛び番号・直前と同じ seq を含む) を送る
          const duplicate = step.duplicate && sentSeqs.length > 0;
          if (duplicate) modelCoverage.replaced++;
          else {
            nextSeq += step.gap;
            if (step.gap > 0) modelCoverage.gapped++;
          }
          put(
            duplicate ? sentSeqs.at(-1)! : nextSeq++ & 0xffff,
            step.bytes,
            step.redPrimaryBytes,
          );
        } else if (step.type === "nack") {
          // Act: back 個前に送った seq (repeat なら直前の NACK と同じ seq) を NACK する
          const index =
            step.repeat && lastNackIndex !== undefined
              ? lastNackIndex
              : sentSeqs.length - 1 - step.back;
          lastNackIndex = index;
          nackAt(index);
        } else if (step.type === "settle") {
          if (attempts.length === 0) continue;
          // Act: 保留中の試行のどれか (古い順とは限らない) を書き込む、または取り消す
          const [packet] = attempts.splice(step.pick % attempts.length, 1);
          settle(packet, step.written, step.advanceMs > 0);
        } else if (step.type === "race") {
          if (attempts.length === 0) continue;
          // Act: 再送待ちの seq を新しい中身で送り直し、再 NACK してから古い試行が失敗する
          const [old] = attempts.splice(attempts.length - 1, 1);
          modelCoverage.replaced++;
          put(old.header.sequenceNumber, step.bytes);
          nackAt(sentSeqs.length - 1);
          settle(old, false, false);
        } else if (step.type === "rtt") {
          // Act: RTT の計測値が変わる (未計測に戻る場合を含む)
          rttMs = step.rttMs;
        } else {
          // Act: ソース切替などで全部捨てる (統計は残る)
          history.clear();
          if (model.length > 0) modelCoverage.cleared++;
          model = [];
        }

        // Assert: どの時点でも上限内で、中身・数・byte・統計が参照モデルと一致する
        expect(history.size).toBeLessThanOrEqual(bounds.maxPackets);
        expect(history.bytes).toBeLessThanOrEqual(bounds.maxBytes);
        expect(history.getStats()).toEqual({
          ...stats,
          packets: model.length,
          bytes: bytesOf(),
        });
        for (const e of model) expect(history.peek(e.seq)).toBe(e.packet);
      }
      for (const key of Object.keys(stats) as (keyof typeof stats)[]) {
        modelCoverage[key] += stats[key];
      }
    },
  );

  test.skipIf(seedSelected)(
    "model coverage: ヒット・ミス・抑制 (RTT 連動・RTT 未計測の保留中を含む)・3 種の破棄・折り返し・飛び番号・置換・RED・遅い書き込み・取消・古い試行の取消・clear を踏む",
    () => {
      // Assert: 各 oracle の分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(modelCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );

  test.each(cases)(
    title(
      "sustained: N 視聴者の高ビットレート送信でも上限を超えず、上限が許す最新のパケットだけを残す",
    ),
    ({ seed }) => {
      // Arrange: 2〜20 Mbps・500〜1300 B を 3〜8 秒、1〜4 視聴者の履歴へ同じパケットで入れる
      const { bitrateBps, packetBytes, seconds, viewers, options } =
        randomSustainedTraffic(seededRandom(seed));
      const bounds = resolveRetransmissionHistoryOptions(options);
      const histories = Array.from(
        { length: viewers },
        () => new RetransmissionHistory(options),
      );
      const packetsPerSecond = bitrateBps / 8 / packetBytes;
      const total = Math.floor(packetsPerSecond * seconds);
      const sentAt = (i: number) => (i * 1000) / packetsPerSecond;

      // Act
      for (let i = 0; i < total; i++) {
        const packet = historyPacket(i & 0xffff, packetBytes);
        for (const history of histories) {
          history.put(packet, sentAt(i));
          // Assert: どの時点でも各視聴者の履歴はパケット数・byte の上限内
          expect(history.size).toBeLessThanOrEqual(bounds.maxPackets);
          expect(history.bytes).toBeLessThanOrEqual(bounds.maxBytes);
        }
      }

      // Assert: 残るのは、件数・byte・時間のどの上限にもかからない最新のパケット
      const last = total - 1;
      let inWindow = 0;
      while (
        inWindow < total &&
        sentAt(last) - sentAt(last - inWindow) <= bounds.durationMs
      ) {
        inWindow++;
      }
      const kept = Math.min(
        bounds.maxPackets,
        Math.floor(bounds.maxBytes / packetBytes),
        inWindow,
      );
      for (const history of histories) {
        expect(history.size).toBe(kept);
        expect(history.bytes).toBe(kept * packetBytes);
        expect(history.peek(last & 0xffff)).toBeDefined();
        expect(history.peek((last - kept) & 0xffff)).toBeUndefined();
      }
    },
  );

  const senderCoverage = {
    rtxResent: 0,
    sameSsrcResent: 0,
    redResentRtx: 0,
    redResentSameSsrc: 0,
    keptAcrossRenegotiation: 0,
    droppedByRenegotiation: 0,
    redPrimaryChanged: 0,
    droppedBySwitch: 0,
    droppedByDetach: 0,
    misses: 0,
    suppressed: 0,
    suppressedByRtt: 0,
    repeatedInOneNack: 0,
    expired: 0,
    evictedByCount: 0,
    paddingNacked: 0,
    wrapped: 0,
  };
  const started: { sender: RTCRtpSender; restore: () => void }[] = [];
  afterEach(() => {
    for (const { sender, restore } of started.splice(0)) {
      sender.stop();
      restore();
    }
  });

  test.each(cases)(
    title(
      "sender: NACK には境界 (切替・切り離し・形式変更) 以降の上限内の media だけが、今の交渉で元の codec・seq・payload に戻る形で再送される",
    ),
    async ({ seed }) => {
      // Arrange: ランダムな上限・RTX・TWCC ID の sender と、送信・NACK・再交渉・切替・切り離し・padding・時間経過の列
      const rng = seededRandom(seed);
      const caseCount = renegotiationCases(true).cases.length;
      const {
        options,
        rtx,
        twccId,
        startSeq,
        steps: script,
      } = randomSenderScript(rng, Math.ceil(steps / 5), caseCount);
      const bounds = resolveRetransmissionHistoryOptions(options);
      const clock = mockMonotonicClock(1000);
      let codecs = renegotiationCases(rtx).base;
      const { sender, sentPackets } = await prepareConnectedSender(undefined, {
        codecs,
        twcc: false,
        retransmissionHistory: options,
      });
      started.push({ sender, restore: clock.restore });
      const negotiate = (next: RTCRtpCodecParameters[], id: number) =>
        sender.prepareSend({
          codecs: next,
          headerExtensions: id
            ? [
                new RTCRtpHeaderExtensionParameters({
                  id,
                  uri: RTP_EXTENSION_URI.transportWideCC,
                }),
              ]
            : [],
          muxId: "0",
          rtcp: { cname: "test", mux: true },
        });
      negotiate(codecs, twccId);
      // 送った packet の意味を決める形式: 送信 codec・主 codec (RED)・拡張 ID の対応
      const primaryOf = (list: RTCRtpCodecParameters[]) => {
        const red = /^(\d+)\//.exec(
          list[0].mimeType.toLowerCase() === "video/red"
            ? (list[0].parameters ?? "")
            : "",
        );
        return red
          ? list.find((c) => c.payloadType === Number(red[1]))!
          : list[0];
      };
      const formatKey = (list: RTCRtpCodecParameters[], id: number) =>
        JSON.stringify([list[0], primaryOf(list), id]);
      let key = formatKey(codecs, twccId);
      type Sent = {
        seq: number;
        sentAt: number;
        lastWritten: number;
        size: number;
        sendCodec: RTCRtpCodecParameters;
        primaryCodec: RTCRtpCodecParameters;
        wirePayload: Buffer;
        inputPayload: Buffer;
        format: string;
      };
      let model: Sent[] = [];
      const counters = { hits: 0, misses: 0, suppressed: 0 };
      const sentWire: { seq: number; padding: boolean }[] = [];
      // 送信側の平滑 RTT (重み 0.85 の EWMA)
      let rttMs: number | undefined;
      let inputSeq = startSeq;
      let tag = 0;
      let lastRtxSeq: number | undefined;
      const evictModel = (now: number) => {
        while (model.length > 0) {
          if (model.length > bounds.maxPackets) senderCoverage.evictedByCount++;
          else if (model.reduce((t, e) => t + e.size, 0) > bounds.maxBytes) {
            // byte 上限 (時間指定時の既定 8 MiB) はこの規模では届かない
          } else if (now - model[0].sentAt > bounds.durationMs)
            senderCoverage.expired++;
          else return;
          model.shift();
        }
      };
      const drop = (reason: keyof typeof senderCoverage) => {
        if (model.length > 0) senderCoverage[reason]++;
        model = [];
      };

      for (const step of script) {
        const before = sentPackets.length;
        if (step.type === "send" || step.type === "padding") {
          // Act: media (各 payload の先頭 2 byte は通し番号) または padding-only を送る
          const inputs: Buffer[] = [];
          const count = step.type === "send" ? step.count : 1;
          for (let i = 0; i < count; i++) {
            const rtp = createRtpPacket(
              inputSeq & 0xffff,
              inputSeq * 3000,
              step.type === "send"
                ? Buffer.alloc(step.payloadBytes)
                : Buffer.alloc(0),
            );
            inputSeq++;
            if (step.type === "send") {
              rtp.payload.writeUInt16BE(tag++ & 0xffff, 0);
            } else {
              rtp.header.padding = true;
              rtp.header.paddingSize = 4;
            }
            inputs.push(Buffer.from(rtp.payload));
            await sender.sendRtp(rtp);
          }
          const wire = sentPackets.slice(before);
          // Assert: 送った数だけ media SSRC に出る
          expect(wire.map((p) => p.header.ssrc)).toEqual(
            inputs.map(() => sender.ssrc),
          );
          const isRed = primaryOf(codecs) !== codecs[0];
          wire.forEach((p, i) => {
            const seq = p.header.sequenceNumber;
            if (sentWire.length > 0 && seq < sentWire.at(-1)!.seq)
              senderCoverage.wrapped++;
            sentWire.push({ seq, padding: step.type === "padding" });
            if (step.type === "padding") return;
            model = model.filter((e) => e.seq !== seq);
            model.push({
              seq,
              sentAt: clock.nowMs,
              lastWritten: -Infinity,
              size: p.size + (isRed ? inputs[i].length : 0),
              sendCodec: codecs[0],
              primaryCodec: primaryOf(codecs),
              wirePayload: p.payload,
              inputPayload: inputs[i],
              format: key,
            });
            evictModel(clock.nowMs);
          });
        } else if (step.type === "nack") {
          // Act: 送った media (過去のソース・形式を含む)、padding、未送信の seq を NACK する
          const unsent = ((sentWire.at(-1)?.seq ?? startSeq) + 30_000) & 0xffff;
          const lost = step.picks.map(({ back, unsent: never }) => {
            const index = sentWire.length - 1 - back;
            if (never || index < 0) return unsent;
            if (sentWire[index].padding) senderCoverage.paddingNacked++;
            return sentWire[index].seq;
          });
          const now = clock.nowMs;
          evictModel(now);
          const expected: Sent[] = [];
          const pending = new Set<number>();
          for (const seq of lost) {
            const entry = model.find((e) => e.seq === seq);
            if (!entry) {
              counters.misses++;
              continue;
            }
            const interval = intervalOf(bounds, rttMs);
            if (
              interval !== undefined &&
              (pending.has(seq) || now - entry.lastWritten < interval)
            ) {
              if (
                !pending.has(seq) &&
                now - entry.lastWritten >= bounds.minRetransmitIntervalMs
              )
                senderCoverage.suppressedByRtt++;
              counters.suppressed++;
              continue;
            }
            if (expected.includes(entry)) senderCoverage.repeatedInOneNack++;
            counters.hits++;
            if (interval !== undefined) pending.add(seq);
            entry.lastWritten = now;
            expected.push(entry);
          }
          nack(sender, lost);
          await vi.waitFor(() =>
            expect(sentPackets.length - before).toBe(expected.length),
          );
          await setTimeout(5);
          const resent = sentPackets.slice(before);
          // Assert: 再送は参照モデルの seq だけで、それ以上は送らない
          expect(resent).toHaveLength(expected.length);
          const rtxNow = codecs.some(
            (c) =>
              c.mimeType.toLowerCase() === "video/rtx" &&
              c.parameters === `apt=${primaryOf(codecs).payloadType}`,
          );
          resent.forEach((packet, i) => {
            const e = expected[i];
            // Assert: 今の交渉で復号すると、元の codec・seq・payload に戻る
            //         (RTX は主 codec と RED 化前の payload、同じ SSRC は送った codec と wire payload)
            const decoded = decodeRetransmission(sender, codecs, packet);
            expect(decoded).toBeDefined();
            expect(decoded!.seq).toBe(e.seq);
            const viaRtx = packet.header.ssrc === sender.rtxSsrc;
            expect(viaRtx).toBe(rtxNow);
            expect(
              sameCodec(decoded!.codec, viaRtx ? e.primaryCodec : e.sendCodec),
            ).toBe(true);
            expect(
              decoded!.payload.equals(viaRtx ? e.inputPayload : e.wirePayload),
            ).toBe(true);
            // Assert: RTX の seq は再送ごとに連番
            if (viaRtx) {
              if (lastRtxSeq !== undefined)
                expect(packet.header.sequenceNumber).toBe(
                  (lastRtxSeq + 1) & 0xffff,
                );
              lastRtxSeq = packet.header.sequenceNumber;
              senderCoverage.rtxResent++;
            } else {
              senderCoverage.sameSsrcResent++;
            }
            if (e.sendCodec !== e.primaryCodec) {
              senderCoverage[viaRtx ? "redResentRtx" : "redResentSameSsrc"]++;
            }
            if (e.format === key && e.sendCodec !== codecs[0])
              senderCoverage.keptAcrossRenegotiation++;
          });
        } else if (step.type === "renegotiate") {
          // Act: 再交渉する。PT・拡張 ID の意味が変わるときだけ履歴を捨てる
          const list =
            step.caseIndex < 0
              ? renegotiationCases(step.rtx).base
              : renegotiationCases(step.rtx).cases[step.caseIndex].codecs;
          negotiate(list, step.twccId);
          const next = formatKey(list, step.twccId);
          if (
            next !== key &&
            model.length > 0 &&
            sameCodec(list[0], codecs[0]) &&
            !sameCodec(primaryOf(list), primaryOf(codecs))
          )
            senderCoverage.redPrimaryChanged++;
          if (next !== key) drop("droppedByRenegotiation");
          // 意味が同じなら、残した履歴のエントリは新しい codec オブジェクトの下でも同じ形式
          else model.forEach((e) => (e.format = next));
          key = next;
          codecs = list;
        } else if (step.type === "switch") {
          // Act: 新しいソースへ切り替える
          sender.replaceRTP({ sequenceNumber: step.seq, timestamp: 0 });
          inputSeq = step.seq;
          drop("droppedBySwitch");
        } else if (step.type === "detach") {
          // Act: トラックを切り離す
          await sender.replaceTrack(null);
          drop("droppedByDetach");
        } else if (step.type === "report") {
          // Act: rttMs 前に送った SR への Receiver Report が届く
          const sr = buildSenderReportAt(sender, clock.nowMs - step.rttMs);
          sender.handleRtcpPacket(
            createReceiverReport({
              ssrc: sender.ssrc,
              lsr: lsrOf(sr),
              dlsr: 0,
            }),
          );
          rttMs =
            rttMs === undefined ? step.rttMs : 0.85 * rttMs + 0.15 * step.rttMs;
        } else {
          clock.advance(step.ms);
        }

        // Assert: どの時点でも履歴は参照モデルと同じ数・byte で、ヒット・ミス・抑制も一致する
        expect(sender.getRetransmissionHistoryStats()).toMatchObject({
          ...counters,
          packets: model.length,
          bytes: model.reduce((t, e) => t + e.size, 0),
        });
      }
      senderCoverage.misses += counters.misses;
      senderCoverage.suppressed += counters.suppressed;

      // Act / Assert: stop で履歴は空になる
      sender.stop();
      expect(sender.getRetransmissionHistoryStats()).toMatchObject({
        packets: 0,
        bytes: 0,
      });
    },
  );

  test.skipIf(seedSelected)(
    "sender coverage: RTX・同じ SSRC の再送、RTX あり・なしの RED 再送、再交渉で保持/破棄 (RED の主 codec だけの変更を含む)、切替・切り離し、ミス・抑制 (RTT 連動を含む)・重複・期限切れ・件数超過・padding・折り返しを踏む",
    () => {
      // Assert: 各 oracle の分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(senderCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );

  const snapshotCoverage = {
    provisional: 0,
    pranswer: 0,
    committed: 0,
    uncommitted: 0,
    rtx: 0,
    red: 0,
    differentTwccId: 0,
    historyClearedByFormat: 0,
    pendingRetransmissionDropped: 0,
    restoredSend: 0,
    restoredRetransmission: 0,
    laterEpochFresh: 0,
  };

  const codecKey = (codec: RTCRtpCodecParameters) =>
    [
      codec.payloadType,
      codec.mimeType.toLowerCase(),
      codec.clockRate,
      codec.channels ?? "",
      codec.parameters ?? "",
    ].join(":");
  const primaryOf = (list: RTCRtpCodecParameters[]) => {
    const red = /^(\d+)\//.exec(
      list[0].mimeType.toLowerCase() === "video/red"
        ? (list[0].parameters ?? "")
        : "",
    );
    return red ? list.find((c) => c.payloadType === Number(red[1]))! : list[0];
  };
  const meaningfulKey = (codecs: RTCRtpCodecParameters[], twccId: number) =>
    JSON.stringify([codecKey(codecs[0]), codecKey(primaryOf(codecs)), twccId]);
  const paramsFor = (
    codecs: RTCRtpCodecParameters[],
    twccId: number,
  ): {
    codecs: RTCRtpCodecParameters[];
    headerExtensions: RTCRtpHeaderExtensionParameters[];
    muxId: string;
    rtcp: { cname: string; mux: boolean };
  } => ({
    codecs,
    headerExtensions: [
      new RTCRtpHeaderExtensionParameters({
        id: twccId,
        uri: RTP_EXTENSION_URI.transportWideCC,
      }),
    ],
    muxId: "0",
    rtcp: { cname: "test", mux: true },
  });
  const checkWireFormat = (
    packets: {
      header: { payloadType: number; extensions: { id: number }[] };
    }[],
    codecs: RTCRtpCodecParameters[],
    twccId: number,
    label: string,
    payloadTypes: readonly number[] = [codecs[0].payloadType],
  ) => {
    for (const packet of packets) {
      expect(
        payloadTypes,
        `${label}: payload type ${packet.header.payloadType}`,
      ).toContain(packet.header.payloadType);
      expect(
        packet.header.extensions.some((extension) => extension.id === twccId),
        `${label}: extension id ${twccId} is missing`,
      ).toBe(true);
      expect(
        packet.header.extensions.every((extension) => extension.id === twccId),
        `${label}: another header extension id is present`,
      ).toBe(true);
    }
  };
  const waitSent = async (
    sentPackets: unknown[],
    count: number,
    label: string,
  ) => {
    const deadline = Date.now() + 500;
    while (sentPackets.length < count && Date.now() < deadline) {
      await setTimeout(1);
    }
    expect(sentPackets.length, label).toBe(count);
  };

  test.each(cases)(
    title(
      "snapshot/restore: provisional 形式で送ったパケットと pacing 待ちの再送は restore 後の形式の意味に合わず残らず、format epoch は別の形式に再利用されない",
    ),
    async ({ seed }) => {
      const rng = seededRandom(seed);
      for (let iteration = 0; iteration < Math.ceil(steps / 20); iteration++) {
        // Arrange: 形式の違う 3 つの構成 (送信 codec / 主 codec / RED / TWCC 拡張 ID) を選ぶ
        const script = randomSnapshotRestoreScript(rng);
        const negotiation = renegotiationCases(script.rtx);
        const configurations = new Map<
          string,
          { codecs: RTCRtpCodecParameters[]; twccId: number; key: string }
        >();
        for (const caseIndex of [-1, ...negotiation.cases.map((_, i) => i)]) {
          const codecs =
            caseIndex < 0
              ? negotiation.base
              : negotiation.cases[caseIndex].codecs;
          for (const twccId of [3, 5]) {
            const key = meaningfulKey(codecs, twccId);
            if (!configurations.has(key)) {
              configurations.set(key, { codecs, twccId, key });
            }
          }
        }
        const pool = [...configurations.values()];
        const used = new Set<number>();
        const pick = (choice: number) => {
          const available = pool
            .map((config, index) => ({ config, index }))
            .filter(({ index }) => !used.has(index));
          const { config, index } = available[choice % available.length];
          used.add(index);
          return config;
        };
        const initial = pick(script.choices[0]);
        const provisional = pick(script.choices[1]);
        const later = pick(script.choices[2]);

        const { dtls, sentPackets } = connectedDtlsTransport();
        const sender = new RTCRtpSender("video", {
          retransmissionHistory: script.options,
        });
        sender.setDtlsTransport(dtls);
        const gcc = attachPacedFifoEstimator(sender);
        gcc.getPacingBitrateBps = () => 300_000;
        const pacer = (
          sender as unknown as {
            pacer: { acquire: (...args: unknown[]) => Promise<boolean> };
          }
        ).pacer;
        type PacingGate = {
          entered: Promise<void>;
          markEntered: () => void;
          release: (ok: boolean) => void;
          result: Promise<boolean>;
        };
        let armedGate: PacingGate | undefined;
        const acquireSpy = vi.spyOn(pacer, "acquire").mockImplementation(() => {
          const gate = armedGate;
          if (!gate) return Promise.resolve(true);
          armedGate = undefined;
          gate.markEntered();
          return gate.result;
        });
        const armPacingWait = (): PacingGate => {
          let markEntered!: () => void;
          const entered = new Promise<void>((resolve) => {
            markEntered = resolve;
          });
          let release!: (ok: boolean) => void;
          const result = new Promise<boolean>((resolve) => {
            release = resolve;
          });
          const gate = { entered, markEntered, release, result };
          armedGate = gate;
          return gate;
        };
        const epochFormats = new Map<number, string>();
        const recordEpoch = (
          state: ReturnType<RTCRtpSender["snapshotSendParams"]>,
          key: string,
        ) => {
          const seen = epochFormats.get(state.sendFormatEpoch);
          if (seen != undefined) {
            expect(
              seen,
              `send format epoch ${state.sendFormatEpoch} reused for another format`,
            ).toBe(key);
          } else {
            epochFormats.set(state.sendFormatEpoch, key);
          }
        };

        try {
          // Arrange: 初期形式を適用し、snapshot を取る
          if (script.baselineCommitted) {
            sender.prepareSend(paramsFor(initial.codecs, initial.twccId));
            snapshotCoverage.committed++;
          } else {
            sender.prepareProvisionalSend(
              paramsFor(initial.codecs, initial.twccId),
            );
            snapshotCoverage.uncommitted++;
          }
          recordEpoch(sender.snapshotSendParams(), initial.key);
          let inputSeq = script.startSeq;
          let timestamp = inputSeq * 3000;
          const send = async (count: number) => {
            const before = sentPackets.length;
            for (let i = 0; i < count; i++) {
              const rtp = createRtpPacket(
                inputSeq & 0xffff,
                timestamp,
                Buffer.alloc(script.payloadBytes),
              );
              inputSeq++;
              timestamp += 3000;
              await sender.sendRtp(rtp);
            }
            return sentPackets.slice(before);
          };
          const baselineSent = await send(script.baselineCount);
          checkWireFormat(
            baselineSent,
            initial.codecs,
            initial.twccId,
            "baseline",
          );
          const baselineSnapshot = sender.snapshotSendParams();

          // Act: provisional 形式へ切り替え、その形式で送信して 1 件を NACK し、
          // pacing 待ちの再送を止めたまま rollback 相当の restore をする
          if (script.provisionalKind === "pranswer") {
            sender.preparePranswerSend(
              paramsFor(provisional.codecs, provisional.twccId),
            );
            snapshotCoverage.pranswer++;
          } else {
            sender.prepareProvisionalSend(
              paramsFor(provisional.codecs, provisional.twccId),
            );
            snapshotCoverage.provisional++;
          }
          // Assert: 形式が変わったので、snapshot 前の履歴は残らない
          expect(sender.retransmissionHistory.size).toBe(0);
          snapshotCoverage.historyClearedByFormat++;
          const provisionalState = sender.snapshotSendParams();
          recordEpoch(provisionalState, provisional.key);
          const provisionalSent = await send(script.provisionalCount);
          checkWireFormat(
            provisionalSent,
            provisional.codecs,
            provisional.twccId,
            "provisional",
          );
          expect(sender.retransmissionHistory.size).toBe(
            script.provisionalCount,
          );

          const nackTarget =
            provisionalSent[
              Math.max(0, provisionalSent.length - 1 - script.nackBack)
            ];
          const gate = armPacingWait();
          nack(sender, [nackTarget.header.sequenceNumber]);
          await gate.entered;
          expect(sentPackets).toHaveLength(
            baselineSent.length + provisionalSent.length,
          );

          sender.restoreSendParams(baselineSnapshot);
          const restoredState = sender.snapshotSendParams();
          recordEpoch(restoredState, initial.key);
          expect(restoredState.sendFormatKey).toBe(
            baselineSnapshot.sendFormatKey,
          );
          expect(restoredState.sendFormatEpoch).toBe(
            baselineSnapshot.sendFormatEpoch,
          );
          // Assert: restore で provisional 形式の履歴は消え、待っていた再送も送られない
          expect(sender.retransmissionHistory.size).toBe(0);
          expect(sender.getRetransmissionHistoryStats()).toMatchObject({
            packets: 0,
            bytes: 0,
          });
          const sentBeforeRelease = sentPackets.length;
          gate.release(true);
          await gate.result;
          await flushMicrotasks();
          await setTimeout(0);
          expect(sentPackets).toHaveLength(sentBeforeRelease);
          snapshotCoverage.pendingRetransmissionDropped++;

          // Act / Assert: restore 後の形式で送ると、送信・履歴・再送も復元後の PT / 拡張 ID になる
          const restoredSent = await send(script.afterCount);
          checkWireFormat(
            restoredSent,
            initial.codecs,
            initial.twccId,
            "restored",
          );
          snapshotCoverage.restoredSend++;
          expect(sender.retransmissionHistory.size).toBe(script.afterCount);
          const restoredTarget = restoredSent.at(-1)!;
          const countBeforeNack = sentPackets.length;
          nack(sender, [restoredTarget.header.sequenceNumber]);
          await waitSent(
            sentPackets,
            countBeforeNack + 1,
            "restored retransmission",
          );
          const retransmitted = sentPackets.at(-1)!;
          checkWireFormat(
            [retransmitted],
            initial.codecs,
            initial.twccId,
            "restored retransmission",
            initial.codecs.map((codec) => codec.payloadType),
          );
          const decoded = decodeRetransmission(
            sender,
            initial.codecs,
            retransmitted,
          );
          expect(decoded).toBeDefined();
          expect(decoded!.seq).toBe(restoredTarget.header.sequenceNumber);
          const expectedCodec =
            retransmitted.header.ssrc === sender.rtxSsrc
              ? primaryOf(initial.codecs)
              : initial.codecs[0];
          expect(sameCodec(decoded!.codec, expectedCodec)).toBe(true);
          snapshotCoverage.restoredRetransmission++;

          // Act / Assert: restore 後の次の形式変更は、以前の形式が使った epoch 番号を再利用しない
          sender.prepareProvisionalSend(paramsFor(later.codecs, later.twccId));
          const laterState = sender.snapshotSendParams();
          expect(laterState.sendFormatEpoch).not.toBe(
            provisionalState.sendFormatEpoch,
          );
          recordEpoch(laterState, later.key);
          snapshotCoverage.laterEpochFresh++;

          // Coverage: 生成した形式の次元を数える
          if (script.rtx) snapshotCoverage.rtx++;
          if (
            [initial, provisional, later].some((config) =>
              config.codecs.some(
                (codec) => codec.mimeType.toLowerCase() === "video/red",
              ),
            )
          ) {
            snapshotCoverage.red++;
          }
          if (initial.twccId !== provisional.twccId) {
            snapshotCoverage.differentTwccId++;
          }
        } finally {
          sender.stop();
          acquireSpy.mockRestore();
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "snapshot/restore coverage: provisional / pranswer、commit 済み / 未 commit、RTX / RED、拡張 ID 変更、履歴消去・再送破棄・復元後の送信と再送・epoch の未再利用を踏む",
    () => {
      // Assert: 各次元と oracle の分岐をどれかの seed が通っている
      for (const [name, count] of Object.entries(snapshotCoverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
