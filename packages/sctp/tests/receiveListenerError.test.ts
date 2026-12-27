import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AbortChunk,
  type Chunk,
  CookieAckChunk,
  SackChunk,
  serializePacket,
} from "../src/chunk";
import { debug } from "../src/imports/common";
import { reconfigResult } from "../src/param";
import { SCTP } from "../src/socket";
import type { Transport } from "../src/transport";
import {
  createControlledTransport,
  createDataChunk,
  createMockSctp,
  createReconfigResponseChunk,
  createResetRequestChunk,
  disposeMockSctp,
  fireT3,
  internalsOf,
  receiveInitAck,
  sentChunks,
  sentDataTsns,
  settle,
} from "./utils";

/** Act: 2 つの DATA（TSN 101 / 102）を 1 パケットで受け、SACK が出るまで進める */
const receivePacketOfTwo = async (throwOnFirst: boolean) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { sctp, transport } = createMockSctp({ established: true });
  const internal = internalsOf(sctp);
  internal.lastReceivedTsn = 100;
  const packet = serializePacket(
    5001,
    5000,
    internal.localVerificationTag,
    [101, 102].map((tsn, i) =>
      createDataChunk({ tsn, ssn: i, data: `payload${tsn}` }),
    ),
  );
  const first: string[] = [];
  const second: string[] = [];
  sctp.onReceive.subscribe((_stream, _ppId, data) => {
    first.push(data.toString());
    if (throwOnFirst && first.length === 1) throw new Error("listener bug");
  });
  sctp.onReceive.subscribe((_stream, _ppId, data) => {
    second.push(data.toString());
  });
  let thrown: unknown;
  try {
    try {
      await internal.handleData(packet);
    } catch (error) {
      thrown = error;
    }
    await vi.advanceTimersByTimeAsync(1000);
    const sackCumulativeTsns = sentChunks(transport)
      .filter((c): c is SackChunk => c instanceof SackChunk)
      .map((c) => c.cumulativeTsn);
    return {
      first,
      second,
      thrown,
      lastReceivedTsn: internal.lastReceivedTsn as number,
      sackCumulativeTsns,
    };
  } finally {
    vi.useRealTimers();
    await disposeMockSctp(sctp);
  }
};

