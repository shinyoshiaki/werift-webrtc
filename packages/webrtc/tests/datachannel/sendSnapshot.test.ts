import { describe, expect, test, vi } from "vitest";

import { collectChannelMessages } from "../utils";
import {
  developSendError,
  injectDataLoss,
  negotiatedChannelsBeforeConnect,
  openChannelPair,
  sendStateOf,
  UNSUPPORTED_SEND_INPUTS,
} from "./dataChannelFlowUtils";
import { internalsOf } from "../../../sctp/tests/internals";

/**
 * `RTCDataChannel.send()` snapshots binary input bytes: mutating the caller's
 * typed array / DataView / ArrayBuffer / Buffer after send() must not change
 * what is queued, serialized, or retransmitted.
 */
describe("DataChannel send snapshots binary input", () => {
  test("connecting 中の送信は、送った直後にビューを書き換えても送信時点の内容が届く", async () => {
    // Arrange: 接続前の両端と、オフセット付きビュー・DataView・ArrayBuffer
    const pending = negotiatedChannelsBeforeConnect();
    const received = collectChannelMessages(pending.remote, 3);
    const viewBacking = new Uint8Array([9, 1, 2, 3, 9]);
    const view = new Uint8Array(viewBacking.buffer, 1, 3);
    const dataViewBacking = new Uint8Array([8, 4, 5, 6, 8]);
    const dataView = new DataView(dataViewBacking.buffer, 1, 3);
    const arrayBuffer = new Uint8Array([7, 8, 9]).buffer;
    try {
      // Act: 接続前に送り、直後に元の領域を書き換えてから接続する
      (pending.local as any).send(view);
      (pending.local as any).send(dataView);
      (pending.local as any).send(arrayBuffer);
      viewBacking.fill(0xaa);
      dataViewBacking.fill(0xbb);
      new Uint8Array(arrayBuffer).fill(0xcc);
      await pending.connect();
      const got = await received;

      // Assert: 書き換え前のバイト列が順番どおりに届く
      expect(got).toEqual([
        Buffer.from([1, 2, 3]),
        Buffer.from([4, 5, 6]),
        Buffer.from([7, 8, 9]),
      ]);
    } finally {
      await pending.close();
    }
  });

  test("cwnd で待たせた送信は、送った後にビューや Buffer を書き換えても内容が変わらない", async () => {
    // Arrange: 接続済みのペアと、cwnd を 0 にして待たせる送信側
    const pair = await openChannelPair();
    const sctp = internalsOf(pair.pc1.sctpTransport!.sctp);
    const originalCwnd = sctp.cwnd;
    const received = collectChannelMessages(pair.remote, 2);
    const viewBacking = new Uint8Array([0, 10, 11, 12, 0]);
    const view = new Uint8Array(viewBacking.buffer, 1, 3);
    const buffer = Buffer.from([20, 21, 22]);
    try {
      // Act: cwnd 0 の間に送り、送信後に元の領域を書き換える
      sctp.cwnd = 0;
      (pair.local as any).send(view);
      pair.local.send(buffer);
      viewBacking.fill(0xdd);
      buffer.fill(0xee);

      // Act: cwnd を戻してキューを流す
      sctp.cwnd = originalCwnd;
      await sctp.transmit();
      const got = await received;

      // Assert: 待っていた間に書き換えても送信時点のバイト列が届く
      expect(got).toEqual([
        Buffer.from([10, 11, 12]),
        Buffer.from([20, 21, 22]),
      ]);
    } finally {
      await pair.close();
    }
  });

  test("再送される分割メッセージは、送った後にビューを書き換えても送信時点の内容が届く", async () => {
    // Arrange: 分割される大きさのオフセット付き DataView と、最初の DATA パケットのロス
    const pair = await openChannelPair({ ordered: false });
    const loss = injectDataLoss(pair.pc1, (index) => index === 0);
    const size = 3000;
    const backing = new Uint8Array(size + 8);
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 7 + 3) & 0xff;
    const view = new DataView(backing.buffer, 4, size);
    const expected = Buffer.from(backing.subarray(4, 4 + size));
    const received = collectChannelMessages(pair.remote, 1);
    try {
      // Act: 送信して最初のパケットを落とさせ、送信後に元の領域を書き換える
      (pair.local as any).send(view);
      await vi.waitFor(() => expect(loss.dropped).toBe(1), {
        timeout: 5_000,
        interval: 5,
      });
      backing.fill(0xaa);

      // Act: T3 を発火して再送させる
      const sctp = internalsOf(pair.pc1.sctpTransport!.sctp);
      sctp.timer3Cancel();
      sctp.timer3Expired();
      const got = await received;

      // Assert: 分割・再送されたメッセージも送信時点のバイト列のまま届く
      expect(got).toHaveLength(1);
      expect(got[0]).toEqual(expected);
    } finally {
      await pair.close();
    }
  });
});

