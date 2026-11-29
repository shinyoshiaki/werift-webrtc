import { setTimeout } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import type { RtpPacket } from "../../../src";
import {
  GccBandwidthEstimator,
  kProbePaddingPacketBytes,
  MediaStreamTrack,
  type RtpHeader,
  type SentInfo,
} from "../../../src";
import {
  RetransmissionHistory,
  resolveRetransmissionHistoryOptions,
} from "../../../src/media/sender/retransmissionHistory";
import { attachPacedFifoEstimator, createRtpPacket } from "../../fixture";
import { historyPacket } from "../../media/retransmissionHistoryTestUtils";
import {
  prepareConnectedSender,
  startGccProbing,
} from "../../media/twccTestUtils";
import {
  type ForwardStep,
  randomForwardScript,
  randomHistoryScript,
} from "./generator";

/**
 * RTP sender property test: claims about `RTCRtpSender`'s send path for any
 * input a seed draws (`sender/generator.ts`), on the lightweight direct path and
 * on the paced FIFO used by GCC.
 *
 * CI runs `WERIFT_SENDER_SEEDS` (default 12) seeds per property from
 * `WERIFT_SENDER_SEED` (default 1); `WERIFT_SENDER_STEPS` (default 300) is
 * the length of a forwarded stream. A failing title prints the replay
 * environment.
 */
const { seeds, steps, replay, seedSelected } = propertySeeds("WERIFT_SENDER", {
  seeds: 12,
  steps: 300,
});
const cases = seeds.map((seed) => ({
  seed,
  path: (seed % 2 === 1 ? "lightweight" : "paced") as "lightweight" | "paced",
}));
const title = (claim: string) =>
  `${claim}: seed $seed (replay: ${replay("$seed")})`;

/** Act: forward `script` through a connected sender on the given path. */
async function forward(script: ForwardStep[], path: "lightweight" | "paced") {
  const { sender, sentPackets } = await prepareConnectedSender();
  if (path === "paced") {
    // GCC の送信 FIFO を使い、呼び出しごとに 1 件の loss padding を許す
    const gcc = attachPacedFifoEstimator(sender);
    gcc.pendingLossPaddingPackets = () => 1;
    Object.assign(gcc, {
      probePaddingPacketBytes: 100,
      probePaddingMaxBurst: 1,
    });
  }
  const epochs: Extract<ForwardStep, { type: "media" }>[][] = [[]];
  for (const step of script) {
    if (step.type === "switch") {
      await sender.replaceTrack(
        new MediaStreamTrack({ kind: "video", remote: true }),
      );
      epochs.push([]);
      continue;
    }
    if (step.type === "padding") {
      for (let i = 0; i < step.count; i++) {
        if (path === "paced") {
          await sender.maybeInjectLossPadding();
        } else {
          await (sender as any).sendRtpInternal(
            (sender as any).createPaddingRtpPacket(kProbePaddingPacketBytes),
            { injectProbePadding: false, isProbePadding: true },
          );
        }
      }
      continue;
    }
    const rtp = createRtpPacket(
      step.seq,
      step.seq * 100,
      step.forwardedPadding ? Buffer.alloc(0) : Buffer.from([step.payloadByte]),
    );
    if (step.forwardedPadding) {
      rtp.header.padding = true;
      rtp.header.paddingSize = 4;
    }
    // registerTrack の中継と同じ sendRtp を、キュー上限で落ちないよう 1 件ずつ待つ
    await sender.sendRtp(rtp);
    epochs.at(-1)!.push(step);
  }
  await setTimeout(20);
  // stop は NACK 履歴を捨てるので、その前の内容を写しておく
  const historyBeforeStop = new Map<number, RtpPacket>();
  for (let seq = 0; seq <= 0xffff; seq++) {
    const packet = sender.retransmissionHistory.peek(seq);
    if (packet) historyBeforeStop.set(seq, packet);
  }
  sender.stop();
  return { sender, sentPackets, epochs, historyBeforeStop };
}

