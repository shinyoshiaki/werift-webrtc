import { afterEach, describe, expect, test, vi } from "vitest";

import { SCTP, SCTP_STATE } from "../src";
import {
  type Chunk,
  CookieAckChunk,
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  ReconfigChunk,
  SackChunk,
  serializePacket,
} from "../src/chunk";
import { OutgoingSSNResetRequestParam, reconfigResult } from "../src/param";
import {
  createBundlingSctp,
  createConnectedSctpPair,
  createControlledTransport,
  createDataChunk,
  createReconfigResponseChunk,
  createResetRequestChunk,
  createSctpEndpointPair,
  expectFlightSizeInvariant,
  fireT3,
  flightSizeOf,
  outboundQueueOf,
  receiveCookieAck,
  receiveCookieEcho,
  receiveInitAck,
  receiveInitAndTakeCookie,
  sentPacketChunkTypes,
  sentQueueOf,
  settle,
} from "./utils";

const SACK = SackChunk.type;
const DATA = DataChunk.type;
const FORWARD_TSN = ForwardTsnChunk.type;
const RECONFIG = ReconfigChunk.type;
const COOKIE_ECHO = CookieEchoChunk.type;
const COOKIE_ACK = CookieAckChunk.type;

const typesOf = (packets: Chunk[][]) =>
  packets.map((packet) => packet.map((chunk) => chunk.type));

/**
 * RFC 9260 §6.10 bundling of control chunks with DATA, as dcsctp does: SACK,
 * FORWARD-TSN, a new RE-CONFIG request, COOKIE ECHO and COOKIE ACK go first in
 * the packet that carries DATA; responses, timer retransmissions of RE-CONFIG,
 * HEARTBEAT and lone SACKs stay packets of their own.
 */
