import { vi } from "vitest";

import { DEFAULT_SCTP_MTU, maxPayloadSizeForMtu, SCTP_STATE } from "../src";
import { DataChunk, parsePacket, ReconfigChunk, SackChunk } from "../src/chunk";
import { reconfigResult } from "../src/param";
import {
  createAssociationPair,
  createConnectedSctpPair,
  createDataChunk,
  createEstablishedMockSctp,
  createForwardTsnChunk,
  createReconfigResponseChunk,
  createResetRequestChunk,
  createSackChunk,
  dropDataPacketsAt,
  dropReconfigSuccessResponses,
  internalsOf,
  recordSctpEvents,
} from "./utils";

const performed = (request: { requestSequence: number }) =>
  createReconfigResponseChunk(
    request.requestSequence,
    reconfigResult.ReconfigResultSuccessPerformed,
  );

describe("incoming stream reset (RFC 6525 deferred reset)", () => {
  const mocks: ReturnType<typeof createEstablishedMockSctp>[] = [];
  const setup = (options?: Parameters<typeof createEstablishedMockSctp>[0]) => {
    const mock = createEstablishedMockSctp(options);
    mocks.push(mock);
    return mock;
  };
  afterEach(async () => {
    await Promise.all(mocks.splice(0).map((m) => m.sctp.stop()));
  });

  test("最後のフラグメントより先に reset が届くと保留し、メッセージ配信後に reset する", async () => {
    // Arrange
    const { inject, events, responses, resetRequests, internal } = setup();
    internal.outboundStreamSeq.set(1, 1);
    await inject(
      createDataChunk({ tsn: 101, data: "a", fragment: "first" }),
      createDataChunk({ tsn: 102, data: "b", fragment: "middle" }),
    );

    // Act: 欠けている TSN 103 を lastTsn に持つ reset request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 103,
        streams: [1],
      }),
    );

    // Assert: In progress を返し、reset もメッセージ配信もまだ起きない
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
    ]);
    expect(events).toEqual([]);
    expect(resetRequests()).toEqual([]);

    // Act: 欠けていた最後のフラグメントが再送で届く
    await inject(createDataChunk({ tsn: 103, data: "c", fragment: "last" }));

    // Assert: 保留解除時に Success - Performed が自発的に送られる
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);

    // Assert: 完全なメッセージが配信されてから reset が発火し、逆方向の reset も送られる
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "abc" },
      { type: "reset", streamIds: [1] },
    ]);
    expect(resetRequests().map((r) => r.streams)).toEqual([[1]]);
    expect(internal.inboundStreams.get(1)).toBeUndefined();
  });

  test("lastTsn までの DATA が揃っていればすぐに reset する", async () => {
    // Arrange
    const { inject, events, responses } = setup();
    await inject(createDataChunk({ tsn: 101, data: "a" }));

    // Act: 受信済みの TSN を lastTsn に持つ reset request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 101,
        streams: [1],
      }),
    );

    // Assert: Success - Performed を返し、すぐに reset が発火する
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "a" },
      { type: "reset", streamIds: [1] },
    ]);
  });

  test("1 つの request に複数 stream が含まれていても境界到達時にまとめて reset する", async () => {
    // Arrange
    const { inject, events, responses } = setup();
    await inject(
      createDataChunk({ tsn: 101, streamId: 1, data: "s1" }),
      createDataChunk({
        tsn: 103,
        streamId: 2,
        data: "s2-b",
        fragment: "last",
      }),
    );

    // Act: stream 2 の TSN 102 が欠けたまま 2 stream の reset request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 103,
        streams: [1, 2],
      }),
    );

    // Assert: 保留され、stream 1 の配信済みメッセージだけが見える
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
    ]);
    expect(events).toEqual([{ type: "message", streamId: 1, data: "s1" }]);

    // Act: 欠けていた stream 2 のフラグメントが届く
    await inject(
      createDataChunk({
        tsn: 102,
        streamId: 2,
        data: "s2-a/",
        fragment: "first",
      }),
    );

    // Assert: stream 2 のメッセージ配信後に両 stream が 1 回で reset される
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "s1" },
      { type: "message", streamId: 2, data: "s2-a/s2-b" },
      { type: "reset", streamIds: [1, 2] },
    ]);
  });

  test("TSN が 0xffffffff をまたいでも境界を正しく判定する", async () => {
    // Arrange
    const { inject, events, responses } = setup({
      lastReceivedTsn: 0xfffffffd,
    });
    await inject(
      createDataChunk({ tsn: 0xfffffffe, data: "a", fragment: "first" }),
      createDataChunk({ tsn: 0, data: "c", fragment: "last" }),
    );

    // Act: wrap 後の TSN 0 を lastTsn に持つ reset request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 0,
        streams: [1],
      }),
    );

    // Assert: 0xffffffff が欠けているので保留する
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
    ]);
    expect(events).toEqual([]);

    // Act: 欠けていた 0xffffffff が届く
    await inject(
      createDataChunk({ tsn: 0xffffffff, data: "b", fragment: "middle" }),
    );

    // Assert: wrap をまたいだメッセージが配信されてから reset される
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "abc" },
      { type: "reset", streamIds: [1] },
    ]);
  });

  test("FORWARD-TSN で境界を越えたときも保留中の reset を実行する", async () => {
    // Arrange
    const { inject, events, responses, internal } = setup();
    await inject(createDataChunk({ tsn: 101, ssn: 0, data: "kept" }));
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 102,
        streams: [1],
      }),
    );

    // Act: 相手が TSN 102 (SSN 1) を破棄し FORWARD-TSN を送ってくる
    await inject(createForwardTsnChunk(102, [[1, 1]]));

    // Assert: 保留が解消されて reset が発火し、Success - Performed が送られる
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "kept" },
      { type: "reset", streamIds: [1] },
    ]);
    expect(internal.deferredReset).toBeUndefined();
  });

  test("保留中に届いた lastTsn より後の DATA は reset 後の stream として扱う", async () => {
    // Arrange
    const { inject, events } = setup();
    await inject(createDataChunk({ tsn: 101, ssn: 0, data: "old-0" }));
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 102,
        streams: [1],
      }),
    );

    // Act: reset 後の stream の最初のメッセージ (SSN 0) が先に届く
    await inject(createDataChunk({ tsn: 103, ssn: 0, data: "new-0" }));

    // Assert: 新しい stream のメッセージは配信されない
    expect(events).toEqual([{ type: "message", streamId: 1, data: "old-0" }]);

    // Act: 境界までの最後のメッセージ (SSN 1) が届く
    await inject(createDataChunk({ tsn: 102, ssn: 1, data: "old-1" }));

    // Assert: 古い stream の配信、reset、新しい stream (SSN 0) の配信の順になる
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "old-0" },
      { type: "message", streamId: 1, data: "old-1" },
      { type: "reset", streamIds: [1] },
      { type: "message", streamId: 1, data: "new-0" },
    ]);
  });

  test("同じ seq の再送は保留中なら In progress、実行後なら Success - Performed を返し状態は二重に変わらない", async () => {
    // Arrange
    const { inject, events, responses, resetRequests, internal } = setup();
    internal.outboundStreamSeq.set(1, 1);
    const request = () =>
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 101,
        streams: [1],
      });
    await inject(request());

    // Act: 保留中に同じ request が再送される
    await inject(request());

    // Assert: どちらも In progress で、reset はまだ起きない
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.InProgress,
    ]);
    expect(events).toEqual([]);

    // Act: 境界の DATA が届いたあと、同じ request がさらに再送される
    await inject(createDataChunk({ tsn: 101, data: "a" }));
    await inject(request());
    await inject(request());

    // Assert: 保留解除時と実行後の再送は Success - Performed で、reset と逆方向の reset は 1 回だけ
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.InProgress,
      reconfigResult.ReconfigResultSuccessPerformed,
      reconfigResult.ReconfigResultSuccessPerformed,
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "a" },
      { type: "reset", streamIds: [1] },
    ]);
    expect(resetRequests()).toHaveLength(1);
    expect(internal.reconfigResponseSeq).toBe(1001);
  });

  test("不正な seq には Bad Sequence Number を返し何もしない", async () => {
    // Arrange
    const { inject, events, responses, internal } = setup();

    // Act: 期待値 1001 ではない seq の request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1005,
        lastTsn: 100,
        streams: [1],
      }),
    );

    // Assert: Bad Sequence Number を返し、reset も保留もしない
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.BadSequenceNumber,
    ]);
    expect(events).toEqual([]);
    expect(internal.deferredReset).toBeUndefined();
    expect(internal.reconfigResponseSeq).toBe(1000);

    // Act: 保留中に別の seq の request を受け取る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 101,
        streams: [1],
      }),
    );
    await inject(
      createResetRequestChunk({
        requestSequence: 1003,
        lastTsn: 101,
        streams: [2],
      }),
    );

    // Assert: 保留中の request はそのままで、別の seq には Bad Sequence Number を返す
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.BadSequenceNumber,
      reconfigResult.InProgress,
      reconfigResult.BadSequenceNumber,
    ]);
    expect(internal.deferredReset.request.requestSequence).toBe(1001);
  });

  test("FORWARD-TSN は保留中の lastTsn より後の受信済み DATA を破棄しない", async () => {
    // Arrange: 境界 TSN 102 が欠けたまま、reset 後の stream の DATA 103 を保留する
    const { inject, events, responses } = setup();
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 102,
        streams: [1],
      }),
    );
    await inject(createDataChunk({ tsn: 103, ssn: 0, data: "new-0" }));

    // Act: 相手が TSN 102 を破棄する FORWARD-TSN を送ってくる
    await inject(createForwardTsnChunk(102));

    // Assert: reset が実行され、受信済みの DATA 103 は新しい stream で配信される
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);
    expect(events).toEqual([
      { type: "reset", streamIds: [1] },
      { type: "message", streamId: 1, data: "new-0" },
    ]);
  });

  test("stream list が空の request は全 stream を reset し、保留中の全 stream の新 DATA も退避する", async () => {
    // Arrange: stream 1 と 2 にメッセージがあり、境界 TSN 103 が欠けている
    const { inject, events, responses } = setup();
    await inject(
      createDataChunk({ tsn: 101, streamId: 1, data: "s1" }),
      createDataChunk({ tsn: 102, streamId: 2, data: "s2" }),
    );
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 103,
        streams: [],
      }),
    );

    // Act: reset 後の stream 3 の DATA と、境界の DATA が届く
    await inject(createDataChunk({ tsn: 104, streamId: 3, data: "new-3" }));
    await inject(
      createDataChunk({ tsn: 103, streamId: 1, ssn: 1, data: "s1b" }),
    );

    // Assert: 既存の全 stream が reset され、stream 3 の新 DATA は reset 後に配信される
    expect(responses().map((r) => r.result)).toEqual([
      reconfigResult.InProgress,
      reconfigResult.ReconfigResultSuccessPerformed,
    ]);
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "s1" },
      { type: "message", streamId: 2, data: "s2" },
      { type: "message", streamId: 1, data: "s1b" },
      { type: "reset", streamIds: [1, 2] },
      { type: "message", streamId: 3, data: "new-3" },
    ]);
  });

  test("stop で保留状態と退避した DATA を破棄する", async () => {
    // Arrange
    const { sctp, inject, internal } = setup();
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 101,
        streams: [1],
      }),
    );
    await inject(createDataChunk({ tsn: 102, data: "new" }));

    // Act: association を止める
    await sctp.stop();

    // Assert: 保留状態が残らない
    expect(internal.deferredReset).toBeUndefined();
  });
});

