import { describe, expect, test, vi } from "vitest";

import { collectChannelMessages } from "../utils";
import {
  injectDataLoss,
  negotiatedChannelsBeforeConnect,
  openChannelPair,
} from "./dataChannelFlowUtils";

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
    const sctp = pair.pc1.sctpTransport!.sctp as any;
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
      const sctp = pair.pc1.sctpTransport!.sctp as any;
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
