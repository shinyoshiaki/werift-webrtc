import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import { RTCPeerConnection, type RTCRtpSender } from "../../src";
import { OutgoingQueue } from "../../src/media/sender/outgoingQueue";
import { SendQueueTarget } from "../../src/media/sender/sendQueueTarget";
import { createRtpPacket, mockMonotonicClock } from "../fixture";
import { FixedEstimator } from "./retransmissionBudgetTestUtils";
import { nack, sendMediaRange } from "./retransmissionHistoryTestUtils";
import {
  holdFirstWrite,
  prepareConnectedSender,
  type SenderSetupOptions,
} from "./twccTestUtils";

/** Arrange: 1 フレーム分 (`count` 個 × `bytes`) を同じターンでまとめて送る。 */
const sendFrame = (
  sender: RTCRtpSender,
  from: number,
  count: number,
  bytes = 1188,
) =>
  Promise.all(
    Array.from({ length: count }, (_, i) =>
      sender.sendRtp(createRtpPacket(from + i, 3000, Buffer.alloc(bytes))),
    ),
  );

const recordTargets = (sender: RTCRtpSender) => {
  const targets: number[] = [];
  sender.onTargetBitrate.subscribe((bps) => {
    targets.push(bps);
  });
  return targets;
};

describe("OutgoingQueue の加速", () => {
  test.each([
    // 1000 B が 4 個、平均 0 ms 待ち: 上限までの時間で流し切るレート
    { kind: "video", expected: 32_000 / 2 },
    { kind: "audio", expected: 32_000 / 0.2 },
    { kind: "video", maxQueueTimeMs: 400, expected: 32_000 / 0.4 },
    // 音声は 200 ms を超えて延ばせない
    { kind: "audio", maxQueueTimeMs: 400, expected: 32_000 / 0.2 },
    { kind: "audio", maxQueueTimeMs: 100, expected: 32_000 / 0.1 },
    // 不正値は未指定と同じ
    ...[Number.NaN, Infinity, 0, -1, "100", null].map((value) => ({
      kind: "video",
      maxQueueTimeMs: value as number,
      expected: 32_000 / 2,
    })),
  ] as {
    kind: "audio" | "video";
    maxQueueTimeMs?: number;
    expected: number;
  }[])(
    "$kind・maxQueueTimeMs $maxQueueTimeMs では、平均の待ちが上限に収まるレートを返す",
    ({ kind, maxQueueTimeMs, expected }) => {
      // Arrange: 書き込みが終わらないタスクの後ろに 4 個待たせる
      const clock = mockMonotonicClock();
      const queue = new OutgoingQueue(kind, { maxQueueTimeMs });
      const idle = queue.drainRateBps();
      for (let i = 0; i < 5; i++) {
        void queue.enqueue(() => new Promise(() => {}), {
          kind: "media",
          bytes: 1000,
        });
      }

      // Act: 5 個が待っている状態で、流す速さを求める
      const rate = queue.drainRateBps();
      clock.restore();

      // Assert: 待ちがなければ 0。あれば上限どおり (時計の誤差だけ許す)
      expect(idle).toBe(0);
      expect(rate / expected).toBeCloseTo(1, 1);
    },
  );
});

describe("SendQueueTarget", () => {
  test("300 ms 超で下がり、10% 未満の変化では動かず、推定値の 50% で止まり、100 ms 未満で戻る", () => {
    // Arrange: 推定 300 kbps、ペース 330 kbps (1 ms = 41.25 B)
    const target = new SendQueueTarget();
    const at = (drainMs: number, estimate = 300_000) => {
      const changed = target.update(estimate, drainMs * 41.25, 330_000);
      return { changed, bps: Math.round(target.bitrateBps) };
    };

    // Act / Assert: 滞留なし・300 ms までは推定値のまま
    expect(at(0)).toEqual({ changed: true, bps: 300_000 });
    expect(at(300)).toEqual({ changed: false, bps: 300_000 });
    // Act / Assert: 超えたらすぐ、少なくとも 10% 下げる
    expect(at(310)).toEqual({ changed: true, bps: 270_000 });
    // Act / Assert: 10% 未満の追加の低下は通知しない
    expect(at(450)).toEqual({ changed: false, bps: 270_000 });
    // Act / Assert: 300 ms を超えた分 (0.3 秒 × 330 kbps) を 1 秒で流せる値
    expect(at(600)).toEqual({ changed: true, bps: 201_000 });
    // Act / Assert: 下限は 50%
    expect(at(5000)).toEqual({ changed: true, bps: 150_000 });
    // Act / Assert: 滞留中に推定値が動いたら、同じ割合で追従する
    expect(at(5000, 400_000)).toEqual({ changed: true, bps: 200_000 });
    expect(at(150, 300_000)).toEqual({ changed: true, bps: 150_000 });
    // Act / Assert: 100 ms 未満で推定値に戻り、推定なしでは 0
    expect(at(99)).toEqual({ changed: true, bps: 300_000 });
    expect(at(500, 0)).toEqual({ changed: true, bps: 0 });
  });
});