describe("outgoing stream reset answered with In progress", () => {
  test("In progress は失敗扱いにせず request を残して再送を続ける", async () => {
    // Arrange
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("not acknowledged"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const request = sctp.reconfigRequest!;
    internal.timerReconfigFailures = 5;

    // Act: 受信確認でタイマーが止まった後に、相手が In progress を返す
    internal.timerReconfigCancel();
    internal.timerReconfigFailures = 5;
    await inject(
      createReconfigResponseChunk(
        request.requestSequence,
        reconfigResult.InProgress,
      ),
    );

    // Assert: request は残り、失敗回数はリセットされ、association は閉じない
    expect(sctp.reconfigRequest).toBe(request);
    expect(internal.timerReconfigFailures).toBe(0);
    expect(internal.timerReconfigAt).toBeDefined();
    expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);

    // Act: 再送した request に Success - Performed が返る
    await inject(
      createReconfigResponseChunk(
        request.requestSequence,
        reconfigResult.ReconfigResultSuccessPerformed,
      ),
    );

    // Assert: reset が完了する
    expect(sctp.reconfigRequest).toBeUndefined();
    expect(resetRequests()).toHaveLength(1);

    await sctp.stop();
  });

  test("In progress ends the association only when the peer has all DATA or stops answering", async () => {
    // Arrange: DATA が未確認のまま、リセットの応答を待つ association
    const { sctp, inject, internal } = createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("not acknowledged"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const inProgress = () =>
      inject(
        createReconfigResponseChunk(
          sctp.reconfigRequest!.requestSequence,
          reconfigResult.InProgress,
        ),
      );

    // Act: 要求のたびに In progress が返る
    for (let i = 0; i < 30; i++) {
      await inProgress();
      internal.timerReconfigExpired();
    }

    // Assert: 相手は DATA を待っているので、失敗には数えない
    expect(internal.timerReconfigFailures).toBe(0);
    expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);

    // Act: 相手が黙る
    for (let i = 0; i < 10; i++) internal.timerReconfigExpired();

    // Assert: 上限までは続ける
    expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);

    // Act / Assert: 上限を超えると閉じる
    internal.timerReconfigExpired();
    expect(sctp.associationState).toBe(SCTP_STATE.CLOSED);
  });

  test("a peer that has all DATA but never performs the reset ends the association", async () => {
    // Arrange: DATA は確認済みで、リセットの応答を待つ間に 1 件送る
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const held = sctp.send(1, 51, Buffer.from("held"));

    // Act: どの要求にも In progress が返る
    for (
      let i = 0;
      i < 50 && sctp.associationState !== SCTP_STATE.CLOSED;
      i++
    ) {
      await inject(
        createReconfigResponseChunk(
          sctp.reconfigRequest!.requestSequence,
          reconfigResult.InProgress,
        ),
      );
      internal.timerReconfigExpired();
    }

    // Assert: 送信の結果が返る
    expect(sctp.associationState).toBe(SCTP_STATE.CLOSED);
    expect(await held).toBe("discarded");
  });

  test("a deferred reset is asked for under a new number when the peer has its DATA and still says In progress (dcsctp)", async () => {
    // Arrange: リセット直前の DATA が届かず、相手が保留にした
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("lost"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const first = sctp.reconfigRequest!;
    const held = sctp.send(1, 51, Buffer.from("held"), { ordered: false });
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.InProgress,
      ),
    );

    // Act: タイマーが満了して再送し、それにも In progress が返る
    internal.timerReconfigExpired();
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.InProgress,
      ),
    );

    // Assert: DATA が届くまでは、同じ番号で再送する
    expect(resetRequests()).toHaveLength(2);
    expect(resetRequests()[1].requestSequence).toBe(first.requestSequence);

    // Act: 再送された DATA が確認される
    await inject(createSackChunk(first.lastTsn));

    // Assert: 同じ番号ですぐに尋ねる（実行済みの相手に、2 回リセットさせない）
    expect(resetRequests()).toHaveLength(3);
    expect(resetRequests()[2].requestSequence).toBe(first.requestSequence);

    // Act: DATA が揃っているのに、また In progress が返る
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.InProgress,
      ),
    );

    // Assert: 次の番号と同じ境界で要求し直す。完了とはみなさない
    const second = sctp.reconfigRequest!;
    expect(resetRequests()).toHaveLength(4);
    expect(resetRequests()[3]).toMatchObject({
      requestSequence: first.requestSequence + 1,
      lastTsn: first.lastTsn,
      streams: [1],
    });
    expect(internal.heldMessages).toHaveLength(1);

    // Act: 新しい番号に Success - Performed が返る
    await inject(performed(second));

    // Assert: 保留していたメッセージが出る
    expect(await held).toBe("sent");
    expect(sctp.isOutgoingResetPending(1)).toBe(false);
    await sctp.stop();
  });

  test("a late In progress that the SACK and the retransmitted request overtook does not reset the peer twice", () => {
    // Arrange: 接続済みの 2 つの association で、リセット直前の DATA だけが失われる
    const { clock, client, server, drain, receive, carry, connect } =
      createAssociationPair();
    connect();
    const { association } = client;
    association.send(1, 51, Buffer.from("lost"), undefined, undefined, true);
    drain(client);
    client.packets.length = 0;
    association.resetStreams([1]);
    drain(client);
    const typesOf = (packet: Buffer) =>
      parsePacket(packet)[3].map((chunk) => chunk.type);
    const take = (from: typeof client, type: number) => {
      const at = from.packets.findIndex((p) => typesOf(p).includes(type));
      expect(at).toBeGreaterThanOrEqual(0);
      return from.packets.splice(at, 1)[0];
    };
    receive(server, take(client, ReconfigChunk.type));
    receive(client, take(server, ReconfigChunk.type));

    // Arrange: 要求と DATA が再送され、要求には In progress が返る（遅れて届く）
    clock.now = association.nextTimeoutAt!;
    association.handleTimeout();
    drain(client);
    receive(server, take(client, ReconfigChunk.type));
    const late = take(server, ReconfigChunk.type);

    // Arrange: DATA が届き、相手はリセットして Success - Performed と SACK を送る
    receive(server, take(client, DataChunk.type));
    server.association.handleTimeout();
    drain(server);
    const performed = take(server, ReconfigChunk.type);
    const sack = take(server, SackChunk.type);

    // Act: SACK、遅れた In progress、Success - Performed の順に届く
    receive(client, sack);
    receive(client, late);
    carry();
    receive(client, performed);
    carry();

    // Assert: リセットは両側に 1 回ずつだけ通知される
    const resets = (end: typeof client, direction: string) =>
      end.events.filter(
        (e) => e.type === "streamsReset" && e.direction === direction,
      );
    expect(resets(server, "incoming")).toHaveLength(1);
    expect(resets(client, "outgoing")).toHaveLength(1);
    expect(association.isOutgoingResetPending(1)).toBe(false);
  });

  test("lost answers do not keep a deferred reset from being asked for under a new number (dcsctp)", async () => {
    // Arrange: DATA が届く前に 4 回要求したが、In progress は 1 つも届いていない
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("lost"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const first = sctp.reconfigRequest!;
    for (let i = 0; i < 3; i++) internal.timerReconfigExpired();
    internal.reconfigRequestDeferred = true;
    await inject(createSackChunk(first.lastTsn));
    const asked = resetRequests().length;

    // Act: DATA が揃った後の要求のたびに、In progress が返る
    let answers = 0;
    while (sctp.reconfigRequest!.requestSequence === first.requestSequence) {
      expect(answers++).toBeLessThan(10);
      await inject(
        createReconfigResponseChunk(
          first.requestSequence,
          reconfigResult.InProgress,
        ),
      );
    }

    // Assert: 失われたかもしれない 4 つを数え終えると、タイマーを待たずに次の番号になる
    expect(answers).toBe(5);
    expect(resetRequests()).toHaveLength(asked + 5);
    await sctp.stop();
  });

  test("an In progress overtaken by the SACK does not change the number", async () => {
    // Arrange: 境界までの DATA が確認された後に、最初の要求への In progress が届く
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("a"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const first = sctp.reconfigRequest!;
    await inject(createSackChunk(first.lastTsn));
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.InProgress,
      ),
    );

    // Act: タイマーが満了する
    internal.timerReconfigExpired();

    // Assert: 相手はもう実行しているかもしれないので、同じ番号で尋ねる
    expect(resetRequests()).toHaveLength(2);
    expect(resetRequests()[1].requestSequence).toBe(first.requestSequence);
    await sctp.stop();
  });

  test("a peer that only says In progress gets one new number per timeout", async () => {
    // Arrange: DATA を待つ理由のない要求
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const inProgress = () =>
      inject(
        createReconfigResponseChunk(
          sctp.reconfigRequest!.requestSequence,
          reconfigResult.InProgress,
        ),
      );

    // Act: In progress が続けて返る
    for (let i = 0; i < 5; i++) await inProgress();

    // Assert: 番号を変えるのは 1 回だけで、往復ごとには送り合わない
    expect(resetRequests()).toHaveLength(2);

    // Act / Assert: 満了して再送し、それにも In progress が返ると、次の番号になる
    internal.timerReconfigExpired();
    await inProgress();
    expect(resetRequests()).toHaveLength(4);
    await sctp.stop();
  });

  test("a retransmitted reset answered with nothing to do completes (dcsctp m104)", async () => {
    // Arrange: 成功の応答が失われ、要求が再送された
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const held = sctp.send(1, 51, Buffer.from("held"));
    internal.timerReconfigExpired();

    // Act: 結果 0 が返る
    await inject(
      createReconfigResponseChunk(
        sctp.reconfigRequest!.requestSequence,
        reconfigResult.SuccessNothingToDo,
      ),
    );

    // Assert: リセットが完了し、保留していたメッセージが出る
    expect(sctp.reconfigRequest).toBeUndefined();
    expect(await held).toBe("sent");
    await sctp.stop();
  });

  test("nothing to do before the DATA arrived is not a completed reset (dcsctp m104)", async () => {
    // Arrange: リセット直前の DATA が確認されていない
    const { sctp, inject, internal } = createEstablishedMockSctp();
    await sctp.send(1, 51, Buffer.from("lost"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const first = sctp.reconfigRequest!;

    // Act: 保留にした相手が、再送に結果 0 を返す
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.SuccessNothingToDo,
      ),
    );

    // Assert: 完了とせず、再送する DATA の SSN と順序を保つ
    expect(sctp.reconfigRequest).toBe(first);
    expect(internal.sentQueue.peek().flags & 0x04).toBe(0);

    // Act / Assert: DATA が確認された後の再送への結果 0 で、完了する
    await inject(createSackChunk(first.lastTsn));
    await inject(
      createReconfigResponseChunk(
        first.requestSequence,
        reconfigResult.SuccessNothingToDo,
      ),
    );
    expect(sctp.reconfigRequest).toBeUndefined();
    await sctp.stop();
  });

  test("a deferred request made again under the next number replaces the old one (dcsctp)", async () => {
    // Arrange: DATA を待って保留にした、相手のリセット
    const { sctp, inject, events, responses, internal } =
      createEstablishedMockSctp();
    const request = (requestSequence: number, streams = [1]) =>
      createResetRequestChunk({ requestSequence, lastTsn: 101, streams });
    await inject(request(1001));

    // Act: DATA より先に、次の番号で要求し直される
    await inject(request(1002));

    // Assert: 失敗にせず、保留を続ける
    expect(responses().map((r) => [r.responseSequence, r.result])).toEqual([
      [1001, reconfigResult.InProgress],
      [1002, reconfigResult.InProgress],
    ]);
    expect(events).toEqual([]);

    // Act: 前の番号の重複、待っていた DATA、新しい番号の再送が届く
    await inject(request(1001));
    await inject(createDataChunk({ tsn: 101, data: "a" }));
    await inject(request(1002));

    // Assert: リセットは 1 回だけで、新しい番号に成功を返す
    expect(
      responses()
        .slice(2)
        .map((r) => [r.responseSequence, r.result]),
    ).toEqual([
      [1001, reconfigResult.InProgress],
      [1002, reconfigResult.ReconfigResultSuccessPerformed],
      [1002, reconfigResult.ReconfigResultSuccessPerformed],
    ]);
    expect(events).toEqual([
      { type: "message", streamId: 1, data: "a" },
      { type: "reset", streamIds: [1] },
    ]);
    expect(internal.reconfigResponseSeq).toBe(1002);
    await sctp.stop();
  });

  test("a replaced request with other streams resets the streams of both", async () => {
    // Arrange: 保留中のリセット
    const { sctp, inject, events } = createEstablishedMockSctp();
    const request = (
      requestSequence: number,
      lastTsn: number,
      streams: number[],
    ) => createResetRequestChunk({ requestSequence, lastTsn, streams });
    await inject(request(1001, 101, [1]));

    // Act: 次の番号で別の stream と後の境界が来て、DATA が順に届く
    await inject(request(1002, 102, [2]));
    await inject(createDataChunk({ tsn: 101, data: "a" }));
    expect(events).toHaveLength(1);
    await inject(createDataChunk({ tsn: 102, data: "b" }));

    // Assert: 後の境界で、両方がリセットされる
    expect(events.at(-1)).toEqual({ type: "reset", streamIds: [1, 2] });
    await sctp.stop();
  });
});

