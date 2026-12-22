import { describe, expect, test } from "vitest";

import { runInNewContext } from "vm";

import { SctpSendResult, WEBRTC_PPID } from "../src";
import { CookieEchoChunk, DataChunk } from "../src/chunk";
import {
  collectMessages,
  createConnectedSctpPair,
  createMockSctp,
  disposeMockSctp,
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
      const internal = client as any;
      try {
        const before = [internal.localTsn, internal.outboundStreamSeq[1]];
        const { done } = collectMessages(server, 1);

        // Act: 送れない値を渡す
        const sending = client.send(1, WEBRTC_PPID.BINARY, untyped(value));

        // Assert: TypeError で reject し、TSN・番号・キューは変わらない
        await expect(sending).rejects.toBeInstanceOf(TypeError);
        expect([internal.localTsn, internal.outboundStreamSeq[1]]).toEqual(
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

  test("a Buffer payload is queued without a copy", async () => {
    // Arrange: 送信を記録する確立済みの association
    const { sctp } = createMockSctp({ established: true });
    try {
      const data = Buffer.from("payload");

      // Act: 1 断片に収まる Buffer を送る
      await sctp.send(0, WEBRTC_PPID.BINARY, data);

      // Assert: 送信済みチャンクは渡した Buffer をそのまま持つ
      expect((sctp as any).sentQueue.peek().userData).toBe(data);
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
