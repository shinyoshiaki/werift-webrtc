import { describe, expect, test } from "vitest";
import { SCTP, SctpSendResult, WEBRTC_PPID } from "../src";
import {
  collectMessages,
  createMemoryTransportPair,
  createMockSctp,
  flushImmediates,
} from "./utils";

/** Arrange: 公開の `SCTP` の、まだ開始していないペア。 */
function createIdlePair() {
  const transports = createMemoryTransportPair();
  const client = SCTP.client(transports.client);
  const server = SCTP.server(transports.server);
  const connect = async () => {
    const connected = [client, server].map((sctp) =>
      sctp.stateChanged.connected.asPromise(),
    );
    await server.start(5000);
    await client.start(5000);
    await Promise.all(connected);
  };
  const stop = () => Promise.all([client.stop(), server.stop()]);
  return { client, server, connect, stop };
}

/**
 * What `associationTimers.test.ts` checks on `SctpAssociation`, through the
 * public class: a shortcut in `socket.ts` would hide it from those tests.
 */
describe("SCTP before the handshake and after a close, through the public class", () => {
  test("start() after stop() sends nothing and closed is reported once", async () => {
    // Arrange: 開始していない association と、状態の通知の記録
    const { sctp, transport } = createMockSctp();
    const states: string[] = [];
    for (const state of ["connecting", "connected", "closed"] as const) {
      sctp.stateChanged[state].subscribe(() => states.push(state));
    }

    // Act: 2 回止めてから開始する
    await sctp.stop();
    await sctp.stop();
    const sent = transport.send.mock.calls.length;
    await sctp.start(5000);
    await flushImmediates();

    // Assert: 何も送らず、closed のまま。通知も増えない
    expect(transport.send.mock.calls.length).toBe(sent);
    expect(sctp.state).toBe("closed");
    expect(states).toEqual(["closed"]);
  });

  test("closed is reported once when a connected association is stopped twice", async () => {
    // Arrange: 接続済みのペアと、closed の回数
    const { client, connect, stop } = createIdlePair();
    await connect();
    let closed = 0;
    client.stateChanged.closed.subscribe(() => closed++);

    // Act: 2 回止める
    await Promise.all([client.stop(), client.stop()]);
    await stop();

    // Assert: closed は 1 回だけ
    expect(closed).toBe(1);
  });

  test.each(["client", "server"] as const)(
    "messages and a stream reset asked before start() go out once connected (%s)",
    async (side) => {
      // Arrange: 開始前のペアと、受信の記録
      const pair = createIdlePair();
      const end = pair[side];
      const peer = pair[side === "client" ? "server" : "client"];
      try {
        const { done } = collectMessages(peer, 3);
        const send = (text: string, options = {}) =>
          end.send(1, WEBRTC_PPID.BINARY, Buffer.from(text), {
            ordered: true,
            ...options,
          });

        // Act: 接続の前に、信頼性の違う 3 件と、別のストリームのリセットを頼む
        const sending = [
          send("reliable"),
          send("no retransmission", { maxRetransmits: 0 }),
          send("lifetime", { expiry: Date.now() + 10_000 }),
        ];
        end.reconfigQueue.push(2);
        await end.transmitReconfigRequest();
        expect(end.isOutgoingResetPending(2)).toBe(true);
        await pair.connect();

        // Assert: 3 件とも届いて sent になり、リセットも完了する
        expect((await done).map(String)).toEqual([
          "reliable",
          "no retransmission",
          "lifetime",
        ]);
        expect(await Promise.all(sending)).toEqual(
          sending.map(() => SctpSendResult.sent),
        );
        await expect
          .poll(() => end.isOutgoingResetPending(2), { timeout: 2_000 })
          .toBe(false);
      } finally {
        await pair.stop();
      }
    },
  );
});