describe("incoming reset request acknowledging our outstanding request", () => {
  test("responseSequence が自分の request と一致しても成功応答までは完了にせず、失敗扱いせずに再送を続ける", async () => {
    // Arrange: 自分の reset request が未応答のまま残っている
    const { sctp, inject, internal } = createEstablishedMockSctp();
    internal.outboundStreamSeq.set(1, 1);
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const request = sctp.reconfigRequest!;
    expect(internal.timerReconfigAt).toBeDefined();

    // Act: 相手が自分の request を受信済みとして responseSequence に載せた request を送る
    await inject(
      createResetRequestChunk({
        requestSequence: 1001,
        lastTsn: 100,
        streams: [2],
        responseSequence: request.requestSequence,
      }),
    );

    // Assert: request と stream の状態は維持され、応答の損失に備えて再送タイマーは動き続ける
    expect(internal.timerReconfigAt).toBeDefined();
    expect(internal.reconfigRequestInProgress).toBe(true);
    expect(sctp.reconfigRequest).toBe(request);
    expect(internal.outboundStreamSeq.get(1)).toBe(1);

    // Act: 相手から成功応答が届く
    await inject(
      createReconfigResponseChunk(
        request.requestSequence,
        reconfigResult.ReconfigResultSuccessPerformed,
      ),
    );

    // Assert: ここで reset が完了する
    expect(sctp.reconfigRequest).toBeUndefined();
    expect(internal.outboundStreamSeq.get(1)).toBeUndefined();

    await sctp.stop();
  });
});

