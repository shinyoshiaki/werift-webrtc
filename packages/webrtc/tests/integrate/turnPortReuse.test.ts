import {
  createReleaseObservedTurnServer,
  freePortRange,
  TURN_TEST_PASSWORD,
  TURN_TEST_USERNAME,
  turnAllocations,
} from "../../../ice/tests/utils";
import { RTCPeerConnection } from "../../src";
import { createDataChannelPair } from "../utils";

describe("TURN allocation release with a fixed port range (issue #978)", () => {
  test("close() 後に同じ icePortRange で再接続しても TURN/UDP の relay で DataChannel が通る", async () => {
    // Arrange: 認証付き TURN と、peer ごとに幅 2 のポート範囲 (icePortRange の最小幅)
    const server = await createReleaseObservedTurnServer();
    const ranges = [await freePortRange(2), await freePortRange(2)];
    const createPeer = (icePortRange: [number, number]) =>
      new RTCPeerConnection({
        iceServers: [
          {
            urls: `turn:127.0.0.1:${server.address![1]}?transport=udp`,
            username: TURN_TEST_USERNAME,
            credential: TURN_TEST_PASSWORD,
          },
        ],
        iceTransportPolicy: "relay",
        icePortRange,
      });

    try {
      // 2 ポートで 3 回接続するので、少なくとも 1 回は同じポートを再利用する
      for (let round = 0; round < 3; round++) {
        const peers = ranges.map(createPeer);
        try {
          // Act: 同じポート範囲で接続し、DataChannel で送る
          const [local, remote] = await createDataChannelPair(
            {},
            peers[0],
            peers[1],
          );
          const received = remote.onMessage.asPromise();
          local.send(`round ${round}`);

          // Assert: データが届き、TURN への transport は TCP へ落ちず固定ポートの UDP
          expect((await received)[0].toString()).toBe(`round ${round}`);
          for (const [i, pc] of peers.entries()) {
            const allocations = turnAllocations(
              pc.iceTransports[0].connection as never,
            );
            expect(allocations).toHaveLength(1);
            const { transport } = allocations[0].turn;
            expect(transport.type).toBe("udp");
            expect(ranges[i]).toContain(transport.address.port);
          }
        } finally {
          await Promise.all(peers.map((pc) => pc.close()));
        }

        // Assert: close() の完了時点でサーバーに Allocation が残っていない
        expect(server.allocationCount()).toBe(0);
      }
    } finally {
      await server.close();
    }
  }, 20_000);
});