describe("SCTP bundling of control chunks", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("SACK", () => {
    // werift answers every DATA with an immediate SACK at the end of the
    // packet (receiveDataChunk sets sackImmediate). A reply sent while the
    // packet is processed (an echo from onReceive) carries that SACK instead.

    test("受信処理中に送る DATA は SACK を先頭に同梱し、同じ SACK を単独で重ねて送らない", async () => {
      // Arrange: 受け取ったメッセージにその場で返信する送信側
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { sctp, internal, inject, packets, dispose } = createBundlingSctp();
      sctp.onReceive.subscribe(() => {
        void sctp.send(1, 51, Buffer.from("reply"));
      });
      try {
        // Act: DATA を受け、遅延 SACK の期限も過ぎるまで進める
        await inject(createDataChunk({ tsn: 101 }));
        await settle();
        await vi.advanceTimersByTimeAsync(500);

        // Assert: SACK + DATA の 1 パケットだけで、SACK は受信した TSN を確認する
        expect(typesOf(packets())).toEqual([[SACK, DATA]]);
        expect((packets()[0][0] as SackChunk).cumulativeTsn).toBe(101);
        // Assert: SACK の要求は消化済みで、遅延タイマーも残らない
        expect(internal.sackNeeded).toBe(false);
        expect(internal.sackTimeout).toBeUndefined();
      } finally {
        await dispose();
      }
    });

    test("SACK の作成とリセットの間に await がなく、同梱した直後に届いた DATA の SACK 要求は失われない", async () => {
      // Arrange: 最初のメッセージにだけ返信し、送信の完了を保留する送信側
      const { sctp, internal, control, inject, packets, dispose } =
        createBundlingSctp();
      let replies = 0;
      sctp.onReceive.subscribe(() => {
        if (replies++ === 0) void sctp.send(1, 51, Buffer.from("reply"));
      });
      control.holdSends();
      try {
        // Act: DATA を受けて返信する（SACK を同梱したパケットの送信が終わらない）
        await inject(createDataChunk({ tsn: 101 }));

        // Assert: パケットが transport に渡った時点で SACK の状態はリセット済み
        expect(typesOf(packets())).toEqual([[SACK, DATA]]);
        expect(internal.sackNeeded).toBe(false);

        // Act: 送信完了前に次の DATA が届き、その後で送信が完了する
        const receiving = inject(createDataChunk({ tsn: 102 }));
        await settle();
        control.release();
        await receiving;
        await settle();

        // Assert: 後から届いた DATA の SACK が単独で送られる
        expect(typesOf(packets())).toEqual([[SACK, DATA], [SACK]]);
        expect((packets()[1][0] as SackChunk).cumulativeTsn).toBe(102);
      } finally {
        await dispose();
      }
    });

    test("DATA を送らないときの SACK は、遅延タイマーの満了でも即時 SACK でも単独で送る", async () => {
      // Arrange: 送るデータのない送信側
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { internal, inject, packets, dispose } = createBundlingSctp();
      try {
        // Act: DATA を受けて即時 SACK を送る
        await inject(createDataChunk({ tsn: 101 }));
        await settle();
        // Act: 遅延 SACK の経路（即時でない SACK 要求）を満了させる
        internal.sackNeeded = true;
        internal.sackImmediate = false;
        await internal.scheduleSack();
        await vi.advanceTimersByTimeAsync(250);

        // Assert: どちらの SACK も単独のパケット
        expect(typesOf(packets())).toEqual([[SACK], [SACK]]);
      } finally {
        await dispose();
      }
    });

    test("累積 TSN から 65535 を超えて離れた TSN を受けても、SACK と同梱した DATA は送られる", async () => {
      // Arrange: 欠けのある受信側。受信するたびに返信する
      const { sctp, internal, inject, packets, dispose } = createBundlingSctp();
      sctp.onReceive.subscribe(() => {
        void sctp.send(1, 51, Buffer.from("reply"));
      });
      try {
        // Act: 近い TSN、gap で表せる上限、上限を 1 超える TSN の順に受ける
        for (const [ssn, offset] of [2, 65_535, 65_536].entries()) {
          await inject(
            createDataChunk({ tsn: 100 + offset, ssn, unordered: true }),
          );
          await settle();
        }

        // Assert: 返信は 3 件とも、SACK と同じパケットで送られる
        expect(typesOf(packets())).toEqual([
          [SACK, DATA],
          [SACK, DATA],
          [SACK, DATA],
        ]);
        // Assert: SACK は 16 ビットで表せる TSN だけを報告する
        expect((packets()[2][0] as SackChunk).gaps).toEqual([
          [2, 2],
          [65_535, 65_535],
        ]);

        // Act: 欠けが埋まり、累積 TSN が進む
        await inject(createDataChunk({ tsn: 101, unordered: true }));
        await settle();

        // Assert: 報告していなかった TSN も、表せるようになれば報告する
        const last = packets().at(-1)![0] as SackChunk;
        expect(last.cumulativeTsn).toBe(102);
        expect(last.gaps).toEqual([[65_533, 65_534]]);
        expect(internal.sackNeeded).toBe(false);
      } finally {
        await dispose();
      }
    });
  });

  describe("FORWARD-TSN", () => {
    test("DATA と同じパケットに入り、二重に送らず、T3 満了後の再送も同梱する", async () => {
      // Arrange: 再送しないメッセージで cwnd を埋め、次のメッセージを待たせる
      const { sctp, packets, dispose } = createBundlingSctp();
      try {
        await sctp.send(1, 51, Buffer.alloc(3480), {
          ordered: false,
          maxRetransmits: 0,
        });
        void sctp.send(2, 51, Buffer.from("next"));
        await settle();
        expect(outboundQueueOf(sctp).length).toBe(1);
        const before = packets().length;

        // Act: T3 が満了し、再送しないメッセージを破棄する
        await fireT3(sctp);
        const afterFirstT3 = packets(before);
        await settle();

        // Assert: FORWARD-TSN と待っていた DATA が 1 パケットで出る
        expect(typesOf(afterFirstT3)).toEqual([[FORWARD_TSN, DATA]]);
        expect((afterFirstT3[0][1] as DataChunk).userData.toString()).toBe(
          "next",
        );
        // Assert: forwardTsnPending は二重送信を起こさない
        expect(packets(before)).toHaveLength(1);

        // Act: 確認されないまま T3 がもう一度満了する
        const beforeSecond = packets().length;
        await fireT3(sctp);

        // Assert: FORWARD-TSN の再送も DATA の再送と同じパケット
        const resent = packets(beforeSecond);
        expect(typesOf(resent)).toEqual([[FORWARD_TSN, DATA]]);
        expect((resent[0][1] as DataChunk).tsn).toBe(
          (afterFirstT3[0][1] as DataChunk).tsn,
        );
      } finally {
        await dispose();
      }
    });

    test("送る DATA がなければ FORWARD-TSN だけのパケットになる", async () => {
      // Arrange: 再送しないメッセージを送った送信側
      const { sctp, packets, dispose } = createBundlingSctp();
      try {
        await sctp.send(1, 51, Buffer.from("lossy"), {
          ordered: false,
          maxRetransmits: 0,
        });
        const before = packets().length;

        // Act: T3 が満了して破棄する
        await fireT3(sctp);

        // Assert: FORWARD-TSN が単独で出る
        expect(typesOf(packets(before))).toEqual([[FORWARD_TSN]]);
      } finally {
        await dispose();
      }
    });
  });

  describe("RE-CONFIG", () => {
    test("新規の要求は DATA と同じパケットで DATA より前に入り、Sender's Last Assigned TSN は作成時点の最後の TSN で、後から送る DATA の TSN はそれより大きい", async () => {
      // Arrange: 受信窓が 0 で待っていたメッセージが、窓が開いて送れるようになった
      const { sctp, internal, packets, dispose } = createBundlingSctp();
      try {
        internal.peerAdvertisedRwnd = 0;
        void sctp.send(2, 51, Buffer.from("after"));
        await settle();
        expect(packets()).toEqual([]);
        const waiting = outboundQueueOf(sctp).peek()!;
        internal.peerAdvertisedRwnd = 1024 * 1024;

        // Act: その送信の前にストリームのリセットを要求する
        sctp.reconfigQueue.push(3);
        await sctp.transmitReconfigRequest();
        await settle();

        // Assert: 要求は待っていた DATA と同じパケットで、その前に入る
        expect(typesOf(packets())).toEqual([[RECONFIG, DATA]]);
        const [reconfig, data] = packets()[0] as [ReconfigChunk, DataChunk];
        const request = OutgoingSSNResetRequestParam.parse(
          reconfig.params[0][1],
        );
        expect(request.streams).toEqual([3]);
        // Assert: Sender's Last Assigned TSN は作成時点で最後に割り当てた TSN。
        // werift は send() で TSN を割り当てるので、同じパケットの DATA も含む
        // （相手はその DATA を受けてからリセットする、RFC 6525 §5.2.2）
        expect(data.tsn).toBe(waiting.tsn);
        expect(request.lastTsn).toBe(waiting.tsn);
        // Assert: 要求を含むパケットを送った後に Re-configuration タイマーが動く
        expect(internal.timerReconfigHandle).toBeDefined();

        // Act: 要求を送った後で次のメッセージを送る
        void sctp.send(2, 51, Buffer.from("later"));
        await settle();

        // Assert: 要求の後に割り当てた TSN は Sender's Last Assigned TSN より大きい
        // （境界は送信時点ではなく TSN の割り当て時点で決まる）
        const later = packets()
          .flat()
          .filter((chunk): chunk is DataChunk => chunk instanceof DataChunk)
          .at(-1)!;
        expect(later.userData.toString()).toBe("later");
        expect(later.tsn).toBe((request.lastTsn + 1) % 0x100000000);
      } finally {
        await dispose();
      }
    });

    test("送信待ちの間に成功応答が届いても、送信完了後に RE-CONFIG タイマーを再作成しない", async () => {
      // Arrange: 送信を保留した状態で RE-CONFIG 要求を送り始める
      const { sctp, internal, control, inject, dispose } = createBundlingSctp();
      try {
        control.holdSends();
        sctp.reconfigQueue.push(1);
        const transmitting = sctp.transmitReconfigRequest();
        await settle();
        const request = sctp.reconfigRequest!;
        expect(request).toBeDefined();
        expect(internal.timerReconfigHandle).toBeDefined();

        // Act: 送信が完了する前に相手の成功応答を受ける
        await inject(
          createReconfigResponseChunk(
            request.requestSequence,
            reconfigResult.ReconfigResultSuccessPerformed,
          ),
        );

        // Assert: 要求とタイマーは解除され、保留していた送信を完了しても再作成されない
        expect(sctp.reconfigRequest).toBeUndefined();
        expect(internal.timerReconfigHandle).toBeUndefined();
        control.release();
        await transmitting;
        await settle();
        expect(internal.timerReconfigHandle).toBeUndefined();
      } finally {
        await dispose();
      }
    });

    test("応答とタイマー再送は、待っている DATA があっても単独で送る", async () => {
      // Arrange: 受信窓が 0 で DATA が待っている送信側
      const { sctp, internal, inject, packets, dispose } = createBundlingSctp();
      try {
        sctp.reconfigResponseSeq = 1000;
        internal.peerAdvertisedRwnd = 0;
        void sctp.send(1, 51, Buffer.from("waiting"));
        await settle();
        expect(packets()).toEqual([]);

        // Act: 相手のリセット要求を受ける
        await inject(
          createResetRequestChunk({
            requestSequence: 1001,
            lastTsn: 100,
            streams: [5],
          }),
        );

        // Assert: 応答は単独のパケット
        expect(typesOf(packets())).toEqual([[RECONFIG]]);

        // Act: 自分の要求をタイマーで再送する
        sctp.reconfigQueue.push(1);
        await sctp.transmitReconfigRequest();
        const beforeRetransmit = packets().length;
        internal.timerReconfigCancel();
        await internal.timerReconfigHandleExpired();

        // Assert: タイマー再送も単独のパケット
        expect(typesOf(packets(beforeRetransmit))).toEqual([[RECONFIG]]);
      } finally {
        await dispose();
      }
    });

    test("相手は同梱された要求を処理し、要求より前のメッセージを届けてからリセットを完了する", async () => {
      // Arrange: 確立済みの 2 端点
      const pair = await createConnectedSctpPair();
      try {
        const events: string[] = [];
        pair.server.onReceive.subscribe((streamId, _ppId, data) => {
          events.push(`message ${streamId} ${data.toString()}`);
        });
        pair.server.onReconfigStreams.subscribe((streamIds, direction) => {
          events.push(`reset ${direction} ${streamIds}`);
        });
        const outgoing = pair.client.onReconfigStreams.asPromise();

        // Act: 同じ tick でメッセージを送り、そのストリームをリセットする
        void pair.client.send(1, 51, Buffer.from("last"));
        pair.client.reconfigQueue.push(1);
        void pair.client.transmitReconfigRequest();
        const [streamIds, direction] = await outgoing;

        // Assert: 要求側のリセットが完了し、相手には最後のメッセージがリセットより先に届く
        expect([streamIds, direction]).toEqual([[1], "outgoing"]);
        await settle();
        expect(events).toEqual(["message 1 last", "reset incoming 1"]);
      } finally {
        await pair.stop();
      }
    });

    test("範囲外のストリーム ID がリセットのキューに入っても、DATA とほかのストリームのリセットは送られる", async () => {
      // Arrange: 公開フィールドのキューに、範囲外の ID と正しい ID を入れる
      const { sctp, internal, packets, dispose } = createBundlingSctp();
      sctp.reconfigQueue.push(70_000, 3, -1);
      try {
        // Act: リセットを要求し、続けて DATA を送る
        const resetting = sctp.transmitReconfigRequest();
        const sending = sctp.send(1, 51, Buffer.from("data"));
        await Promise.all([resetting, sending]);

        // Assert: 要求は正しい ID だけを含み、DATA も送られる
        expect(typesOf(packets()).flat()).toEqual([RECONFIG, DATA]);
        expect(internal.reconfigRequest.streams).toEqual([3]);
        expect(sctp.reconfigQueue).toEqual([]);
      } finally {
        await dispose();
      }
    });

    test("リセットのキューが範囲外のストリーム ID だけなら、要求を作らず DATA を送る", async () => {
      // Arrange: 範囲外の ID だけのキュー
      const { sctp, internal, packets, dispose } = createBundlingSctp();
      sctp.reconfigQueue.push(70_000);
      try {
        // Act: リセットを要求し、続けて DATA を送る
        await sctp.transmitReconfigRequest();
        await sctp.send(1, 51, Buffer.from("data"));

        // Assert: DATA だけが送られ、要求もキューも残らない
        expect(typesOf(packets())).toEqual([[DATA]]);
        expect(internal.reconfigRequest).toBeUndefined();
        expect(internal.reconfigRequestWanted).toBe(false);
        expect(sctp.reconfigQueue).toEqual([]);
      } finally {
        await dispose();
      }
    });
  });

  describe("COOKIE ECHO", () => {
    test("送信キューの DATA と 1 パケットになり、COOKIE ACK までほかを送らず、T1 の再送でも同じ DATA を同梱する", async () => {
      // Arrange: INIT を送った開始側に、確立前のメッセージを積む
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("early"));
        await settle();
        // Assert: COOKIE-WAIT の間は DATA を出さない
        expect(sentPacketChunkTypes(control.sent)).toEqual([[1]]);

        // Act: INIT ACK を受ける
        await receiveInitAck(sctp);
        await settle();

        // Assert: COOKIE ECHO + DATA の 1 パケット
        const echoPackets = () =>
          control.sent
            .slice(1)
            .map((packet) => sentPacketChunkTypes([packet])[0]);
        expect(echoPackets()).toEqual([[COOKIE_ECHO, DATA]]);
        const firstData = parsePacket(control.sent[1])[3][1] as DataChunk;

        // Act: COOKIE ECHOED の間にもう 1 つ送る
        void sctp.send(1, 51, Buffer.from("later"));
        await settle();

        // Assert: COOKIE ACK を受けるまでほかのパケットは出ない
        expect(echoPackets()).toHaveLength(1);

        // Act: T1 が満了して COOKIE ECHO を再送する
        (sctp as any).timer1Expired();
        await settle();

        // Assert: 再送も最初と同じ DATA（同じ TSN）だけを同梱する
        expect(echoPackets()).toEqual([
          [COOKIE_ECHO, DATA],
          [COOKIE_ECHO, DATA],
        ]);
        const resentData = parsePacket(control.sent[2])[3][1] as DataChunk;
        expect(resentData.tsn).toBe(firstData.tsn);
        expect(resentData.userData.toString()).toBe("early");

        // Act: COOKIE ACK を受ける
        await (sctp as any).handleData(
          serializePacket(
            5001,
            5000,
            (sctp as any).localVerificationTag,
            new CookieAckChunk(),
          ),
        );
        await settle();

        // Assert: 確立し、待っていたメッセージを通常どおり送る
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
        const last = parsePacket(control.sent[control.sent.length - 1])[3];
        expect(last.map((chunk) => chunk.type)).toEqual([DATA]);
        expect((last[0] as DataChunk).userData.toString()).toBe("later");
      } finally {
        await sctp.stop();
      }
    });

    test("retransmitStartNow resends the DATA bundled with the first COOKIE ECHO", async () => {
      // Arrange: 確立前に積んだ DATA を COOKIE ECHO に同梱した開始側
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("early"));
        await receiveInitAck(sctp);
        await settle();

        // Act: 下位層が応答を捨てた後のように、T1 を待たずに再送する
        sctp.retransmitStartNow();
        await settle();

        // Assert: T1 の再送と同じく、同じ TSN の DATA を同梱する
        const packets = control.sent.slice(1);
        expect(sentPacketChunkTypes(packets)).toEqual([
          [COOKIE_ECHO, DATA],
          [COOKIE_ECHO, DATA],
        ]);
        const [first, resent] = packets.map(
          (packet) => parsePacket(packet)[3][1] as DataChunk,
        );
        expect(resent.tsn).toBe(first.tsn);
        expect(resent.userData.toString()).toBe("early");
        expectFlightSizeInvariant(sctp);
      } finally {
        await sctp.stop();
      }
    });

    test("T1 の再送でも maxRetransmits: 0 の DATA は通常の再送と同じく再送しない", async () => {
      // Arrange: COOKIE_ECHOED で maxRetransmits: 0 の DATA を同梱した開始側
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("once"), {
          ordered: false,
          maxRetransmits: 0,
        });
        await receiveInitAck(sctp, [[0xc000, Buffer.alloc(0)]]);
        await settle();
        expect(sentPacketChunkTypes(control.sent.slice(1))).toEqual([
          [COOKIE_ECHO, DATA],
        ]);

        // Act: T1 が満了して COOKIE ECHO を再送する
        (sctp as any).timer1Expired();
        await settle();

        // Assert: COOKIE ECHO は再送されるが、上限に達した DATA は再送されない
        expect(sentPacketChunkTypes(control.sent.slice(1))).toEqual([
          [COOKIE_ECHO, DATA],
          [COOKIE_ECHO],
        ]);
        expect(sctp.associationState).toBe(SCTP_STATE.COOKIE_ECHOED);
      } finally {
        await sctp.stop();
      }
    });
    test("T3 が COOKIE_ECHOED 中に満了し T1 で DATA を再送しても、COOKIE ACK 後に T3 が動き、SACK がなければ再送する", async () => {
      // Arrange: 確立前に積んだ DATA を COOKIE ECHO に同梱した開始側
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("early"));
        await receiveInitAck(sctp);
        await settle();
        expect(sentPacketChunkTypes(control.sent.slice(1))).toEqual([
          [COOKIE_ECHO, DATA],
        ]);
        const tsn = (parsePacket(control.sent[1])[3][1] as DataChunk).tsn;

        // Act: COOKIE_ECHOED の間に T3 が満了し、続いて T1 が COOKIE ECHO と DATA を再送する
        await fireT3(sctp);
        (sctp as any).timer1Expired();
        await settle();

        // Assert: 再送した DATA に対して T3 が動いている
        expect(sentPacketChunkTypes(control.sent.slice(1))).toEqual([
          [COOKIE_ECHO, DATA],
          [COOKIE_ECHO, DATA],
        ]);
        expect((sctp as any).timer3Handle).toBeDefined();

        // Act: COOKIE ACK を受ける
        await receiveCookieAck(sctp);
        await settle();

        // Assert: 確立後も未確認の DATA は飛行中で、T3 が動いている
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
        expect(flightSizeOf(sctp)).toBeGreaterThan(0);
        expectFlightSizeInvariant(sctp);
        expect((sctp as any).timer3Handle).toBeDefined();

        // Act: SACK が来ないまま T3 が満了する
        const before = control.sent.length;
        await fireT3(sctp);

        // Assert: 同じ TSN の DATA が通常の再送で出て、T3 が再び動く
        const resent = control.sent
          .slice(before)
          .flatMap((packet) => parsePacket(packet)[3])
          .filter((chunk): chunk is DataChunk => chunk instanceof DataChunk);
        expect(resent.map((chunk) => chunk.tsn)).toEqual([tsn]);
        expect(resent[0].userData.toString()).toBe("early");
        expect((sctp as any).timer3Handle).toBeDefined();
        expectFlightSizeInvariant(sctp);
      } finally {
        await sctp.stop();
      }
    });

    test("INIT の衝突で相手の COOKIE ECHO により確立したときも、自分の COOKIE ECHO に同梱した飛行中の DATA に T3 を起動する", async () => {
      // Arrange: 相手の INIT に答えて cookie を渡し、自分の COOKIE ECHO に DATA を同梱した開始側
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("early"));
        const cookie = await receiveInitAndTakeCookie(sctp, control.sent);
        await receiveInitAck(sctp);
        await settle();
        expect(sctp.associationState).toBe(SCTP_STATE.COOKIE_ECHOED);
        (sctp as any).timer3Cancel();
        expect(flightSizeOf(sctp)).toBeGreaterThan(0);

        // Act: 相手の COOKIE ECHO を受けて確立する
        await receiveCookieEcho(sctp, cookie);
        await settle();

        // Assert: 飛行中の DATA に対して T3 が起動している
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
        expect((sctp as any).timer3Handle).toBeDefined();
        expectFlightSizeInvariant(sctp);
      } finally {
        await sctp.stop();
      }
    });

    test("COOKIE ACK を受けた時点で飛行中の DATA があれば、T3 が止まっていても起動する", async () => {
      // Arrange: COOKIE ECHO に DATA を同梱し、T3 が論理的に止まった開始側
      const control = createControlledTransport();
      const sctp = SCTP.client(control.transport, 5000);
      await sctp.start(5001);
      try {
        void sctp.send(1, 51, Buffer.from("early"));
        await receiveInitAck(sctp);
        await settle();
        (sctp as any).timer3Cancel();
        expect((sctp as any).timer3Handle).toBeUndefined();
        expect(flightSizeOf(sctp)).toBeGreaterThan(0);

        // Act: COOKIE ACK を受ける
        await receiveCookieAck(sctp);
        await settle();

        // Assert: 飛行中の DATA に対して T3 が起動している
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
        expect((sctp as any).timer3Handle).toBeDefined();
      } finally {
        await sctp.stop();
      }
    });
  });

  describe("COOKIE ACK", () => {
    test("connected で積まれた DATA と同じパケットで、COOKIE ACK が先頭", async () => {
      // Arrange: state cookie を発行した応答側。確立したら 2 つ送る
      const control = createControlledTransport();
      const sctp = SCTP.server(control.transport, 5000);
      sctp.setRemotePort(5001);
      const cookie = await receiveInitAndTakeCookie(sctp, control.sent);
      sctp.stateChanged.connected.subscribe(() => {
        void sctp.send(1, 51, Buffer.from("a"));
        void sctp.send(2, 51, Buffer.from("b"));
      });
      const before = control.sent.length;
      try {
        // Act: COOKIE ECHO を受ける
        await receiveCookieEcho(sctp, cookie);
        await settle();

        // Assert: COOKIE ACK + DATA + DATA の 1 パケット
        expect(sentPacketChunkTypes(control.sent.slice(before))).toEqual([
          [COOKIE_ACK, DATA, DATA],
        ]);
      } finally {
        await sctp.stop();
      }
    });

    test("DATA がなければ COOKIE ACK だけ。connected の購読者が例外を投げても COOKIE ACK は 1 回送る", async () => {
      // Arrange: 確立時に例外を投げる購読者のいる応答側
      const control = createControlledTransport();
      const sctp = SCTP.server(control.transport, 5000);
      sctp.setRemotePort(5001);
      const cookie = await receiveInitAndTakeCookie(sctp, control.sent);
      sctp.stateChanged.connected.subscribe(() => {
        throw new Error("subscriber failed");
      });
      const before = control.sent.length;
      try {
        // Act: COOKIE ECHO を受ける
        await receiveCookieEcho(sctp, cookie).catch(() => undefined);
        await settle();

        // Assert: COOKIE ACK だけのパケットが 1 つ
        expect(sentPacketChunkTypes(control.sent.slice(before))).toEqual([
          [COOKIE_ACK],
        ]);
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
      } finally {
        await sctp.stop();
      }
    });

    test("COOKIE_ECHO の connected 購読者の例外は送信失敗で上書きされない", async () => {
      // Arrange: connected 購読者が例外を投げ、transmit も失敗する応答側
      const control = createControlledTransport();
      const sctp = SCTP.server(control.transport, 5000);
      sctp.setRemotePort(5001);
      const cookie = await receiveInitAndTakeCookie(sctp, control.sent);
      sctp.stateChanged.connected.subscribe(() => {
        throw new Error("subscriber failed");
      });
      const transmit = (sctp as any).transmit;
      (sctp as any).transmit = async () => {
        throw new Error("transmit failed");
      };
      try {
        // Act: COOKIE ECHO を受ける
        // Assert: 購読者の例外がそのまま伝わり、接続状態は ESTABLISHED になる
        await expect(receiveCookieEcho(sctp, cookie)).rejects.toThrow(
          "subscriber failed",
        );
        expect(sctp.associationState).toBe(SCTP_STATE.ESTABLISHED);
      } finally {
        (sctp as any).transmit = transmit;
        await sctp.stop();
      }
    });

    test.each([
      ["INIT の衝突", ["client", "client"] as const, false],
      ["passive 側のフォールバック INIT", ["server", "server"] as const, true],
    ])(
      "%s でも、届いた COOKIE ECHO 1 つに COOKIE ACK を 1 回ずつ返して確立する",
      async (_name, roles, fallback) => {
        // Arrange: 指定の役割の 2 端点
        const pair = createSctpEndpointPair({ roles: [...roles] });
        try {
          // Act: 両端を開始する（passive 同士なら一方がフォールバック INIT を送る）
          await Promise.all([pair.first.start(5000), pair.second.start(5000)]);
          if (fallback) await pair.first.startPassiveFallbackInit();
          await pair.connected;
          await settle();

          // Assert: 各方向で、COOKIE ACK の数は相手から届いた COOKIE ECHO の数と同じ
          const count = (from: "first" | "second", type: number) =>
            pair.packets
              .filter((packet) => packet.from === from)
              .flatMap((packet) => packet.types)
              .filter((t) => t === type).length;
          expect(count("second", COOKIE_ACK)).toBe(count("first", COOKIE_ECHO));
          expect(count("first", COOKIE_ACK)).toBe(count("second", COOKIE_ECHO));
          expect(
            count("first", COOKIE_ACK) + count("second", COOKIE_ACK),
          ).toBeGreaterThan(0);
          // Assert: COOKIE ACK / COOKIE ECHO は常にパケットの先頭
          for (const packet of pair.packets) {
            for (const type of [COOKIE_ACK, COOKIE_ECHO]) {
              const index = packet.types.indexOf(type);
              if (index >= 0) expect(index).toBe(0);
            }
          }
          expect(pair.first.associationState).toBe(SCTP_STATE.ESTABLISHED);
          expect(pair.second.associationState).toBe(SCTP_STATE.ESTABLISHED);
        } finally {
          await pair.stop();
        }
      },
    );
  });

  describe("パケットごとの送信の確定", () => {
    // A transmission that needs several packets commits the DATA of each
    // packet (sentQueue, flightSize, send() result) right before that packet
    // is handed to the transport, as the chunk-per-packet implementation did.

    test("分割メッセージが送信キューで期限切れになっても、前後の send() がすべて一度ずつ正しい結果で完了する", async () => {
      // Arrange: 非同期に送信を終える transport の確立済み association
      const { internal, sendMessages, sentDataLengths, dispose } =
        createBundlingSctp();
      try {
        // Act: 1、1、2000（2 断片）、1 バイトを続けて送り、3 件目だけ期限切れにする
        const { results, done } = sendMessages([
          [1],
          [1],
          [2000, { expiry: Date.now() }],
          [1],
        ]);
        await settle();

        // Assert: 4 件とも完了し、3 件目だけ abandoned、ほかは sent
        await done;
        expect(results).toEqual(["sent", "sent", "abandoned", "sent"]);
        // Assert: 待機も送信キューも残らない
        expect(internal.sendWaiters.length).toBe(0);
        expect(internal.outboundQueue.length).toBe(0);
        // Assert: 期限切れのメッセージの断片は送らない
        expect(sentDataLengths()).toEqual([1, 1, 1]);
      } finally {
        await dispose();
      }
    });

    test("前のパケットの送信を待つ間に期限が切れた後続のメッセージは送らず、abandoned で完了する", async () => {
      // Arrange: 2 件目以降の送信を保留できる transport
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();
      const { sctp, control, sendMessages, sentDataLengths, dispose } =
        createBundlingSctp();
      try {
        // Act: 1、1160 バイトと、開始後 20 ms が期限の 10 バイトを同じ tick で続けて送る
        // （1 件目のパケットは保留しない）
        const first = sendMessages([[1]]);
        control.holdSends();
        const rest = sendMessages([[1160], [10, { expiry: start + 20 }]]);
        await settle();
        // Assert: 1160 バイトのパケットだけが transport に渡り、送信を待っている
        expect(sentDataLengths()).toEqual([1, 1160]);

        // Act: 46 ms 後に、保留していた送信が終わる
        vi.setSystemTime(start + 46);
        control.release();
        await settle();
        await Promise.all([first.done, rest.done]);

        // Assert: 期限の切れた 10 バイトは送らず abandoned（FORWARD-TSN で飛ばす対象）
        expect(rest.results).toEqual(["sent", "abandoned"]);
        expect(sentDataLengths()).toEqual([1, 1160]);
        expect(sentQueueOf(sctp).map((chunk) => chunk.abandoned)).toEqual([
          false,
          false,
          true,
        ]);
      } finally {
        await dispose();
      }
    });

    test("前のパケットの送信を待つ間に T3 が満了しても、まだ渡していない DATA は破棄せず中身ごと送る", async () => {
      // Arrange: 1 件目のパケットは保留せず、2 件目以降の送信を保留する。どれも再送しない（同じ tick で 3 件送る）
      const {
        sctp,
        internal,
        control,
        sendMessages,
        sentDataLengths,
        dispose,
      } = createBundlingSctp();
      try {
        const once = { maxRetransmits: 0 };
        const first = sendMessages([[1, once]]);
        control.holdSends();
        const rest = sendMessages([
          [1160, once],
          [10, once],
        ]);
        await settle();
        expect(sentDataLengths()).toEqual([1, 1160]);

        // Act: 送信の保留中に T3 が満了し、その後で送信が終わる
        await fireT3(sctp);
        // Assert: T3 の対象は transport に渡した DATA だけで、3 件目は送信キューに残る
        expect(internal.outboundQueue.length).toBe(1);
        expectFlightSizeInvariant(sctp);
        control.release();
        await settle();
        await Promise.all([first.done, rest.done]);

        // Assert: 3 件目は 10 バイトの中身のまま送られ、sent で完了する
        expect(sentDataLengths()).toEqual([1, 1160, 10]);
        expect(rest.results).toEqual(["sent", "sent"]);
        // Assert: ペイロードが空の DATA は送らない
        expect(sentDataLengths()).not.toContain(0);
        expectFlightSizeInvariant(sctp);
      } finally {
        await dispose();
      }
    });
  });

  describe("MTU", () => {
    test("SACK の分の空きがなく DATA が次のパケットに回るときは、SACK を先に送ってから DATA を送る", async () => {
      // Arrange: 遅延中の SACK があり、MTU いっぱいの DATA を送る送信側
      const { sctp, internal, packets, sentDataLengths, dispose } =
        createBundlingSctp();
      internal.lastReceivedTsn = 101;
      internal.sackNeeded = true;
      internal.sackImmediate = false;
      const size = internal.maxPayloadSize as number;
      try {
        // Act: SACK と一緒には 1 パケットに収まらない DATA を送る
        const result = sctp.send(1, 53, Buffer.alloc(size, 1));
        await settle();

        // Assert: SACK だけのパケットの後に DATA のパケットが続き、送信は完了する
        expect(typesOf(packets())).toEqual([[SACK], [DATA]]);
        expect(sentDataLengths()).toEqual([size]);
        expect(await result).toBe("sent");
        expect(internal.outboundQueue.length).toBe(0);
        expect(internal.sackNeeded).toBe(false);
      } finally {
        await dispose();
      }
    });

    test("制御チャンクの合計が MTU を超えるときは、収まらない分を次の周回に送り、どのパケットも MTU 以内に収める", async () => {
      // Arrange: MTU 48 バイト。受け取ったメッセージを処理する間にストリームのリセットを要求する
      const mtu = 48;
      const { sctp, internal, control, inject, packets, dispose } =
        createBundlingSctp({ mtu });
      sctp.onReceive.subscribe(() => {
        sctp.reconfigQueue.push(3);
        void sctp.transmitReconfigRequest();
      });
      try {
        // Act: DATA を受け、SACK の要求と RE-CONFIG 要求が同時にある状態で送る
        await inject(createDataChunk({ tsn: 101 }));
        await settle();

        // Assert: どのパケットも MTU 以内（SACK 16 + RE-CONFIG 24 = 40 > 36）
        for (const packet of control.sent) {
          expect(packet.length).toBeLessThanOrEqual(mtu);
        }
        // Assert: SACK が先、RE-CONFIG 要求は次のパケットで 1 回だけ送る
        expect(typesOf(packets())).toEqual([[SACK], [RECONFIG]]);
        expect((packets()[0][0] as SackChunk).cumulativeTsn).toBe(101);
        // Assert: 要求を送った後に Re-configuration タイマーが動き、要求は 1 つだけ
        expect(internal.timerReconfigHandle).toBeDefined();
        expect(internal.reconfigRequestWanted).toBe(false);
        expect(internal.sackNeeded).toBe(false);
      } finally {
        await dispose();
      }
    });
  });
});