describe("lost Success response to our outstanding reset request", () => {
  test("成功応答が失われ逆方向の request だけが届いても、再送で reset を完了し後続の reset も完了する", async () => {
    // Arrange: server が client の request に返す最初の成功応答を落とすペア。両端とも stream 1 / 2 で送信済み
    const pair = await createConnectedSctpPair({
      dropServer: dropReconfigSuccessResponses(1),
    });
    const serverEvents = recordSctpEvents(pair.server);
    try {
      for (const streamId of [1, 2]) {
        await pair.client.send(streamId, 51, Buffer.from("c"));
        await pair.server.send(streamId, 51, Buffer.from("s"));
      }
      const resetOnServer = (streamId: number) =>
        serverEvents.some(
          (e) => e.type === "reset" && e.streamIds.includes(streamId),
        );

      // Act: client が stream 1 を reset する (server の成功応答は失われ、逆方向の request だけが届く)
      pair.client.reconfigQueue.push(1);
      await pair.client.transmitReconfigRequest();

      // Assert: client は request の再送で成功応答を受け直し、stream 1 の reset を完了する
      await vi.waitFor(
        () => {
          expect(pair.transports.server.droppedPackets).toBe(1);
          expect(pair.client.reconfigRequest).toBeUndefined();
          expect(pair.server.reconfigRequest).toBeUndefined();
        },
        { timeout: 20_000, interval: 50 },
      );
      expect(resetOnServer(1)).toBe(true);

      // Act: 続けて client が stream 2 を reset する
      pair.client.reconfigQueue.push(2);
      await pair.client.transmitReconfigRequest();

      // Assert: 残った request に塞がれず、後続の reset も両方向で完了する
      await vi.waitFor(
        () => {
          expect(resetOnServer(2)).toBe(true);
          expect(pair.client.reconfigRequest).toBeUndefined();
          expect(pair.server.reconfigRequest).toBeUndefined();
        },
        { timeout: 20_000, interval: 50 },
      );
      expect(pair.client.associationState).toBe(SCTP_STATE.ESTABLISHED);
      expect(pair.server.associationState).toBe(SCTP_STATE.ESTABLISHED);
    } finally {
      await pair.stop();
    }
  }, 45_000);
});

