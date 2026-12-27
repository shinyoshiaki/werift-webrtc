import { describe, expect, test, vi } from "vitest";

import { runInNewContext } from "vm";

import { SctpSendResult, WEBRTC_PPID } from "../src";
import { CookieEchoChunk, DataChunk } from "../src/chunk";
import {
  collectMessages,
  createConnectedSctpPair,
  createMockSctp,
  disposeMockSctp,
  flushImmediates,
  internalsOf,
} from "./utils";

/** `Buffer` 型の引数に、型を外した JavaScript と同じ値を渡す。 */
const untyped = (value: unknown) => value as Buffer;

/** 送れない値（develop では、送れないチャンクがストリームを止めるか reject していた）。 */
const UNSUPPORTED: [string, unknown][] = [
  ["string", "abc"],
  ["number", 1],
  ["array", [1, 2]],
  ["array-like", { length: 3 }],
  ["plain object", {}],
  ["ArrayBuffer", new ArrayBuffer(3)],
  ["DataView", new DataView(new ArrayBuffer(3))],
  ["Uint16Array", new Uint16Array([1, 2])],
  ["null", null],
  ["undefined", undefined],
];

/** 不正な引数を 1 つだけ持つ送信（[引数名, 表示名, streamId, ppId]）。 */
const OUT_OF_RANGE: [string, string, unknown, unknown][] = [
  ["streamId", "70000", 70_000, 53],
  ["streamId", "65536", 65_536, 53],
  ["streamId", "-1", -1, 53],
  ["streamId", "Infinity", Number.POSITIVE_INFINITY, 53],
  ["streamId", "Symbol", Symbol("id"), 53],
  ["ppId", "-1", 1, -1],
  ["ppId", "2 ** 32", 1, 2 ** 32],
  ["ppId", "Infinity", 1, Number.POSITIVE_INFINITY],
  ["ppId", "Symbol", 1, Symbol("id")],
];

/** develop で届いていた値（[引数名, 表示名, streamId, ppId, 届く streamId, 届く ppId]）。 */
const STILL_DELIVERED: [string, string, unknown, unknown, number, number][] = [
  ["streamId", "0", 0, 53, 0, 53],
  ["streamId", "65535", 65_535, 53, 65_535, 53],
  ["streamId", "undefined", undefined, 53, 0, 53],
  ["streamId", "NaN", Number.NaN, 53, 0, 53],
  ["streamId", "null", null, 53, 0, 53],
  ["streamId", "numeric string", "2", 53, 2, 53],
  ["streamId", "fraction", 2.9, 53, 2, 53],
  ["ppId", "0", 1, 0, 1, 0],
  ["ppId", "2 ** 32 - 1", 1, 2 ** 32 - 1, 1, 2 ** 32 - 1],
  ["ppId", "undefined", 1, undefined, 1, 0],
  ["ppId", "NaN", 1, Number.NaN, 1, 0],
];

/** 送信が変える状態。拒否された送信の前後で比べる。 */
const sendState = (sctp: any) => ({
  localTsn: sctp.localTsn,
  streamSeq: Object.fromEntries(sctp.outboundStreamSeq),
  queued: sctp.outboundQueue.length,
  sent: sctp.sentQueue.length,
  waiters: sctp.sendWaiters.length,
  flightSize: sctp.flightSize,
});