/**
 * `send()` validates its input and the peer's max-message-size before it
 * copies anything, so a rejected call allocates nothing and changes no queue,
 * bufferedAmount or statistics (develop's order), and an unsupported value is
 * never sent as an (empty) message.
 */
describe("DataChannel send rejects before copying", () => {
  test.each(["connecting", "open"] as const)(
    "unsupported inputs throw the same TypeError as develop and change no queue, bufferedAmount or stats (%s)",
    async (state) => {
      // Arrange: 接続前または接続済みの DataChannel ペア
      const pending = negotiatedChannelsBeforeConnect();
      const received = collectChannelMessages(pending.remote, 1);
      try {
        if (state === "open") {
          await pending.connect();
          await vi.waitFor(() => expect(pending.local.readyState).toBe("open"));
        }

        for (const { label, value } of UNSUPPORTED_SEND_INPUTS) {
          const before = sendStateOf(pending.pc1, pending.local);
          const input = value();

          // Act: 受け付けない入力を送る
          let thrown: any;
          try {
            (pending.local as any).send(input);
          } catch (error) {
            thrown = error;
          }

          // Assert: develop と同じ TypeError が同期的に投げられ、状態は変わらない
          const expected = developSendError(input);
          expect(thrown, label).toBeInstanceOf(TypeError);
          expect(thrown.code, label).toBe(expected.code);
          expect(thrown.message, label).toBe(expected.message);
          expect(sendStateOf(pending.pc1, pending.local), label).toEqual(
            before,
          );
        }

        // Act: 続けて正しいメッセージを送り、接続して受信させる
        pending.local.send("after");
        if (state === "connecting") await pending.connect();
        const got = await received;

        // Assert: 拒否した入力は空メッセージとしても届かず、最初に届くのは正しいメッセージ
        expect(got).toEqual(["after"]);
        expect(pending.local.messagesSent).toBe(1);
        expect(pending.local.bytesSent).toBe(5);
      } finally {
        await pending.close();
      }
    },
  );

  test("a message over max-message-size is rejected without copying its bytes, for every input kind", async () => {
    // Arrange: 相手の max-message-size を 65536 にした接続済みペアと 8 MiB の入力
    const pair = await openChannelPair();
    const limit = 65_536;
    pair.pc1.sctpTransport!.setRemoteMaxMessageSize(limit);
    const big = 8 * 1024 * 1024;
    const backing = new ArrayBuffer(big + 4);
    const inputs: [string, unknown][] = [
      ["Buffer", Buffer.alloc(big)],
      ["Uint8Array", new Uint8Array(big)],
      ["ArrayBuffer", new ArrayBuffer(big)],
      ["offset DataView", new DataView(backing, 2, big)],
      ["offset Uint16Array", new Uint16Array(backing, 2, big / 2)],
      ["string", "世".repeat(big / 3)],
    ];
    const from = vi.spyOn(Buffer, "from");
    try {
      for (const [label, input] of inputs) {
        const before = sendStateOf(pair.pc1, pair.local);
        from.mockClear();

        // Act: 上限を超える入力を送る
        const send = () => (pair.local as any).send(input);

        // Assert: 上限超過で拒否され、コピー（Buffer.from）も状態の変更も起きない
        expect(send, label).toThrow(/max-message-size exceeded/);
        expect(from, label).not.toHaveBeenCalled();
        expect(sendStateOf(pair.pc1, pair.local), label).toEqual(before);
      }
    } finally {
      from.mockRestore();
      await pair.close();
    }
  });

  test("messages of limit - 1 and limit bytes are sent and arrive intact, limit + 1 is rejected", async () => {
    // Arrange: 相手の max-message-size を 4096 にした接続済みペア
    const pair = await openChannelPair();
    const limit = 4096;
    pair.pc1.sctpTransport!.setRemoteMaxMessageSize(limit);
    const bytes = (n: number) =>
      Buffer.from(Array.from({ length: n }, (_, i) => (i * 13 + 1) & 0xff));
    // 3 バイト文字を混ぜ、length * 3 が上限を超えて実測の経路を通る文字列
    const text = (n: number) =>
      "世".repeat(Math.floor(n / 3)) + "a".repeat(n % 3);
    const kinds: [string, (n: number) => unknown, (n: number) => unknown][] = [
      ["string", text, text],
      ["Buffer", bytes, bytes],
      ["ArrayBuffer", (n) => new Uint8Array(bytes(n)).buffer, bytes],
      [
        "offset DataView",
        (n) => {
          const b = new Uint8Array(n + 3);
          b.set(bytes(n), 1);
          return new DataView(b.buffer, 1, n);
        },
        bytes,
      ],
    ];
    try {
      for (const [label, make, expected] of kinds) {
        const received = collectChannelMessages(pair.remote, 2);

        // Act: 上限 - 1、上限、上限 + 1 の大きさで送る
        (pair.local as any).send(make(limit - 1));
        (pair.local as any).send(make(limit));
        const before = sendStateOf(pair.pc1, pair.local);
        const over = () => (pair.local as any).send(make(limit + 1));

        // Assert: 上限 + 1 だけが拒否され、状態は変わらない
        expect(over, label).toThrow(/max-message-size exceeded/);
        expect(sendStateOf(pair.pc1, pair.local), label).toEqual(before);

        // Assert: 上限 - 1 と上限のメッセージはそのまま届く
        expect(await received, label).toEqual([
          expected(limit - 1),
          expected(limit),
        ]);
      }
      await vi.waitFor(() => expect(pair.local.bufferedAmount).toBe(0));
    } finally {
      await pair.close();
    }
  });

  test("a string that fits the limit is UTF-8 encoded once", async () => {
    // Arrange: 既定の max-message-size の接続済みペアと多バイト文字の文字列
    const pair = await openChannelPair();
    const message = "こんにちは世界";
    const received = collectChannelMessages(pair.remote, 1);
    const from = vi.spyOn(Buffer, "from");
    const byteLength = vi.spyOn(Buffer, "byteLength");
    try {
      // Act: 文字列を送る
      pair.local.send(message);
      const encodes =
        from.mock.calls.filter(([arg]) => arg === message).length +
        byteLength.mock.calls.filter(([arg]) => arg === message).length;
      from.mockRestore();
      byteLength.mockRestore();

      // Assert: UTF-8 への変換は 1 回だけで、内容と送信統計が正しい
      expect(encodes).toBe(1);
      expect(await received).toEqual([message]);
      expect(pair.local.bytesSent).toBe(Buffer.byteLength(message));
    } finally {
      from.mockRestore();
      byteLength.mockRestore();
      await pair.close();
    }
  });
});

describe("DataChannel send survives a synchronous SCTP send failure", () => {
  test("a message whose SCTP send throws is logged like a rejected send, and later messages still go out", async () => {
    // Arrange: 2 件目の SCTP 送信だけが同期的に例外を投げる接続済みペア
    const pair = await openChannelPair();
    const sctp = pair.pc1.sctpTransport!.sctp;
    const original = sctp.sendWithCallback;
    let calls = 0;
    const spy = vi
      .spyOn(sctp, "sendWithCallback")
      .mockImplementation((...args: Parameters<typeof original>) => {
        calls++;
        if (calls === 2) throw new Error("boom");
        return original(...args);
      });
    const received = collectChannelMessages(pair.remote, 2);
    try {
      // Act: 3 件送る
      const send = (text: string) => () => pair.local.send(text);
      const results = ["m1", "m2", "m3"].map((text) => send(text));

      // Assert: どの send() も例外を投げず、統計は 3 件分になる
      for (const call of results) expect(call).not.toThrow();
      expect(pair.local.messagesSent).toBe(3);

      // Assert: 例外になった 2 件目以外は届く
      expect(await received).toEqual(["m1", "m3"]);
    } finally {
      spy.mockRestore();
      await pair.close();
    }
  });
});