describe("stream reset overtaking a retransmitted DATA chunk", () => {
  test("最後のフラグメントが落ちても 64 KiB のメッセージが届いてから両方向の reset が完了する", async () => {
    // Arrange
    const size = 64 * 1024;
    const fragments = Math.ceil(size / maxPayloadSizeForMtu(DEFAULT_SCTP_MTU));
    // client の DATA パケット 0 は "hello"、1..fragments が 64 KiB のメッセージ
    const pair = await createConnectedSctpPair({
      dropClient: dropDataPacketsAt([fragments]),
    });
    const serverEvents = recordSctpEvents(pair.server);
    const clientEvents = recordSctpEvents(pair.client);
    try {
      await pair.client.send(1, 51, Buffer.from("hello"));
      await pair.server.send(1, 51, Buffer.from("hi"));
      const message = Buffer.alloc(size, 7);

      // Act: 最後のフラグメントが落ちた直後に client が stream 1 を reset する
      await pair.client.send(1, 53, message);
      pair.client.reconfigQueue.push(1);
      await pair.client.transmitReconfigRequest();

      // Assert: T3 再送後にメッセージが届き、その後で両方向の reset が完了する
      await vi.waitFor(
        () => {
          expect(pair.client.reconfigRequest).toBeUndefined();
          expect(pair.server.reconfigRequest).toBeUndefined();
          expect(
            serverEvents.filter((e) => e.type === "reset"),
          ).not.toHaveLength(0);
        },
        { timeout: 20_000, interval: 50 },
      );
      expect(pair.transports.client.droppedPackets).toBe(1);
      // 両端とも stream 1 で送信済みなので reset は複数回届きうるが、すべてメッセージの後
      const serverLog = serverEvents.map((e) =>
        e.type === "message" ? `message:${e.data.length}` : "reset",
      );
      expect(serverLog.slice(0, 3)).toEqual([
        "message:5",
        `message:${size}`,
        "reset",
      ]);
      expect(serverLog.slice(3).every((e) => e === "reset")).toBe(true);
      expect(clientEvents.some((e) => e.type === "reset")).toBe(true);
      expect(pair.client.associationState).toBe(SCTP_STATE.ESTABLISHED);
      expect(pair.server.associationState).toBe(SCTP_STATE.ESTABLISHED);
    } finally {
      await pair.stop();
    }
  }, 30_000);
});

