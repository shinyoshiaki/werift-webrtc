import { afterEach, describe, expect, test, vi } from "vitest";

import { SCTP, SCTP_STATE, SctpSendResult } from "../src";
import { type DataChunk, ForwardTsnChunk, ReConfigChunk } from "../src/chunk";
import {
  advancePastT3,
  buildSack,
  createConnectedSctpPair,
  createControlledTransport,
  createDataLossPair,
  createHoldableTransport,
  createMockSctp,
  createZeroWindowMockSctp,
  disposeMockSctp,
  expectFlightSizeInvariant,
  findFlightSizeViolation,
  fireT3,
  flightSizeOf,
  flushImmediates,
  internalsOf,
  outboundQueueOf,
  receiveInitAck,
  receiveInitTagged,
  receiveSack,
  recordedData,
  recordedForwardTsns,
  reportHeadMissing,
  sendHeadWithThreeFollowers,
  sendMessage,
  sentDataTsns,
  sentForwardTsns,
  sentQueueOf,
  settle,
  tsnBefore,
} from "./utils";

describe("PR-SCTP retransmission-count (maxRetransmits) abandonment", () => {
  test.each([
    { maxRetransmits: 0 },
    { maxRetransmits: 1 },
    { maxRetransmits: 2 },
  ])(
    "maxRetransmits: $maxRetransmits retransmits that many times on T3-rtx, then abandons with FORWARD-TSN",
    async ({ maxRetransmits }) => {
      // Arrange: 再送上限付きの単一チャンクを送信済みにする
      const { sctp, transport } = createMockSctp({ established: true });
      try {
        const [tsn] = await sendMessage(sctp, 100, { maxRetransmits });

        for (let i = 0; i < maxRetransmits; i++) {
          // Act: 上限内の T3-rtx を発火させる
          const before = transport.send.mock.calls.length;
          await fireT3(sctp);
          // Assert: 同じ TSN の DATA が 1 回だけ再送され、FORWARD-TSN は送られない
          expect(sentDataTsns(transport, before)).toEqual([tsn]);
          expect(sentForwardTsns(transport, before)).toEqual([]);
          expectFlightSizeInvariant(sctp);
        }

        // Act: 上限を超える T3-rtx を発火させる
        const before = transport.send.mock.calls.length;
        await fireT3(sctp);

        // Assert: DATA は再送されず、破棄した TSN を累積 TSN とする FORWARD-TSN が送られる
        expect(sentDataTsns(transport, before)).toEqual([]);
        const forwardTsns = sentForwardTsns(transport, before);
        expect(forwardTsns.map((c) => c.cumulativeTsn)).toEqual([tsn]);
        // Assert: 送信キューと flightSize に計上が残らない
        expect(sentQueueOf(sctp)).toHaveLength(0);
        expect(flightSizeOf(sctp)).toBe(0);
      } finally {
        await disposeMockSctp(sctp);
      }
    },
  );

  test("unspecified maxRetransmits keeps retransmitting on every T3-rtx", async () => {
    // Arrange: 再送上限なしの単一チャンクを送信済みにする
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      const [tsn] = await sendMessage(sctp, 100);

      for (let i = 0; i < 4; i++) {
        // Act: T3-rtx を発火させる
        const before = transport.send.mock.calls.length;
        await fireT3(sctp);
        // Assert: 毎回同じ TSN が再送され、破棄も FORWARD-TSN も起きない
        expect(sentDataTsns(transport, before)).toEqual([tsn]);
        expect(sentForwardTsns(transport, before)).toEqual([]);
        expect(sentQueueOf(sctp).map((c) => c.abandoned)).toEqual([false]);
        expectFlightSizeInvariant(sctp);
      }
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("null maxRetransmits from a JavaScript caller is treated as unlimited", async () => {
    // Arrange: JS 利用者が null を渡した単一チャンクを送信済みにする
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      const [tsn] = await sendMessage(sctp, 100, {
        maxRetransmits: null as unknown as undefined,
      });

      // Act: T3-rtx を発火させる
      const before = transport.send.mock.calls.length;
      await fireT3(sctp);

      // Assert: 破棄されず再送される
      expect(sentDataTsns(transport, before)).toEqual([tsn]);
      expect(sentForwardTsns(transport, before)).toEqual([]);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("maxRetransmits: 0 still sends the message once and releases it on SACK", async () => {
    // Arrange: 再送しない設定のモック SCTP
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      // Act: 損失なしで送信し、累積 ACK を受ける
      const [tsn] = await sendMessage(sctp, 100, { maxRetransmits: 0 });
      // Assert: 初回送信は行われ、まだ破棄されていない
      expect(sentDataTsns(transport)).toEqual([tsn]);
      expect(sentQueueOf(sctp).map((c) => c.abandoned)).toEqual([false]);

      // Act: 累積 ACK を受ける
      await receiveSack(sctp, buildSack(tsn));

      // Assert: 通常通り送信キューから外れ、FORWARD-TSN は送られない
      expect(sentQueueOf(sctp)).toHaveLength(0);
      expect(flightSizeOf(sctp)).toBe(0);
      expect(sentForwardTsns(transport)).toEqual([]);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("maxRetransmits: 0 abandons on Fast Retransmit instead of resending", async () => {
    // Arrange: 再送しない先頭メッセージの後ろに信頼メッセージを 3 件送る
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      const t0 = await sendHeadWithThreeFollowers(sctp, { maxRetransmits: 0 });
      const before = transport.send.mock.calls.length;

      // Act: 先頭だけ欠けた Gap SACK を 3 回受け、Fast Retransmit を発火させる
      await reportHeadMissing(sctp, t0);
      // Act: 4 回目の miss も受ける (先頭は破棄済みなので strikeChunk で無視される)
      await receiveSack(sctp, buildSack(tsnBefore(t0), [[2, 4]]));
      await settle();

      // Assert: 先頭 DATA は再送されず、先頭 TSN を越える FORWARD-TSN が送られる
      expect(sentDataTsns(transport, before)).not.toContain(t0);
      const forwardTsns = sentForwardTsns(transport, before);
      expect(forwardTsns.length).toBeGreaterThan(0);
      expect(forwardTsns[0].cumulativeTsn).toBe(t0);
      // Assert: 先頭チャンクは再送待ちとして残らない
      expect(
        sentQueueOf(sctp).filter((c) => c.tsn === t0 && !c.abandoned),
      ).toEqual([]);
      expectFlightSizeInvariant(sctp);
      expect(findFlightSizeViolation(sctp)).toBeUndefined();
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("miss reports for an already abandoned chunk do not shrink cwnd again", async () => {
    // Arrange: 信頼 R の後ろに再送しない Z、その後ろに信頼 W を送り、T3 で Z だけ破棄する
    const { sctp } = createMockSctp({ established: true });
    try {
      const [r] = await sendMessage(sctp, 100);
      const [z] = await sendMessage(sctp, 100, { maxRetransmits: 0 });
      for (let i = 0; i < 3; i++) await sendMessage(sctp, 100);
      await fireT3(sctp);
      await settle();
      const abandonedZ = sentQueueOf(sctp).find((c) => c.tsn === z);
      // Assert (前提): T3 で Z だけが破棄されている
      expect(abandonedZ?.abandoned).toBe(true);
      expect(
        sentQueueOf(sctp)
          .filter((c) => c.abandoned)
          .map((c) => c.tsn),
      ).toEqual([z]);
      // T3 で縮んだ cwnd / ssthresh を大きな既知値に戻し、loss 判定による変化を検出できるようにする
      internalsOf(sctp).cwnd = 20000;
      internalsOf(sctp).ssthresh = 100000;

      // Act: R と後続 W を新たに gap-ack する SACK で、破棄済み Z の欠落を 3 回報告する
      for (let i = 0; i < 3; i++) {
        await receiveSack(
          sctp,
          buildSack(tsnBefore(r), [
            [1, 1],
            [3, 3 + i],
          ]),
        );
      }

      // Assert: 破棄済みチャンクの miss は loss 扱いされず、ssthresh も cwnd も縮まない
      expect(internalsOf(sctp).ssthresh).toBe(100000);
      expect(internalsOf(sctp).cwnd).toBeGreaterThanOrEqual(20000);
      expect(internalsOf(sctp).fastRecoveryExit).toBeUndefined();
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("maxRetransmits: 0 abandoned by Fast Retransmit: the SACK's loss handling sets no fastRecoveryTransmit allowance", async () => {
    // Arrange: 再送しない先頭メッセージの後ろに信頼メッセージを 3 件送り、
    // SACK 処理の loss 分岐直後 (transmit より前) の許可を onSackReceived で記録する
    const { sctp } = createMockSctp({ established: true });
    try {
      const t0 = await sendHeadWithThreeFollowers(sctp, { maxRetransmits: 0 });
      const allowanceBeforeTransmit: boolean[] = [];
      sctp.onSackReceived = async () => {
        allowanceBeforeTransmit.push(internalsOf(sctp).fastRecoveryTransmit);
      };

      // Act: 先頭だけ欠けた Gap SACK を 3 回受け、Fast Retransmit で先頭を破棄させる
      await reportHeadMissing(sctp, t0);

      // Assert: 3 回目で fast recovery に入るが、再送対象がないので loss 分岐は許可を立てない
      expect(internalsOf(sctp).fastRecoveryExit).toBeDefined();
      expect(allowanceBeforeTransmit).toEqual([false, false, false]);
      // Assert: transmit 後も許可は残らない
      expect(internalsOf(sctp).fastRecoveryTransmit).toBe(false);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("a Fast Retransmit allowance whose chunk expires before transmit does not outlive it", async () => {
    // Arrange: 寿命付きの先頭メッセージの後ろに信頼メッセージを 3 件送る (Date だけ fake)
    vi.useFakeTimers({ toFake: ["Date"] });
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      const t0 = await sendHeadWithThreeFollowers(sctp, {
        expiry: Date.now() + 1_000,
      });
      const allowanceBeforeTransmit: boolean[] = [];
      sctp.onSackReceived = async () => {
        allowanceBeforeTransmit.push(internalsOf(sctp).fastRecoveryTransmit);
        // SACK 処理 (再送マーク) と transmit の間で先頭の寿命を切らす
        if (allowanceBeforeTransmit.length === 3) vi.advanceTimersByTime(2_000);
      };
      const before = transport.send.mock.calls.length;

      // Act: 先頭だけ欠けた Gap SACK を 3 回受け、Fast Retransmit の再送マークを付けさせる
      await reportHeadMissing(sctp, t0);
      await settle();

      // Assert: SACK 処理では寿命内なので再送対象があり、許可が立つ
      expect(allowanceBeforeTransmit[2]).toBe(true);
      // Assert: transmit で寿命切れとして破棄され、再送されずに FORWARD-TSN が送られる
      expect(sentDataTsns(transport, before)).not.toContain(t0);
      expect(
        sentForwardTsns(transport, before).map((c) => c.cumulativeTsn),
      ).toContain(t0);
      // Assert: 使われなかった許可は残らない
      expect(internalsOf(sctp).fastRecoveryTransmit).toBe(false);
      expectFlightSizeInvariant(sctp);
    } finally {
      await disposeMockSctp(sctp);
      vi.useRealTimers();
    }
  });

  test("a Fast Retransmit allowance whose chunk is acked before transmit does not outlive it", async () => {
    // Arrange: 先頭の後ろに信頼メッセージを 3 件送り、以後の送信を保留する
    const { transport, hold, release } = createHoldableTransport();
    const sctp = SCTP.client(transport, 5000);
    sctp.setRemotePort(5001);
    const internal = internalsOf(sctp);
    internal.associationState = SCTP_STATE.ESTABLISHED;
    try {
      const t0 = await sendHeadWithThreeFollowers(sctp);
      hold();
      await sendMessage(sctp, 100);

      // Act: 送信の保留中に、先頭だけ欠けた Gap SACK を 3 回受ける
      for (const end of [2, 3, 4]) {
        void receiveSack(sctp, buildSack(tsnBefore(t0), [[2, end]]));
      }
      await settle();
      // Assert: 先頭が再送待ちになり、許可が立っている（再送はまだ出ていない）
      expect(internal.retransmitCount).toBe(1);
      expect(internal.fastRecoveryTransmit).toBe(true);

      // Act: 再送の前に先頭まで確認され、保留が解ける
      void receiveSack(sctp, buildSack(t0 + 3));
      release();
      await settle();

      // Assert: 使われなかった許可は残らない
      expect(internal.retransmitCount).toBe(0);
      expect(internal.fastRecoveryTransmit).toBe(false);
      expectFlightSizeInvariant(sctp);
    } finally {
      release();
      await sctp.stop();
    }
  });

  test("expiry and maxRetransmits are OR conditions", async () => {
    // Arrange: 寿命は十分長いが再送しない設定のチャンクを送信済みにする
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      const [tsn] = await sendMessage(sctp, 100, {
        expiry: Date.now() + 60_000,
        maxRetransmits: 0,
      });

      // Act: T3-rtx を発火させる
      const before = transport.send.mock.calls.length;
      await fireT3(sctp);

      // Assert: 寿命内でも再送回数の上限で破棄される
      expect(sentDataTsns(transport, before)).toEqual([]);
      expect(
        sentForwardTsns(transport, before).map((c) => c.cumulativeTsn),
      ).toEqual([tsn]);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  describe("over a lossy association", () => {
    let stop: (() => Promise<void>) | undefined;

    afterEach(async () => {
      await stop?.();
      stop = undefined;
    });

    test("{ ordered: false, maxRetransmits: 0 } drops a lost message and the next one is delivered", async () => {
      // Arrange: クライアントの DATA を破棄し、受信内容を記録する損失ペア
      const { pair, received } = await createDataLossPair();
      stop = pair.stop;
      const options = { ordered: false, maxRetransmits: 0 };

      // Act: 1 件目を送って失わせ、T3-rtx を超えて時間を進める
      await pair.client.send(0, 53, Buffer.from("lost"), options);
      await flushImmediates();
      const lost = recordedData(pair.recorder)[0]!;
      pair.recorder.dropData = false;
      await advancePastT3();

      // Assert: 1 件目は再送されず、FORWARD-TSN で受信側の累積 TSN が進む
      expect(recordedData(pair.recorder).map((c) => c.tsn)).toEqual([lost.tsn]);
      const forwardTsn = recordedForwardTsns(pair.recorder)[0];
      expect(forwardTsn?.cumulativeTsn).toBe(lost.tsn);
      expect(forwardTsn?.streams).toEqual([]);
      expect(internalsOf(pair.server).lastReceivedTsn).toBe(lost.tsn);
      expect(sentQueueOf(pair.client)).toHaveLength(0);

      // Act: 2 件目を送る
      await pair.client.send(0, 53, Buffer.from("next"), options);
      await flushImmediates();

      // Assert: 2 件目だけが届き、送信キューが空になる
      expect(received).toEqual(["next"]);
      expect(sentQueueOf(pair.client)).toHaveLength(0);
      expect(findFlightSizeViolation(pair.client)).toBeUndefined();
    });

    test.each([{ ordered: true }, { ordered: false }])(
      "abandons only the fragments of the maxRetransmits: 0 message between reliable ones (ordered: $ordered)",
      async ({ ordered }) => {
        // Arrange: クライアントの DATA を破棄し、受信内容を記録する損失ペア (断片化した B は "B" と記録)
        const { pair, received } = await createDataLossPair((data) =>
          data.length > 10 ? "B" : data.toString(),
        );
        stop = pair.stop;

        // Act: 信頼 A / 再送しない断片化 B / 信頼 C を送ってすべて失わせる
        await pair.client.send(0, 53, Buffer.from("A"), { ordered });
        await pair.client.send(0, 53, Buffer.alloc(3_000, 1), {
          ordered,
          maxRetransmits: 0,
        });
        await pair.client.send(0, 53, Buffer.from("C"), { ordered });
        await flushImmediates();
        const firstSent = recordedData(pair.recorder);
        const bTsns = firstSent
          .filter((c) => c.userData.length > 10)
          .map((c) => c.tsn);
        const bSsn = firstSent.find(
          (c) => c.userData.length > 10,
        )!.streamSeqNum;
        // Act: 損失を止め、T3-rtx を超えて時間を進める
        pair.recorder.dropData = false;
        await advancePastT3();

        // Assert: B の断片は再送されず、A と C だけが再送される
        const retransmitted = recordedData(pair.recorder).slice(
          firstSent.length,
        );
        expect(retransmitted.map((c) => c.userData.toString())).toEqual([
          "A",
          "C",
        ]);
        expect(bTsns.length).toBeGreaterThan(1);
        // Assert: B の最終断片までの FORWARD-TSN が送られ、ordered なら B の SSN が載る
        const forwardTsn: ForwardTsnChunk | undefined = recordedForwardTsns(
          pair.recorder,
        ).at(-1);
        expect(forwardTsn?.cumulativeTsn).toBe(bTsns.at(-1));
        expect(forwardTsn?.streams).toEqual(ordered ? [[0, bSsn]] : []);
        // Assert: 受信側は A と C を配送し、B は届かない
        expect(received.sort()).toEqual(["A", "C"]);
        const sentQueue: DataChunk[] = sentQueueOf(pair.client);
        expect(sentQueue).toHaveLength(0);
        expect(findFlightSizeViolation(pair.client)).toBeUndefined();
      },
    );
  });
});

describe("PR-SCTP is used only with a peer that announced it (RFC 3758 §3.3)", () => {
  /** Forward-TSN-Supported parameter and Supported Extensions parameter (RFC 3758 §3.1, RFC 5061 §4.2.7). */
  const FORWARD_TSN_SUPPORTED = 0xc000;
  const SUPPORTED_EXTENSIONS = 0x8008;

  test.each([
    { name: "no announcement", params: [], expected: false },
    {
      name: "Forward-TSN-Supported parameter",
      params: [[FORWARD_TSN_SUPPORTED, Buffer.alloc(0)]],
      expected: true,
    },
    {
      name: "FORWARD-TSN in Supported Extensions (pion/sctp)",
      params: [
        [
          SUPPORTED_EXTENSIONS,
          Buffer.from([ReConfigChunk.type, ForwardTsnChunk.type]),
        ],
      ],
      expected: true,
    },
    {
      name: "Supported Extensions without FORWARD-TSN",
      params: [[SUPPORTED_EXTENSIONS, Buffer.from([ReConfigChunk.type])]],
      expected: false,
    },
  ] as { name: string; params: [number, Buffer][]; expected: boolean }[])(
    "INIT_ACK with $name sets remotePartialReliability to $expected",
    async ({ params, expected }) => {
      // Arrange: INIT を送って COOKIE_WAIT にいる initiator
      const { transport } = createControlledTransport();
      const sctp = SCTP.client(transport, 5000);
      try {
        await sctp.start(5001);
        // Assert (前提): 相手の通知を受けるまでは PR-SCTP を使わない
        expect(sctp.remotePartialReliability).toBe(false);

        // Act: 指定のパラメータ付きの INIT_ACK を受ける
        await receiveInitAck(sctp, params);

        // Assert: 通知があるときだけ PR-SCTP を使う
        expect(sctp.remotePartialReliability).toBe(expected);
      } finally {
        await sctp.stop();
      }
    },
  );

  test("a restarted peer whose INIT no longer announces PR-SCTP turns PR-SCTP off", async () => {
    // Arrange: PR-SCTP を通知した INIT_ACK を受けた initiator
    const { transport } = createControlledTransport();
    const sctp = SCTP.client(transport, 5000);
    try {
      await sctp.start(5001);
      await receiveInitAck(sctp, [[FORWARD_TSN_SUPPORTED, Buffer.alloc(0)]]);
      // Assert (前提): 最初の association では PR-SCTP を使う
      expect(sctp.remotePartialReliability).toBe(true);

      // Act: 別の initiate tag (相手の restart) で、PR-SCTP の通知がない INIT を受ける
      await receiveInitTagged(sctp, 0, { initiateTag: 0x9999 });

      // Assert: 以前の通知を引き継がず、PR-SCTP を使わない
      expect(sctp.remotePartialReliability).toBe(false);
    } finally {
      await sctp.stop();
    }
  });

  test("a FORWARD-TSN built before the peer stopped announcing PR-SCTP is not sent", async () => {
    // Arrange: PR-SCTP を通知した相手に maxRetransmits: 0 のメッセージを T3 で破棄し、FORWARD-TSN を作らせる
    const { sctp, transport } = createMockSctp({ established: true });
    try {
      await sendMessage(sctp, 100, { maxRetransmits: 0 });
      await fireT3(sctp);
      // Assert (前提): PR-SCTP が有効な間は FORWARD-TSN が送られる
      expect(sentForwardTsns(transport).length).toBeGreaterThan(0);
      // 相手が restart で PR-SCTP を通知しなくなった状態にする
      sctp.remotePartialReliability = false;
      const before = transport.send.mock.calls.length;

      // Act: T3-rtx を発火させる (未確認の FORWARD-TSN を再送しようとする)
      await fireT3(sctp);

      // Assert: PR-SCTP を通知していない相手には FORWARD-TSN を送らない
      expect(sentForwardTsns(transport, before)).toEqual([]);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("a message queued with a lifetime before the handshake is abandoned once the peer announces PR-SCTP", async () => {
    // Arrange: ハンドシェイク前 (COOKIE_WAIT) に送信待ちの寿命付きメッセージを作り、PR-SCTP 未通知のまま寿命を過ぎさせる
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const { transport } = createControlledTransport();
    const sctp = SCTP.client(transport, 5000);
    try {
      await sctp.start(5001);
      // 受信ウィンドウ 0 として、メッセージを送信待ちに留める
      internalsOf(sctp).peerAdvertisedRwnd = 0;
      let result: SctpSendResult | undefined;
      void sctp
        .send(0, 51, Buffer.alloc(100, 1), { expiry: Date.now() + 100 })
        .then((r) => {
          result = r;
        });
      await vi.advanceTimersByTimeAsync(200);
      // Assert (前提): PR-SCTP の通知前なので寿命では破棄されていない
      expect(result).toBeUndefined();

      // Act: PR-SCTP を通知する INIT_ACK を受け、寿命タイマーを動かす
      await receiveInitAck(sctp, [[FORWARD_TSN_SUPPORTED, Buffer.alloc(0)]]);
      await vi.advanceTimersByTimeAsync(0);

      // Assert: 通知を受けた時点で寿命切れのメッセージは破棄され、send() は abandoned で解決する
      expect(result).toBe(SctpSendResult.abandoned);
    } finally {
      await sctp.stop();
      vi.useRealTimers();
    }
  });

  test("two werift endpoints announce PR-SCTP to each other", async () => {
    // Act: werift 同士でハンドシェイクする
    const pair = await createConnectedSctpPair();
    try {
      // Assert: 両端とも相手の PR-SCTP 通知を受けている
      expect(pair.client.remotePartialReliability).toBe(true);
      expect(pair.server.remotePartialReliability).toBe(true);
    } finally {
      await pair.stop();
    }
  });

  test("a peer that did not announce PR-SCTP gets maxRetransmits: 0 messages reliably and no FORWARD-TSN", async () => {
    // Arrange: PR-SCTP を通知しなかった相手との association で、再送しない設定と寿命切れのメッセージを送信済みにする
    const { sctp, transport } = createMockSctp({ established: true });
    sctp.remotePartialReliability = false;
    try {
      const [zero] = await sendMessage(sctp, 100, { maxRetransmits: 0 });
      const [expired] = await sendMessage(sctp, 100, {
        expiry: Date.now() - 1,
      });
      const before = transport.send.mock.calls.length;

      // Act: T3-rtx を発火させる
      await fireT3(sctp);

      // Assert: どちらも破棄されずに再送され、FORWARD-TSN は送られない
      expect(sentDataTsns(transport, before)).toEqual([zero, expired]);
      expect(sentForwardTsns(transport)).toEqual([]);
      expect(sentQueueOf(sctp).some((c) => c.abandoned)).toBe(false);
      expectFlightSizeInvariant(sctp);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("a message waiting for the window past its expiry is kept, without spinning the expiry timer", async () => {
    // Arrange: PR-SCTP を通知しなかった相手が受信ウィンドウ 0 を通知し、寿命付きメッセージが送信待ちに残る
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const { sctp } = createZeroWindowMockSctp();
    sctp.remotePartialReliability = false;
    try {
      let result: unknown;
      void sctp
        .send(0, 51, Buffer.alloc(100, 1), { expiry: Date.now() + 100 })
        .then((r) => {
          result = r;
        });
      await settle();

      // Act: 寿命を過ぎるまで時間を進める (期限切れのタイマーが張り直され続けると fake timer が上限で失敗する)
      await vi.advanceTimersByTimeAsync(1_000);

      // Assert: メッセージは破棄されず送信待ちのまま残り、send() も未解決
      expect(outboundQueueOf(sctp).length).toBe(1);
      expect(outboundQueueOf(sctp).peek()?.abandoned).toBe(false);
      expect(result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await disposeMockSctp(sctp);
      vi.useRealTimers();
    }
  });
});