describe("SCTP receive / T3 error handling", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("a throwing onReceive subscriber does not stop the rest of the packet or its SACK", async () => {
    // Arrange / Act: 先頭メッセージで例外を投げる購読者がいる場合と、いない場合で同じパケットを受ける
    const reference = await receivePacketOfTwo(false);
    const throwing = await receivePacketOfTwo(true);

    // Assert: 例外は受信処理の外へ出ない
    expect(throwing.thrown).toBeUndefined();
    // Assert: 2 件目も、両方の購読者に届く（後続の購読者も止まらない）
    expect(throwing.first).toEqual(["payload101", "payload102"]);
    expect(throwing.second).toEqual(["payload101", "payload102"]);
    // Assert: 受信確認と SACK は、例外がない場合と同じ
    expect(throwing.lastReceivedTsn).toBe(102);
    expect(throwing.lastReceivedTsn).toBe(reference.lastReceivedTsn);
    expect(throwing.sackCumulativeTsns).toEqual(reference.sackCumulativeTsns);
    expect(throwing.sackCumulativeTsns.at(-1)).toBe(102);
  });

  test("a transmit failure after T3 expiry is not an unhandled rejection and T3 is armed again", async () => {
    // Arrange: 確立済みで DATA を 1 件送り、未処理の rejection を記録する
    const { sctp, transport } = createMockSctp({ established: true });
    const internal = internalsOf(sctp);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      void sctp.send(0, 51, Buffer.from("a")).catch(() => {});
      await settle();
      expect(sentDataTsns(transport)).toHaveLength(1);
      const [tsn] = sentDataTsns(transport);

      // Act: T3 満了時の送信処理で、想定外の例外を 1 回だけ起こす
      // Node のタイマーから満了させ、実際の経路を通す
      const build = vi
        .spyOn(internal, "buildTransmissionPacket")
        .mockImplementationOnce(() => {
          throw new Error("internal bug");
        });
      internal.rto = 0.02;
      internal.timer3Restart();
      await vi.waitFor(() => expect(build).toHaveBeenCalled());
      internal.rto = 1;
      internal.timer3Restart();
      await new Promise((r) => setTimeout(r, 20));

      // Assert: 未処理の rejection にならず、未確認の DATA のために T3 が再び動いている
      expect(unhandled).toEqual([]);
      expect(internal.timer3At).toBeDefined();

      // Act: 次の T3 を満了させる
      const before = transport.send.mock.calls.length;
      await fireT3(sctp);

      // Assert: 同じ DATA を再送する（送信状態が壊れていない）
      expect(sentDataTsns(transport, before)).toContain(tsn);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await disposeMockSctp(sctp);
    }
  });

  test("an exception of a flush subscriber on a timer is logged", async () => {
    // Arrange: 確立済みで DATA を 1 件送り、log の出力を集める
    const { sctp } = createMockSctp({ established: true });
    const lines: unknown[][] = [];
    const output = vi
      .spyOn(console, "log")
      .mockImplementation((...args) => void lines.push(args));
    const errorOutput = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => void lines.push(args));
    debug.enable("werift/sctp/sctp");
    try {
      void sctp.send(0, 51, Buffer.from("a")).catch(() => {});
      await settle();
      sctp.flush.subscribe(() => {
        throw new Error("flush subscriber failed");
      });

      // Act: T3 を Node の timer から満了させる
      internalsOf(sctp).rto = 0.02;
      internalsOf(sctp).timer3Restart();

      // Assert: 例外の内容が log に残る
      await vi.waitFor(() =>
        expect(String(lines)).toContain("flush subscriber failed"),
      );
    } finally {
      debug.disable();
      output.mockRestore();
      errorOutput.mockRestore();
      await disposeMockSctp(sctp);
    }
  });

  test("an exception of a flush subscriber on retransmitStartNow is logged", async () => {
    // Arrange: DATA を同梱した COOKIE ECHO を送った開始側で、log の出力を集める
    const sctp = SCTP.client(createControlledTransport().transport, 5000);
    await sctp.start(5001);
    void sctp.send(1, 51, Buffer.from("early")).catch(() => {});
    await receiveInitAck(sctp);
    await settle();
    sctp.flush.subscribe(() => {
      throw new Error("flush subscriber failed");
    });
    const lines: unknown[][] = [];
    const output = vi
      .spyOn(console, "log")
      .mockImplementation((...args) => void lines.push(args));
    const errorOutput = vi
      .spyOn(console, "error")
      .mockImplementation((...args) => void lines.push(args));
    debug.enable("werift/sctp/sctp");
    try {
      // Act: T1 を待たずに再送する
      sctp.retransmitStartNow();
      await settle();

      // Assert: 呼び出し元には投げず、例外の内容が log に残る
      expect(String(lines)).toContain("send timer1 chunk failed");
      expect(String(lines)).toContain("flush subscriber failed");
    } finally {
      debug.disable();
      output.mockRestore();
      errorOutput.mockRestore();
      await sctp.stop();
    }
  });

  test.each(["the same step", "a later step"])(
    "a subscriber's exception is logged when %s of the packet throws",
    async (where) => {
      // Arrange: COOKIE ACK で connected になる開始側と、後ろで例外になる処理
      const sctp = SCTP.client(createControlledTransport().transport, 5000);
      await sctp.start(5001);
      await receiveInitAck(sctp);
      await settle();
      sctp.stateChanged.connected.subscribe(() => {
        throw new Error("state subscriber failed");
      });
      const internal = internalsOf(sctp);
      const { association } = sctp as any;
      vi.spyOn(association, "receiveDataChunk").mockImplementation(() => {
        throw new Error("chunk failed");
      });
      const chunks = [
        new CookieAckChunk(),
        createDataChunk({ tsn: 1, ssn: 0, data: "a" }),
      ];
      if (where === "a later step") {
        // COOKIE ACK の後で一度区切り、残りを次の回で処理させる
        const receive = association.receive.bind(association);
        vi.spyOn(association, "receive").mockImplementation(() => {
          receive(
            serializePacket(5001, 5000, internal.localVerificationTag, [
              chunks[0],
            ]),
          );
          return {} as any;
        });
        vi.spyOn(association, "resumeReceive").mockImplementation(() => {
          throw new Error("chunk failed");
        });
      }
      const lines: unknown[][] = [];
      const output = vi
        .spyOn(console, "log")
        .mockImplementation((...args) => void lines.push(args));
      const errorOutput = vi
        .spyOn(console, "error")
        .mockImplementation((...args) => void lines.push(args));
      debug.enable("werift/sctp/sctp");
      try {
        // Act: パケットを受ける
        const packet = serializePacket(
          5001,
          5000,
          internal.localVerificationTag,
          chunks,
        );
        await expect(async () => internal.handleData(packet)).rejects.toThrow(
          "chunk failed",
        );

        // Assert: 置き換えられた購読者の例外も log に残る
        expect(String(lines)).toContain("state subscriber failed");
      } finally {
        debug.disable();
        output.mockRestore();
        errorOutput.mockRestore();
        vi.restoreAllMocks();
        await sctp.stop();
      }
    },
  );

  /** Act の間の log の出力を集める */
  const collectLog = async (act: () => Promise<void>) => {
    const lines: unknown[][] = [];
    const outputs = (["log", "error"] as const).map((method) =>
      vi
        .spyOn(console, method)
        .mockImplementation((...args) => void lines.push(args)),
    );
    debug.enable("werift/sctp/sctp");
    try {
      await act();
    } finally {
      debug.disable();
      for (const output of outputs) output.mockRestore();
    }
    return String(lines);
  };

  const throws = (message: string) => () => {
    throw new Error(message);
  };

  /** COOKIE ECHO を送り、COOKIE ACK を待っている開始側 */
  const arrangeCookieEchoed = async (transport: Transport) => {
    const sctp = SCTP.client(transport, 5000);
    await sctp.start(5001);
    return sctp;
  };

  describe("every exception of a subscriber that the caller does not get is logged", () => {
    const receiveChunks = (sctp: SCTP, chunks: Chunk[]) => {
      const { localVerificationTag, handleData } = internalsOf(sctp);
      return handleData.call(
        sctp,
        serializePacket(5001, 5000, localVerificationTag, chunks),
      );
    };

    test("two state subscribers throw in one packet", async () => {
      // Arrange: connected と closed の購読者がどちらも例外を投げる
      const sctp = await arrangeCookieEchoed(
        createControlledTransport().transport,
      );
      await receiveInitAck(sctp);
      await settle();
      sctp.stateChanged.connected.subscribe(throws("connected failed"));
      sctp.stateChanged.closed.subscribe(throws("closed failed"));

      // Act: COOKIE ACK と ABORT を 1 パケットで受ける
      let thrown: unknown;
      const lines = await collectLog(async () => {
        await Promise.resolve(
          receiveChunks(sctp, [new CookieAckChunk(), new AbortChunk()]),
        ).catch((error) => {
          thrown = error;
        });
      });

      // Assert: 呼び出し元は最初の例外を受け取り、もう一方は log に残る
      expect(String(thrown)).toContain("connected failed");
      expect(lines).toContain("closed failed");
      await sctp.stop();
    });

    test("the subscriber of a stream reset throws twice in one chunk", async () => {
      // Arrange: リセットの応答を待っていて、購読者は毎回例外を投げる
      const { sctp } = createMockSctp({ established: true });
      const internal = internalsOf(sctp);
      internal.lastReceivedTsn = 100;
      internal.reconfigQueue.push(1);
      await sctp.transmitReconfigRequest();
      await settle();
      sctp.onReconfigStreams.subscribe((_ids, direction) =>
        throws(`${direction} failed`)(),
      );

      // Act: 応答と相手からのリセット要求を、1 つの RE-CONFIG で受ける
      const chunk = createReconfigResponseChunk(
        internal.reconfigRequest.requestSequence,
        reconfigResult.ReconfigResultSuccessPerformed,
      );
      chunk.params.push(
        ...createResetRequestChunk({
          requestSequence: internal.reconfigResponseSeq + 1,
          lastTsn: 100,
          streams: [2],
        }).params,
      );
      let thrown: unknown;
      const lines = await collectLog(async () => {
        await Promise.resolve(receiveChunks(sctp, [chunk])).catch((error) => {
          thrown = error;
        });
      });

      // Assert: 呼び出し元は最初の例外を受け取り、2 回目は log に残る
      expect(String(thrown)).toContain("outgoing failed");
      expect(lines).toContain("incoming failed");
      await disposeMockSctp(sctp);
    });

    test.each([
      ["pending", () => Promise.resolve()],
      [
        "immediate",
        () => Object.assign(Promise.resolve(), { immediate: true }),
      ],
    ])(
      "a state subscriber and a flush subscriber throw in one packet (%s sends)",
      async (_, send) => {
        // Arrange: 接続を待つメッセージがあり、connected と flush の購読者が例外を投げる
        const sctp = await arrangeCookieEchoed({ send, close: () => {} });
        await receiveInitAck(sctp);
        await settle();
        void sctp.send(1, 51, Buffer.alloc(3000)).catch(() => {});
        sctp.stateChanged.connected.subscribe(throws("connected failed"));
        sctp.flush.subscribe(throws("flush failed"));

        // Act: COOKIE ACK を受け、待っていたメッセージを送り出させる
        let thrown: unknown;
        const lines = await collectLog(async () => {
          await Promise.resolve(
            receiveChunks(sctp, [new CookieAckChunk()]),
          ).catch((error) => {
            thrown = error;
          });
          await settle();
        });

        // Assert: 呼び出し元は購読者の例外を受け取り、flush の例外は log に残る
        expect(String(thrown)).toContain("connected failed");
        expect(lines).toContain("flush failed");
        await sctp.stop();
      },
    );
  });
});