describe("SendQueueTarget: 書き込みが終わらないとき", () => {
  test("後ろに待つものがあれば 300 ms 超で推定値の 10% に下げ、再開後も滞留が 100 ms 未満になるまで保つ", () => {
    // Arrange: 推定 300 kbps、ペース 330 kbps (1 ms = 41.25 B)
    const target = new SendQueueTarget();
    const at = (drainMs: number, writingMs: number) => {
      target.update(300_000, drainMs * 41.25, 330_000, writingMs);
      return Math.round(target.bitrateBps);
    };

    // Act / Assert: 300 ms までは滞留の量だけで決まる
    expect(at(50, 300)).toBe(300_000);
    // Act / Assert: 後ろに何も待っていなければ下げない
    expect(at(0, 5000)).toBe(300_000);
    // Act / Assert: 超えたら、滞留が少なくても多くても 10%
    expect(at(50, 301)).toBe(30_000);
    expect(at(5000, 2000)).toBe(30_000);
    // Act / Assert: 書き込みが進んでも、たまった分が流れるまでは上げない
    expect(at(5000, 0)).toBe(30_000);
    expect(at(150, 0)).toBe(30_000);
    expect(at(99, 0)).toBe(300_000);
  });
});

describe("RTCRtpSender の送信キュー", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  /** Arrange: 推定 300 kbps・ペース 330 kbps の GCC 相当の送信者。 */
  const arrange = async (
    options: SenderSetupOptions = {},
    estimator = new FixedEstimator(300_000, {
      paced: true,
      pacingBps: 330_000,
    }),
  ) => {
    const setup = await prepareConnectedSender(estimator, options);
    cleanups.push(() => setup.sender.stop());
    return { ...setup, estimator };
  };

  test("30 kB のキーフレームは 330 kbps でも 1 個も捨てずに、通常のペースで順に届く", async () => {
    // Arrange
    const { sender, sentPackets } = await arrange();
    const startedAt = performance.now();

    // Act: 1200 B × 25 個を一度に送る
    await sendFrame(sender, 0, 25);
    const elapsedMs = performance.now() - startedAt;

    // Assert: 全部が順番どおりに届き、流し切る時間 (約 0.7 秒) を縮めていない
    expect(sentPackets.map(({ header }) => header.sequenceNumber)).toEqual(
      Array.from({ length: 25 }, (_, i) => i),
    );
    expect(elapsedMs).toBeGreaterThan(600);
    expect(sender.getSendQueueStats()).toEqual({
      packets: 0,
      bytes: 0,
      oldestWaitMs: 0,
      drainMs: 0,
      overflowPackets: 0,
      overflowBytes: 0,
    });
  });

  test("待ちが maxQueueTimeMs を超えそうなら、推定値を超えて送り、捨てない", async () => {
    // Arrange: 通常のペースなら約 2.9 秒かかる量に、平均 200 ms の上限
    const { sender, sentPackets } = await arrange({
      sendQueue: { maxQueueTimeMs: 200 },
    });
    const startedAt = performance.now();

    // Act: 100 個を一度に送り、全部が書かれるまで待つ
    await sendFrame(sender, 0, 100);

    // Assert: 全部が、通常のペースの半分未満の時間で届く
    expect(sentPackets).toHaveLength(100);
    expect(performance.now() - startedAt).toBeLessThan(1450);
  });

  test("推定値もペースもなければ、キューが長くても待たせない", async () => {
    // Arrange: キューは使うがレートがない
    const { sender, sentPackets } = await arrange(
      {},
      new FixedEstimator(0, { paced: true }),
    );
    const startedAt = performance.now();

    // Act: 100 個を一度に送り、全部が書かれるまで待つ
    await sendFrame(sender, 0, 100);

    // Assert: 加速のレート (上限 2 秒) で待つこともない
    expect(sentPackets).toHaveLength(100);
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  test("再送がキューで待つ間は同じ番号の NACK を重ねず、書いた後の NACK には再び応じる", async () => {
    // Arrange: 0〜2 を送り、次の書き込みを止める
    const { sender, dtls, sentPackets } = await arrange(
      {},
      new FixedEstimator(0, { paced: true }),
    );
    await sendMediaRange(sender, 0, 3);
    const { release } = holdFirstWrite(dtls);
    const held = sendMediaRange(sender, 3, 1);
    const rtxCount = () =>
      sentPackets.filter(({ header }) => header.payloadType === 97).length;

    // Act: 再送が書かれる前に同じ NACK を 3 回受ける
    for (let i = 0; i < 3; i++) nack(sender, [0, 1]);
    release();
    await held;
    await setTimeout(10);

    // Assert: 1 個ずつだけ送る
    expect(rtxCount()).toBe(2);
    expect(sender.getRetransmissionHistoryStats().suppressed).toBe(4);
    // Act / Assert: 書いた後なら、間隔の指定がない既定では再び送る
    nack(sender, [0]);
    await setTimeout(10);
    expect(rtxCount()).toBe(3);
  });

  test("lightweight では従来どおり NACK ごとに再送し、目標は推定値のまま動く", async () => {
    // Arrange
    const estimator = new FixedEstimator(300_000, {});
    const { sender, dtls, sentPackets } = await arrange({}, estimator);
    const targets = recordTargets(sender);
    await sendMediaRange(sender, 0, 1);
    const { release } = holdFirstWrite(dtls);

    // Act: 書き込み中の再送があっても、大きなフレームを送っても
    for (let i = 0; i < 3; i++) nack(sender, [0]);
    await sendFrame(sender, 1, 100);
    release();
    await setTimeout(10);
    estimator.set(200_000);

    // Assert: 3 回とも再送し、キューはなく、目標は推定値と同じ
    expect(
      sentPackets.filter(({ header }) => header.payloadType === 97),
    ).toHaveLength(3);
    expect(sender.getSendQueueStats().bytes).toBe(0);
    expect(targets).toEqual([200_000]);
    expect(sender.targetBitrate).toBe(200_000);
  });

  test("滞留したら同じターンのうちに 1 回だけ目標を下げ、流れたら推定値に戻す。推定値自体は動かさない", async () => {
    // Arrange: 書き込みを止め、キューの長さを固定する
    const { sender, dtls } = await arrange();
    const targets = recordTargets(sender);
    const estimates: number[] = [];
    sender.onAvailableBitrate.subscribe((bps) => {
      estimates.push(bps);
    });
    const { release } = holdFirstWrite(dtls);
    expect(sender.targetBitrate).toBe(300_000);

    // Act: 25 個 (先頭以外の 24 個 = 28896 B が待つ) を送り、microtask だけ進める
    const sending = sendFrame(sender, 0, 25);
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // Assert: 0.3 秒分 (99 kbit) を超えた 132.2 kbit を 1 秒で流せる値
    expect(sender.getSendQueueStats()).toMatchObject({
      packets: 24,
      bytes: 28_896,
    });
    expect(targets.map(Math.round)).toEqual([167_832]);

    // Act: 流し切る
    release();
    await sending;
    await Promise.resolve();

    // Assert: 最後に推定値へ戻り、onAvailableBitrate は一度も発火しない
    expect(targets.map(Math.round)).toEqual([167_832, 300_000]);
    expect(sender.targetBitrate).toBe(300_000);
    expect(estimates).toEqual([]);
  });

  test("メモリ保護の上限を超えたら、待っていたものを全部捨てて 1 回通知し、その後の送信・再送は続く", async () => {
    // Arrange: 音声 (上限 1 MiB)。書き込みを止める
    const { sender, dtls, sentPackets } = await arrange(
      { kind: "audio" },
      new FixedEstimator(0, { paced: true }),
    );
    const overflows: { packets: number; bytes: number }[] = [];
    sender.onSendQueueOverflow.subscribe((dropped) => {
      overflows.push(dropped);
    });
    await sendMediaRange(sender, 0, 1);
    const { release } = holdFirstWrite(dtls);

    // Act: 1200 B の再送 1 個とメディア 875 個 = 上限を少し超える量を積む
    const held = sendFrame(sender, 1, 1);
    nack(sender, [0]);
    const dropped = sendFrame(sender, 2, 874);
    await Promise.resolve();

    // Assert: 1 回の通知と同じ量が統計に出て、キューは空く
    expect(overflows).toHaveLength(1);
    expect(overflows[0].bytes).toBeGreaterThan(1024 * 1024);
    expect(sender.getSendQueueStats()).toMatchObject({
      overflowPackets: overflows[0].packets,
      overflowBytes: overflows[0].bytes,
    });
    release();
    await Promise.all([held, dropped]);

    // Act / Assert: 捨てられた再送の番号も、次の NACK で送れる
    nack(sender, [0]);
    await sendFrame(sender, 1000, 1);
    await setTimeout(10);
    expect(
      sentPackets.filter(({ header }) => header.payloadType === 97),
    ).toHaveLength(1);
    expect(overflows).toHaveLength(1);
  });

  test("リスナーが例外を投げても送信は続く", async () => {
    // Arrange
    const { sender, sentPackets } = await arrange({
      sendQueue: { maxQueueTimeMs: 50 },
    });
    sender.onTargetBitrate.subscribe(() => {
      throw new Error("listener");
    });

    // Act: 目標が下がって戻る
    await sendFrame(sender, 0, 25);

    // Assert: 全部が届き、流れた後の目標は推定値に戻っている
    expect(sentPackets).toHaveLength(25);
    expect(sender.targetBitrate).toBe(300_000);
  });

  test("onAvailableBitrate のリスナーが読む targetBitrate は新しく、リスナーが例外を投げても onTargetBitrate は 1 回出る", async () => {
    // Arrange: 推定 300 kbps。推定値のリスナーは目標値を読んでから例外を投げる
    const { sender, estimator } = await arrange();
    const targets = recordTargets(sender);
    const seen: number[] = [];
    sender.onAvailableBitrate.subscribe(() => {
      seen.push(sender.targetBitrate);
      throw new Error("listener");
    });

    // Act: 推定が 200 kbps に下がる
    try {
      estimator.set(200_000);
    } catch {
      // 例外の伝わり方は Event の既定のまま
    }

    // Assert: リスナーの中でも後でも新しい値で、通知は 1 回
    expect(seen).toEqual([200_000]);
    expect(targets).toEqual([200_000]);
    expect(sender.targetBitrate).toBe(200_000);
  });

  test("書き込みが 300 ms を超えて終わらないと目標を推定値の 10% に下げ、再開して流れ切ると戻し、1 個も捨てない", async () => {
    // Arrange: 最初の書き込みを止める (TURN over TCP の接続が進まない状態)
    const { sender, dtls, sentPackets } = await arrange();
    const targets = recordTargets(sender);
    const { release } = holdFirstWrite(dtls);
    const sending = [sendFrame(sender, 0, 2)];

    // Act: 止まってから 350 ms 後に、次のフレームを送る
    await setTimeout(350);
    sending.push(sendFrame(sender, 2, 2));
    await setTimeout(0);

    // Assert: 滞留は 100 ms 分もないが、下げている。推定値の通知は出ていない
    expect(targets).toEqual([30_000]);
    expect(sender.targetBitrate).toBe(30_000);

    // Act: 書き込みが進む
    release();
    await Promise.all(sending);
    await setTimeout(0);

    // Assert: 推定値に戻り、全部が届いている
    expect(targets).toEqual([30_000, 300_000]);
    expect(sentPackets).toHaveLength(4);
  });

  test("停止した後は、待っていた分が消えても目標を通知しない", async () => {
    // Arrange
    const { sender, dtls } = await arrange();
    const { release } = holdFirstWrite(dtls);
    const sending = sendFrame(sender, 0, 25);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const targets = recordTargets(sender);

    // Act: 25 個が待っている間に停止し、止めていた書き込みを進める
    sender.stop();
    release();
    await sending;
    await setTimeout(10);

    // Assert: 停止後の通知はなく、目標値は 0 になる
    expect(targets).toEqual([]);
    expect(sender.targetBitrate).toBe(0);
  });
});

describe("PeerConfig.sendQueue", () => {
  test("既定は {}、指定値は複製され、setConfiguration 後に作る sender から反映される", async () => {
    // Arrange: 値を指定した PC を作り、元のオブジェクトを書き換える
    const options = { maxQueueTimeMs: 100 };
    const pc = new RTCPeerConnection({ sendQueue: options });
    options.maxQueueTimeMs = 1;
    const defaultPc = new RTCPeerConnection();
    const limitOf = (sender: RTCRtpSender) =>
      (sender as unknown as { outgoing: { maxQueueTimeMs: number } }).outgoing
        .maxQueueTimeMs;

    try {
      // Act: 設定変更の前後に transceiver を作る
      const before = pc.addTransceiver("video").sender;
      pc.setConfiguration({ sendQueue: { maxQueueTimeMs: 300 } });
      const after = pc.addTransceiver("video").sender;

      // Assert: 既定は映像 2000 ms・音声 200 ms
      expect(defaultPc.config.sendQueue).toEqual({});
      expect(limitOf(defaultPc.addTransceiver("video").sender)).toBe(2000);
      expect(limitOf(defaultPc.addTransceiver("audio").sender)).toBe(200);
      // Assert: 構築時の値は複製され、既存 sender は setConfiguration で変わらない
      expect(limitOf(before)).toBe(100);
      expect(limitOf(after)).toBe(300);
    } finally {
      await pc.close();
      await defaultPc.close();
    }
  });
});
