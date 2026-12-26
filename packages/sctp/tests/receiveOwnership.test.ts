import { describe, expect, test } from "vitest";
import { MessageChannel } from "worker_threads";

import { serializePacket } from "../src/chunk";
import {
  createDataChunk,
  createEstablishedMockSctp,
  detachArrayBuffer,
  inDedicatedArrayBuffer,
} from "./utils";

/**
 * What a received message hands the application is its own: transferring
 * (detaching) its ArrayBuffer, as `postMessage(msg, [msg.buffer])` does,
 * never changes the other messages of the same packet, whose TSNs are
 * acknowledged and cannot be recovered by retransmission.
 */
describe("SCTP received message ownership", () => {
  test("転送用のヘルパーは、専用の ArrayBuffer を実際に detach する", () => {
    // Arrange: 専用の ArrayBuffer に載った Buffer
    const buf = inDedicatedArrayBuffer(Buffer.from("0123456789"));

    // Act: ArrayBuffer を転送する
    const detached = detachArrayBuffer(buf);

    // Assert: 転送でき、元の Buffer は長さ 0 になる（Buffer プールで見落とさない）
    expect(detached).toBe(true);
    expect(buf.length).toBe(0);
  });

  test.each([
    { mode: "ordered", unordered: false, transfer: "structuredClone" },
    { mode: "unordered", unordered: true, transfer: "structuredClone" },
    { mode: "unordered", unordered: true, transfer: "postMessage" },
  ] as const)(
    "受信したメッセージの ArrayBuffer を転送（detach）しても、同じパケットのほかのメッセージは $mode で届く",
    async ({ unordered, transfer }) => {
      // Arrange: 単一断片の DATA 2 つ（TSN 101 / 102、PPID 53、各 10 バイト）を 1 パケットにし、
      // DTLS の復号結果と同じく専用の ArrayBuffer に置く
      const { sctp, internal } = createEstablishedMockSctp();
      const chunks = [101, 102].map((tsn, i) => {
        const chunk = createDataChunk({
          tsn,
          ssn: i,
          data: `payload${tsn}`,
          unordered,
        });
        chunk.protocol = 53;
        return chunk;
      });
      const packet = inDedicatedArrayBuffer(
        serializePacket(5001, 5000, internal.localVerificationTag, chunks),
      );
      const received: string[] = [];
      const transferred: boolean[] = [];
      const port = new MessageChannel();
      sctp.onReceive.subscribe((_stream, _ppId, data) => {
        received.push(data.toString());
        if (received.length === 1) {
          // 先頭のメッセージの ArrayBuffer を転送する（できなければ拒否される）
          transferred.push(
            transfer === "postMessage"
              ? detachArrayBuffer(data, (buffer) =>
                  port.port1.postMessage(buffer, [buffer]),
                )
              : detachArrayBuffer(data),
          );
        }
      });
      try {
        // Act: パケットを受信する
        await internal.handleData(packet);

        // Assert: 2 件目は転送の影響を受けず、内容どおり届く
        expect(received).toEqual(["payload101", "payload102"]);
        // Assert: 受信確認は 2 件目まで進み、その内容は失われていない
        expect(internal.lastReceivedTsn).toBe(102);
        // Assert: 受信パケットの ArrayBuffer は切り離されていない
        expect(packet.length).toBeGreaterThan(0);
        expect(transferred).toHaveLength(1);
      } finally {
        port.port1.close();
        port.port2.close();
        await sctp.stop();
      }
    },
  );
});