describe("send() on a stream whose reset waits for its answer (RFC 6525 section 5.1.2)", () => {
  const isSettled = async (sending: Promise<unknown>) => {
    await new Promise((resolve) => setImmediate(resolve));
    return Promise.race([sending.then(() => true), Promise.resolve(false)]);
  };

  test.each([
    ["ordered", { ordered: true }],
    ["unordered", { ordered: false }],
  ])(
    "messages sent while a reset waits for its answer arrive after it, in order (%s)",
    async (_name, options) => {
      // Arrange: stream 1 で送信済みのペア
      const pair = await createConnectedSctpPair();
      const events = recordSctpEvents(pair.server);
      const send = (streamId: number, text: string) =>
        pair.client.send(streamId, 51, Buffer.from(text), options);
      try {
        await send(1, "before");

        // Act: リセットを要求し、応答の前に同じ stream と別の stream へ送る
        pair.client.reconfigQueue.push(1);
        const transmitted = pair.client.transmitReconfigRequest();
        expect(pair.client.reconfigRequest).toBeDefined();
        const sending = [send(1, "during 1"), send(2, "other")];
        sending.push(send(1, "during 2"));
        await transmitted;
        await vi.waitFor(() =>
          expect(pair.client.isOutgoingResetPending(1)).toBe(false),
        );
        sending.push(send(1, "after"));

        // Assert: すべて sent になり、リセットの通知の後に送信順で届く
        expect(await Promise.all(sending)).toEqual(sending.map(() => "sent"));
        await vi.waitFor(() => expect(events).toHaveLength(6));
        const onStream1 = events.filter(
          (e) => e.type === "reset" || e.streamId === 1,
        );
        expect(
          onStream1.map((e) => (e.type === "reset" ? "reset" : e.data)),
        ).toEqual(["before", "reset", "during 1", "during 2", "after"]);

        // Assert: 受信側に、配信できないデータが残らない
        const receiver = internalsOf(pair.server);
        expect(receiver.advertisedRwnd).toBe(1024 * 1024);
      } finally {
        await pair.stop();
      }
    },
  );

  test("a held message keeps no TSN, expires by its lifetime and is discarded by stop()", async () => {
    // Arrange: リセットの応答を待つ association
    const { sctp, internal } = createEstablishedMockSctp();
    sctp.remotePartialReliability = true;
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const tsn = internal.localTsn;

    // Act: 寿命のあるものとないものを送り、寿命を過ぎるまで待つ
    const kept = sctp.send(1, 51, Buffer.from("kept"));
    const short = sctp.send(1, 51, Buffer.from("short"), {
      expiry: Date.now() + 20,
    });

    // Assert: 寿命のあるものだけが abandoned になり、TSN は使わず FORWARD-TSN も要らない
    expect(await short).toBe("abandoned");
    expect(await isSettled(kept)).toBe(false);
    expect(internal.localTsn).toBe(tsn);
    expect(internal.forwardTsnChunk).toBeUndefined();

    // Act / Assert: 止めると、残りは discarded になる
    await sctp.stop();
    expect(await kept).toBe("discarded");
    expect(internal.heldMessages).toHaveLength(0);
  });

  test("a refused reset sends nothing and reports no result until the association gives up", async () => {
    // Arrange: リセットの応答を待つ間に 1 件送る
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const { requestSequence } = sctp.reconfigRequest!;
    const sending = sctp.send(1, 51, Buffer.from("held"));

    // Act: 相手が拒否する
    await inject(
      createReconfigResponseChunk(requestSequence, reconfigResult.Denied),
    );

    // Assert: sent にはならず、要求の再送が続く
    expect(await isSettled(sending)).toBe(false);
    expect(sctp.isOutgoingResetPending(1)).toBe(true);
    expect(internal.timerReconfigAt).toBeDefined();

    // Act: 応答のないまま、再送の上限に達する
    while (sctp.associationState !== SCTP_STATE.CLOSED) {
      internal.timerReconfigExpired();
    }

    // Assert: association が閉じ、discarded になる
    expect(await sending).toBe("discarded");
  });

  test("a second reset asked meanwhile covers the held messages", async () => {
    // Arrange: stream 1 のリセットの応答を待つ間に 1 件送り、もう一度リセットを頼む
    const { sctp, inject, internal, resetRequests } =
      createEstablishedMockSctp();
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const sending = sctp.send(1, 51, Buffer.from("held"));
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const tsn = internal.localTsn;

    // Act: 1 回目が受け入れられる
    await inject(performed(sctp.reconfigRequest!));

    // Assert: 保留していたメッセージが出て、2 回目の境界はそれを含む
    expect(await sending).toBe("sent");
    expect(resetRequests()).toHaveLength(2);
    expect(resetRequests()[1].lastTsn).toBe(tsn);
    await sctp.stop();
  });

  test("a FORWARD-TSN after a reset does not name the old SSN of the stream", async () => {
    // Arrange: stream 1 の古いメッセージ（SSN 5）が、SACK の届かないまま残っている
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.remotePartialReliability = true;
    internal.outboundStreamSeq.set(1, 5);
    await sctp.send(1, 51, Buffer.from("old"), {
      ordered: true,
      maxRetransmits: 0,
    });
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();

    // Act: リセットが受け入れられた後に、T3 の満了で古いメッセージを諦める
    await inject(performed(sctp.reconfigRequest!));
    await internal.timer3Expired();

    // Assert: 飛ばす TSN は伝えるが、新しい番号の列を進める SSN は載せない
    expect(internal.forwardTsnChunk.streams).toEqual([]);

    await sctp.stop();
  });

  test("a FORWARD-TSN that names a stream being reset ends at the boundary of the reset", async () => {
    // Arrange: stream 1 の古いメッセージの後にリセットを要求し、その後に stream 2 へ送る
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.remotePartialReliability = true;
    const once = { ordered: true, maxRetransmits: 0 };
    internal.outboundStreamSeq.set(1, 5);
    await sctp.send(1, 51, Buffer.from("old"), once);
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const { lastTsn } = sctp.reconfigRequest!;
    await sctp.send(2, 51, Buffer.from("other"), once);

    // Act: 応答の前に T3 が満了し、両方を諦める
    await internal.timer3Expired();

    // Assert: 先に実行した相手が無視できるよう、境界までしか飛ばさない
    expect(internal.forwardTsnChunk).toMatchObject({
      cumulativeTsn: lastTsn,
      streams: [[1, 5]],
    });

    // Act: 相手が境界まで確認する
    await inject(createSackChunk(lastTsn));

    // Assert: 残りを、stream 1 の SSN を載せずに飛ばす
    expect(internal.forwardTsnChunk).toMatchObject({
      cumulativeTsn: lastTsn + 1,
      streams: [[2, 0]],
    });
    await sctp.stop();
  });

  test("the FORWARD-TSN that waited for a reset goes on when the reset completes", async () => {
    // Arrange: 境界で止まった FORWARD-TSN（SACK は失われた）
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.remotePartialReliability = true;
    const once = { ordered: true, maxRetransmits: 0 };
    await sctp.send(1, 51, Buffer.from("old"), once);
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    const { lastTsn } = sctp.reconfigRequest!;
    await sctp.send(2, 51, Buffer.from("other"), once);
    await internal.timer3Expired();

    // Act: リセットが受け入れられる
    await inject(performed(sctp.reconfigRequest!));

    // Assert: 残りも飛ばす
    expect(internal.forwardTsnChunk).toMatchObject({
      cumulativeTsn: lastTsn + 1,
      streams: [[2, 0]],
    });
    await sctp.stop();
  });

  test("an unacknowledged FORWARD-TSN forgets the SSN of a stream that was reset", async () => {
    // Arrange: stream 1（SSN 5）と 2（SSN 7）を飛ばす FORWARD-TSN が、未確認で残っている
    const { sctp, inject, internal } = createEstablishedMockSctp();
    sctp.remotePartialReliability = true;
    for (const [streamId, ssn] of [
      [1, 5],
      [2, 7],
    ]) {
      internal.outboundStreamSeq.set(streamId, ssn);
      await sctp.send(streamId, 51, Buffer.from("old"), {
        ordered: true,
        maxRetransmits: 0,
      });
    }
    await internal.timer3Expired();
    expect(internal.forwardTsnChunk.streams).toEqual([
      [1, 5],
      [2, 7],
    ]);

    // Act: stream 1 のリセットが受け入れられる
    sctp.reconfigQueue.push(1);
    await sctp.transmitReconfigRequest();
    await inject(performed(sctp.reconfigRequest!));

    // Assert: リセットしていない stream だけが残る
    expect(internal.forwardTsnChunk.streams).toEqual([[2, 7]]);
    await sctp.stop();
  });
});