describe("rtp sender property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "forward ($path): media 番号は source の差を保ち、切替では連続し、padding は RTX の連番だけ",
    ),
    async ({ seed, path }) => {
      // Arrange: gap・並べ替え・重複・上流 padding-only・自前 padding・track 切替の混在列
      const script = randomForwardScript(seededRandom(seed), steps);

      // Act
      const { sender, sentPackets, epochs, historyBeforeStop } = await forward(
        script,
        path,
      );

      // Assert: 転送した packet はすべて media SSRC に出る（自前 padding は出ない）
      const media = sentPackets.filter((p) => p.header.ssrc === sender.ssrc);
      expect(media.length).toBe(epochs.flat().length);
      let cursor = 0;
      let prevLast: number | undefined;
      let lastOffset = 0;
      for (const inputs of epochs) {
        const outputs = media.slice(cursor, cursor + inputs.length);
        cursor += inputs.length;
        if (inputs.length === 0) continue;
        // Assert: epoch 内は「出力番号 − 入力番号」が一定で、padding で詰めたりずらしたりしない
        const offset =
          (outputs[0].header.sequenceNumber - inputs[0].seq) & 0xffff;
        outputs.forEach((p, i) => {
          expect((p.header.sequenceNumber - inputs[i].seq) & 0xffff).toBe(
            offset,
          );
          // Assert: padding-only は padding のまま、media は中身のまま中継する
          expect(p.header.padding).toBe(inputs[i].forwardedPadding);
          if (!inputs[i].forwardedPadding) {
            expect(p.payload[0]).toBe(inputs[i].payloadByte);
          }
        });
        // Assert: 切替直後の先頭は、直前の出力 + 1
        if (prevLast !== undefined) {
          expect(outputs[0].header.sequenceNumber).toBe(
            (prevLast + 1) & 0xffff,
          );
        }
        prevLast = outputs.at(-1)!.header.sequenceNumber;
        lastOffset = offset;
      }

      // Assert: 自前の padding は RTX SSRC / PT 97 だけで、RTX 番号は連番
      const rtx = sentPackets.filter((p) => p.header.ssrc === sender.rtxSsrc);
      const ownPadding = script.some((s) => s.type === "padding");
      if (ownPadding) expect(rtx.length).toBeGreaterThan(0);
      expect(
        rtx.every((p) => p.header.padding && p.header.payloadType === 97),
      ).toBe(true);
      for (let i = 1; i < rtx.length; i++) {
        expect(rtx[i].header.sequenceNumber).toBe(
          (rtx[i - 1].header.sequenceNumber + 1) & 0xffff,
        );
      }

      // Assert: NACK 履歴（切替で空になる）は最後の epoch の media を送信順に数えた直近 128 個で、
      //         同じ番号は最後に送った中身に置き換わり、padding-only では上書きされない
      const model = new Map<number, number>();
      for (const s of epochs.at(-1)!) {
        if (s.forwardedPadding) continue;
        const wire = (s.seq + lastOffset) & 0xffff;
        model.delete(wire);
        model.set(wire, s.payloadByte);
        if (model.size > 128) model.delete(model.keys().next().value!);
      }
      expect([...historyBeforeStop.keys()].sort((a, b) => a - b)).toEqual(
        [...model.keys()].sort((a, b) => a - b),
      );
      for (const [wire, payloadByte] of model) {
        const kept = historyBeforeStop.get(wire);
        expect(kept?.header.sequenceNumber).toBe(wire);
        expect(kept?.payload[0]).toBe(payloadByte);
      }
      // Assert: 履歴は既定の 128 個を超えず、stop で空になる
      expect(historyBeforeStop.size).toBeLessThanOrEqual(128);
      expect(sender.retransmissionHistory.size).toBe(0);
    },
  );

  test.each(cases.map(({ seed }) => ({ seed, probing: seed % 2 === 0 })))(
    title(
      "fifo (probe 中=$probing): 並行 sendRtp でも DTLS write は 1 本ずつで、TSN は送信順に連番",
    ),
    async ({ seed, probing }) => {
      // Arrange: GCC の送信 FIFO。DTLS 書き込みはランダムに遅延する
      const rng = seededRandom(seed);
      const gcc = new GccBandwidthEstimator(100_000);
      const { sender, dtls } = await prepareConnectedSender(gcc);
      if (probing) {
        // probe tag / cluster は残し、padding 注入だけ止める
        startGccProbing(gcc);
        vi.spyOn(gcc, "pendingProbePaddingPackets").mockReturnValue(0);
      } else {
        // 初期 probe を終えた状態にし、cluster event が media と重ならないようにする
        (gcc as any).probe.abort(0);
        (gcc as any).probe.state = "complete";
        (gcc as any).probingConfigured = true;
      }
      let inFlight = 0;
      let maxInFlight = 0;
      let mediaSent = 0;
      const wireTsns: number[] = [];
      dtls.sendRtp = vi.fn(async (payload: Buffer, header: RtpHeader) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        wireTsns.push(
          header.extensions.find((e) => e.id === 3)!.payload.readUInt16BE(0),
        );
        if (header.ssrc === sender.ssrc) mediaSent++;
        await setTimeout(rng.int(0, 6));
        inFlight--;
        return payload.length + header.serializeSize;
      }) as typeof dtls.sendRtp;
      const sentSeqs: number[] = [];
      const orig = gcc.rtpPacketSent.bind(gcc);
      gcc.rtpPacketSent = (info: SentInfo) => {
        sentSeqs.push(info.wideSeq);
        orig(info);
      };
      const count = rng.int(2, 8);

      // Act: 完了を待たずに count 件を投入する
      await Promise.all(
        Array.from({ length: count }, (_, i) =>
          sender.sendRtp(
            createRtpPacket(i + 1, (i + 1) * 100, Buffer.alloc(80)),
          ),
        ),
      );
      sender.stop();

      // Assert: 同時に DTLS へ渡すのは 1 本だけで、media は count 件すべて出る
      expect(maxInFlight).toBe(1);
      expect(mediaSent).toBe(count);
      // Assert: TSN は 1 から連番で、wire に出た順と SentInfo の順が一致する
      expect(sentSeqs).toEqual(
        Array.from({ length: sentSeqs.length }, (_, i) => i + 1),
      );
      expect(wireTsns).toEqual(sentSeqs);
    },
  );

  const historyCoverage = {
    hits: 0,
    misses: 0,
    suppressed: 0,
    evictedByAge: 0,
    evictedByCount: 0,
    evictedByBytes: 0,
    wrapped: 0,
    gapped: 0,
    replaced: 0,
  };

  test.each(cases)(
    title(
      "retransmission history: 上限 (数・byte・時間) を超えず、保持中の seq だけを正しい中身で返す",
    ),
    ({ seed }) => {
      // Arrange: ランダムな上限 (省略・不正値を含む) と、送信・NACK・時間経過の列
      const {
        options,
        startSeq,
        steps: script,
      } = randomHistoryScript(seededRandom(seed), steps);
      const bounds = resolveRetransmissionHistoryOptions(options);
      const history = new RetransmissionHistory(options);
      // 参照モデル: 送信順の FIFO を先頭から上限で捨てる
      const model: {
        seq: number;
        bytes: number;
        sentAt: number;
        lastRetransmitAt: number;
      }[] = [];
      const evictModel = (now: number) => {
        while (
          model.length > 0 &&
          (model.length > bounds.maxPackets ||
            model.reduce((total, e) => total + e.bytes, 0) > bounds.maxBytes ||
            now - model[0].sentAt > bounds.durationMs)
        ) {
          model.shift();
        }
      };
      let now = 0;
      let nextSeq = startSeq;
      // 送った順の seq (飛び番号・重複を含む)
      const sentSeqs: number[] = [];
      let lastNackIndex: number | undefined;

      for (const step of script) {
        now += step.advanceMs;
        if (step.type === "put") {
          // Act: 次の連番を送る
          if (step.duplicate && sentSeqs.length > 0) {
            historyCoverage.replaced++;
          } else {
            nextSeq += step.gap;
            if (step.gap > 0) historyCoverage.gapped++;
          }
          const seq =
            step.duplicate && sentSeqs.length > 0
              ? sentSeqs.at(-1)!
              : nextSeq++ & 0xffff;
          sentSeqs.push(seq);
          if (sentSeqs.length > 1 && seq < sentSeqs.at(-2)!)
            historyCoverage.wrapped++;
          history.put(historyPacket(seq, step.bytes), now);
          const replaced = model.findIndex((e) => e.seq === seq);
          if (replaced >= 0) model.splice(replaced, 1);
          model.push({
            seq,
            bytes: step.bytes,
            sentAt: now,
            lastRetransmitAt: -Infinity,
          });
          evictModel(now);
        } else {
          // Act: back 個前に送った seq (repeat なら直前の NACK と同じ seq) を NACK する
          const index =
            step.repeat && lastNackIndex !== undefined
              ? lastNackIndex
              : sentSeqs.length - 1 - step.back;
          lastNackIndex = index;
          // 何も送っていない・範囲外の index は、送っていない seq の NACK
          const seq = index >= 0 ? sentSeqs[index] : (startSeq - 1) & 0xffff;
          const got = history.getForRetransmission(seq, now);
          evictModel(now);
          const entry =
            index >= 0 ? model.find((e) => e.seq === seq) : undefined;
          // Assert: 参照モデルが保持している seq だけを、その seq と中身で返す
          if (!entry) {
            expect(got).toBeUndefined();
            historyCoverage.misses++;
          } else if (
            now - entry.lastRetransmitAt <
            bounds.minRetransmitIntervalMs
          ) {
            expect(got).toBeUndefined();
            historyCoverage.suppressed++;
          } else {
            if (bounds.minRetransmitIntervalMs > 0)
              entry.lastRetransmitAt = now;
            expect(got?.header.sequenceNumber).toBe(seq);
            // 取り出した再送はその時刻に書き込まれたものとする
            if (got) history.retransmissionWritten(got, now);
            expect(got?.payload[0]).toBe(seq & 0xff);
            historyCoverage.hits++;
          }
        }
        // Assert: どの時点でもパケット数と byte は上限内で、参照モデルと一致する
        expect(history.size).toBeLessThanOrEqual(bounds.maxPackets);
        expect(history.bytes).toBeLessThanOrEqual(bounds.maxBytes);
        expect(history.size).toBe(model.length);
        expect(history.bytes).toBe(model.reduce((t, e) => t + e.bytes, 0));
      }
      const stats = history.getStats();
      historyCoverage.evictedByAge += stats.evictedByAge;
      historyCoverage.evictedByCount += stats.evictedByCount;
      historyCoverage.evictedByBytes += stats.evictedByBytes;
    },
  );

  test.skipIf(seedSelected)(
    "retransmission history coverage: ヒット・ミス・抑制・3 種の破棄・折り返しを踏む",
    () => {
      // Assert: 各 oracle の分岐をどれかの seed が通っている
      expect(historyCoverage.hits).toBeGreaterThan(0);
      expect(historyCoverage.misses).toBeGreaterThan(0);
      expect(historyCoverage.suppressed).toBeGreaterThan(0);
      expect(historyCoverage.evictedByAge).toBeGreaterThan(0);
      expect(historyCoverage.evictedByCount).toBeGreaterThan(0);
      expect(historyCoverage.evictedByBytes).toBeGreaterThan(0);
      expect(historyCoverage.wrapped).toBeGreaterThan(0);
      expect(historyCoverage.gapped).toBeGreaterThan(0);
      expect(historyCoverage.replaced).toBeGreaterThan(0);
    },
  );
});