describe("SCTP.send() input", () => {
  test("a plain Uint8Array is delivered and its bytes are taken at send()", async () => {
    // Arrange: 接続済みのペアと、Uint8Array（1 断片・複数断片・別 realm）に続く Buffer
    const { client, server, stop } = await createConnectedSctpPair();
    try {
      const inputs: Uint8Array[] = [
        new Uint8Array([65, 66]),
        new Uint8Array(20_000).fill(67),
        runInNewContext("new Uint8Array([68, 69])"),
        new Uint8Array([0, 70, 71, 0]).subarray(1, 3),
        Buffer.from("buffer"),
      ];
      const expected = inputs.map((input) => Buffer.from(input));
      const { done } = collectMessages(server, inputs.length);

      // Act: 順序付きの同じストリームで続けて送り、直後に Uint8Array を書き換える
      const sending = inputs.map((input) =>
        client.send(1, WEBRTC_PPID.BINARY, untyped(input)),
      );
      for (const input of inputs) if (!Buffer.isBuffer(input)) input.fill(0);

      // Assert: すべて sent になり、send() を呼んだ時点のバイト列が順に届く
      expect(await Promise.all(sending)).toEqual(
        inputs.map(() => SctpSendResult.sent),
      );
      expect(await done).toEqual(expected);
    } finally {
      await stop();
    }
  });

  test.each(UNSUPPORTED)(
    "an unsupported userData rejects and does not block later messages (%s)",
    async (_name, value) => {
      // Arrange: 接続済みのペアと、送信前の TSN・ストリームの番号
      const { client, server, stop } = await createConnectedSctpPair();
      const internal = internalsOf(client);
      try {
        const before = [internal.localTsn, internal.outboundStreamSeq.get(1)];
        const { done } = collectMessages(server, 1);

        // Act: 送れない値を渡す
        const sending = client.send(1, WEBRTC_PPID.BINARY, untyped(value));

        // Assert: TypeError で reject し、TSN・番号・キューは変わらない
        await expect(sending).rejects.toBeInstanceOf(TypeError);
        expect([internal.localTsn, internal.outboundStreamSeq.get(1)]).toEqual(
          before,
        );
        expect(internal.outboundQueue.length).toBe(0);

        // Act / Assert: 同じストリームの後続メッセージは届く
        await client.send(1, WEBRTC_PPID.BINARY, Buffer.from("next"));
        expect(await done).toEqual([Buffer.from("next")]);
      } finally {
        await stop();
      }
    },
  );

  test.each(OUT_OF_RANGE)(
    "an out-of-range %s rejects and the messages around it are all delivered (%s)",
    async (_argument, _name, streamId, ppId) => {
      // Arrange: 接続済みのペアと、受信の記録
      const { client, server, stop } = await createConnectedSctpPair();
      try {
        const { done } = collectMessages(server, 4);
        const send = (text: string) =>
          client.send(1, WEBRTC_PPID.BINARY, Buffer.from(text));

        // Act: 同じ tick で、正常な送信の間に不正な送信を挟む
        const valid = [send("v0"), send("v1")];
        const before = sendState(internalsOf(client));
        const invalid = client.send(
          streamId as number,
          ppId as number,
          Buffer.from("bad"),
        );
        const after = sendState(internalsOf(client));
        valid.push(send("v2"), send("v3"));

        // Assert: 不正な送信だけが RangeError で reject し、状態を変えない
        await expect(invalid).rejects.toBeInstanceOf(RangeError);
        expect(after).toEqual(before);
        // Assert: 前後の正常なメッセージは、すべて送信順に届く
        expect(await Promise.all(valid)).toEqual(
          valid.map(() => SctpSendResult.sent),
        );
        expect((await done).map(String)).toEqual(["v0", "v1", "v2", "v3"]);
      } finally {
        await stop();
      }
    },
  );

  test.each(OUT_OF_RANGE)(
    "an empty message with an out-of-range %s is rejected like any other (%s)",
    async (_argument, _name, streamId, ppId) => {
      // Arrange: 接続済みのペアと、送信前の状態
      const { client, stop } = await createConnectedSctpPair();
      try {
        const before = sendState(internalsOf(client));
        const onResult = vi.fn();
        const onError = vi.fn();

        // Act: 公開の send() で空のデータを送る
        const sending = client.send(
          streamId as number,
          ppId as number,
          Buffer.alloc(0),
        );

        // Assert: sent にならず RangeError で reject する
        await expect(sending).rejects.toBeInstanceOf(RangeError);

        // Act / Assert: コールバック版は、空でないときと同じく例外を投げる
        expect(() =>
          client.sendWithCallback(
            streamId as number,
            ppId as number,
            Buffer.alloc(0),
            undefined,
            undefined,
            true,
            onResult,
            onError,
          ),
        ).toThrow(RangeError);
        await flushImmediates();
        expect(onResult).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();

        // Assert: 状態も、結果を待つ送信も残らない
        expect(sendState(internalsOf(client))).toEqual(before);
        expect((client as any).sendCallbacks.size).toBe(0);
      } finally {
        await stop();
      }
    },
  );

  test.each([
    ["Buffer", Buffer.alloc(0)],
    ["Uint8Array", new Uint8Array(0)],
    ["string", ""],
    ["array", []],
  ])(
    "an empty message with valid arguments is sent, once and after the call returned (%s)",
    async (_name, value) => {
      // Arrange: 接続済みのペアと、送信前の状態
      const { client, stop } = await createConnectedSctpPair();
      try {
        const before = sendState(internalsOf(client));
        const results: SctpSendResult[] = [];

        // Act: Promise 版とコールバック版で送る
        const sending = client.send(1, WEBRTC_PPID.BINARY, untyped(value));
        client.sendWithCallback(
          1,
          WEBRTC_PPID.BINARY,
          untyped(value),
          undefined,
          undefined,
          true,
          (result) => results.push(result),
          () => {},
        );

        // Assert: コールバックは同期では呼ばれない
        expect(results).toEqual([]);
        // Assert: どちらも sent になり、TSN・番号・キューを変えない
        expect(await sending).toBe(SctpSendResult.sent);
        await flushImmediates();
        expect(results).toEqual([SctpSendResult.sent]);
        expect(sendState(internalsOf(client))).toEqual(before);
        expect((client as any).sendCallbacks.size).toBe(0);
      } finally {
        await stop();
      }
    },
  );

  test.each(STILL_DELIVERED)(
    "a %s that develop delivered is still delivered (%s)",
    async (_argument, _name, streamId, ppId, wireStream, wirePpId) => {
      // Arrange: 接続済みのペアと、ストリーム ID・PPID を含む受信の記録
      const { client, server, stop } = await createConnectedSctpPair();
      const received: [number, number, string][] = [];
      server.onReceive.subscribe((stream, ppid, data) => {
        received.push([stream, ppid, data.toString()]);
      });
      try {
        const { done } = collectMessages(server, 2);

        // Act: 境界値か、型を外した JavaScript の値で 1 件、続けて届く先の番号で 1 件送る
        await Promise.all([
          client.send(streamId as number, ppId as number, Buffer.from("a")),
          client.send(wireStream, wirePpId, Buffer.from("b")),
        ]);
        await done;

        // Assert: 同じストリームのメッセージとして、順に 1 回ずつ届く
        expect(received).toEqual([
          [wireStream, wirePpId, "a"],
          [wireStream, wirePpId, "b"],
        ]);
      } finally {
        await stop();
      }
    },
  );

  test("a Buffer payload is queued without a copy", async () => {
    // Arrange: 送信を記録する確立済みの association
    const { sctp } = createMockSctp({ established: true });
    try {
      const data = Buffer.from("payload");

      // Act: 1 断片に収まる Buffer を送る
      await sctp.send(0, WEBRTC_PPID.BINARY, data);

      // Assert: 送信済みチャンクは渡した Buffer をそのまま持つ
      expect(internalsOf(sctp).sentQueue.peek().userData).toBe(data);
    } finally {
      await disposeMockSctp(sctp);
    }
  });

  test("chunks with Uint8Array contents serialize like Buffer contents", () => {
    // Arrange: 同じ内容を Buffer と Uint8Array で持つ DATA と COOKIE ECHO
    const make = (bytes: Buffer) => {
      const data = new DataChunk(3, undefined);
      data.userData = bytes;
      const cookie = new CookieEchoChunk(0, bytes);
      return [data, cookie];
    };
    const source = [1, 2, 3, 4, 5];
    const reference = make(Buffer.from(source));
    const chunks = make(untyped(new Uint8Array(source)));

    for (const [i, chunk] of chunks.entries()) {
      // Act: bytes と writeTo() の両方で直列化する
      const written = Buffer.alloc(chunk.byteLength, 0xff);
      chunk.writeTo(written);

      // Assert: Buffer の場合と同じバイト列になる
      expect(chunk.bytes).toEqual(reference[i].bytes);
      expect(written).toEqual(reference[i].bytes);
    }
  });
});