describe("onReconfigStreams direction and isOutgoingResetPending", () => {
  test("the requester sees outgoing, the peer incoming; pending until the peer answers", async () => {
    // Arrange: 確立済みのペアと、両端の reset 通知の記録。
    const pair = await createConnectedSctpPair();
    const seen: string[] = [];
    pair.client.onReconfigStreams.subscribe((ids, direction) => {
      seen.push(`client:${direction}:${ids.join(",")}`);
    });
    pair.server.onReconfigStreams.subscribe((ids, direction) => {
      seen.push(`server:${direction}:${ids.join(",")}`);
    });
    try {
      // Act: client が stream 3 の送信側 reset を要求する (データは送っていない)。
      pair.client.reconfigQueue.push(3);
      const transmitted = pair.client.transmitReconfigRequest();

      // Assert: 応答が届くまでは pending で、関係のない stream は pending ではない。
      expect(pair.client.isOutgoingResetPending(3)).toBe(true);
      expect(pair.client.isOutgoingResetPending(5)).toBe(false);
      await transmitted;

      // Assert: server は incoming、client は outgoing として通知され、完了後は pending でない。
      await vi.waitFor(() =>
        expect(seen).toEqual(["server:incoming:3", "client:outgoing:3"]),
      );
      expect(pair.client.isOutgoingResetPending(3)).toBe(false);
    } finally {
      await pair.stop();
    }
  });
});
