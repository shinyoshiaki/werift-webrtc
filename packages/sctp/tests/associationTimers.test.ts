import { describe, expect, test, vi } from "vitest";
import {
  DataChunk,
  ForwardTsnChunk,
  InitAckChunk,
  InitChunk,
  parsePacket,
  serializePacket,
} from "../src/chunk";
import { SCTP_STATE } from "../src/const";
import { SctpAssociation, type SctpEvent, SctpPacketKind } from "../src/sctp";
import { SCTP } from "../src/socket";
import { createMockSctp, disposeMockSctp, settle } from "./utils";

/** Arrange: two associations on one hand-driven clock, without any I/O. */
function createPair() {
  const clock = { now: 1_000 };
  const create = (isServer: boolean) => {
    const association = new SctpAssociation({
      isServer,
      now: () => clock.now,
      monotonicNow: () => clock.now,
    });
    association.setRemotePort(5000);
    return { association, events: [] as SctpEvent[], packets: [] as Buffer[] };
  };
  const client = create(false);
  const server = create(true);
  type End = typeof client;

  /** Takes every output of `end`, keeping the events and packets. */
  const drain = (end: End) => {
    for (;;) {
      const event = end.association.pollEvent();
      if (event) {
        end.events.push(event);
        continue;
      }
      const packet = end.association.pollPacket();
      if (!packet) {
        if (end.association.hasEvent) continue;
        return;
      }
      if (end.association.polledPacketKind === SctpPacketKind.transmission) {
        end.association.packetSent();
      }
      end.packets.push(packet);
    }
  };
  const receive = (end: End, packet: Buffer) => {
    let rest = end.association.receive(packet);
    while (rest) rest = end.association.resumeReceive(rest);
    drain(end);
  };
  /** Delivers both ways, and the SACKs owed, until nothing is on its way. */
  const carry = () => {
    for (let turn = 0; turn < 100; turn++) {
      for (const [from, to] of [
        [client, server],
        [server, client],
      ]) {
        drain(from);
        for (const packet of from.packets.splice(0)) receive(to, packet);
        from.association.handleTurnEnd();
        drain(from);
      }
    }
  };
  const connect = () => {
    server.association.start(5000);
    client.association.start(5000);
    carry();
  };
  return { clock, client, server, drain, receive, carry, connect };
}

const states = (events: SctpEvent[]) =>
  events.flatMap((e) => (e.type === "state" ? [e.state] : []));

const send = (association: SctpAssociation, expiry?: number) =>
  association.send(0, 53, Buffer.from("data"), expiry, undefined, true);

describe("sctp association timers and lifecycle", () => {
  test("no timer waits while the ABORT of a stop() is pending in the transport", () => {
    // Arrange: 確認応答のない DATA があり、T3 が動いている
    const { clock, client, drain, connect } = createPair();
    connect();
    send(client.association);
    drain(client);
    expect(client.association.nextTimeoutAt).toBeDefined();

    // Act: stop を始めて、CLOSED にする前に RTO を超えて時間を進める
    client.association.beginStop();
    clock.now += 100_000;
    client.association.handleTimeout();

    // Assert: 過去の期限が残らず、host は起こされない
    expect(client.association.nextTimeoutAt).toBeUndefined();
    expect(client.association.nextTimerAt).toBeUndefined();
  });

  test.each([0.5, 100.5])(
    "a lifetime of %s ms expires when the host advances to nextTimeoutAt",
    (lifetime) => {
      // Arrange: 受信窓が 0 で DATA が queue に残り、期限 timer だけが待つ
      const { clock, client, drain, connect } = createPair();
      connect();
      Object.assign(client.association, { peerAdvertisedRwnd: 0 });
      send(client.association);
      drain(client);
      send(client.association, clock.now + lifetime);

      // Act: nextTimeoutAt へ進めることを繰り返す
      let steps = 0;
      const settled = () =>
        client.events.some(
          (e) => e.type === "sendResult" && e.result === "abandoned",
        );
      while (!settled() && steps++ < 10) {
        clock.now = Math.max(clock.now, client.association.nextTimeoutAt!);
        client.association.handleTimeout();
        drain(client);
      }

      // Assert: 有限の回数で破棄される
      expect(settled()).toBe(true);
    },
  );

  test("start() after close() sends nothing and the association stays closed", () => {
    // Arrange: 開始前に閉じる
    const { client, drain } = createPair();
    client.association.close();
    drain(client);
    client.packets.length = 0;

    // Act: 開始する
    client.association.start(5000);
    drain(client);

    // Assert: INIT も timer もなく、closed のまま
    expect(client.packets).toEqual([]);
    expect(states(client.events)).toEqual(["closed"]);
    expect(client.association.associationState).toBe(SCTP_STATE.CLOSED);
    expect(client.association.nextTimeoutAt).toBeUndefined();
  });

  test("closed is reported once", () => {
    // Arrange: 接続済み
    const { client, drain, connect } = createPair();
    connect();

    // Act: 2 回閉じる
    client.association.close();
    client.association.close();
    drain(client);

    // Assert: closed は 1 回だけ
    expect(states(client.events).filter((s) => s === "closed")).toHaveLength(1);
  });

  test.each(["client", "server"] as const)(
    "a reset asked before the handshake is sent once connected (%s)",
    (side) => {
      // Arrange: 接続前にリセットを頼む
      const pair = createPair();
      const end = pair[side];
      end.association.resetStreams([1]);

      // Act: 接続する
      pair.connect();

      // Assert: 相手が受け付けて完了する
      expect(end.events).toContainEqual({
        type: "streamsReset",
        streamIds: [1],
        direction: "outgoing",
      });
      expect(end.association.isOutgoingResetPending(1)).toBe(false);
    },
  );

  test.each(["client", "server"] as const)(
    "a message sent before the handshake is delivered and a later reset completes (%s first)",
    (side) => {
      // Arrange: 開始前に送り、そのパケットは失われる
      const pair = createPair();
      const end = pair[side];
      const peer = pair[side === "client" ? "server" : "client"];
      send(end.association);
      pair.drain(end);
      end.packets.length = 0;

      // Act: 接続して再送を待ち、その後でリセットする
      pair.connect();
      for (let i = 0; i < 3; i++) {
        pair.clock.now += 5_000;
        end.association.handleTimeout();
        pair.carry();
      }
      end.association.resetStreams([0]);
      pair.carry();

      // Assert: メッセージは相手に 1 回届き、リセットも完了する
      expect(peer.events.filter((e) => e.type === "message")).toHaveLength(1);
      expect(end.association.isOutgoingResetPending(0)).toBe(false);
    },
  );

  test.each(
    (["client", "server"] as const).flatMap((side) =>
      (["reliable", "maxRetransmits: 0", "lifetime"] as const).map(
        (reliability) => [side, reliability] as const,
      ),
    ),
  )(
    "a message sent before the handshake is sent once connected (%s, %s)",
    (side, reliability) => {
      // Arrange: server は開始済みで COOKIE ECHO をまだ受けていない
      const pair = createPair();
      const end = pair[side];
      const peer = pair[side === "client" ? "server" : "client"];
      pair.server.association.start(5000);
      const id = end.association.send(
        0,
        53,
        Buffer.from("early"),
        reliability === "lifetime" ? pair.clock.now + 500 : undefined,
        reliability === "maxRetransmits: 0" ? 0 : undefined,
        true,
      );
      pair.drain(end);
      expect(end.packets).toEqual([]);

      // Act: 時間を進めずに接続する
      pair.client.association.start(5000);
      pair.carry();

      // Assert: 再送を待たずに届き、sent になる
      expect(peer.events.filter((e) => e.type === "message")).toHaveLength(1);
      expect(end.events).toContainEqual({
        type: "sendResult",
        id,
        result: "sent",
      });
    },
  );

  test("an empty send() with an out-of-range argument is rejected", () => {
    // Arrange: 接続済み
    const { client, connect } = createPair();
    connect();
    const before = client.association.nextSendId;

    // Act / Assert: 早期の sent にせず拒否し、ID を使わない
    expect(() =>
      client.association.send(
        70_000,
        53,
        Buffer.alloc(0),
        undefined,
        undefined,
        true,
      ),
    ).toThrow(RangeError);
    expect(client.association.nextSendId).toBe(before);
  });

  test("a FORWARD-TSN that arrives before the peer's INIT is ignored", () => {
    // Arrange: 開始しただけで、INIT ACK を受け取っていない initiator
    const { client, drain, receive } = createPair();
    client.association.start(5000);
    drain(client);
    const tag = (client.association as any).localVerificationTag;
    const forward = new ForwardTsnChunk(0, undefined);
    forward.cumulativeTsn = 7;

    // Act: FORWARD-TSN が届く
    receive(client, serializePacket(5000, 5000, tag, forward));

    // Assert: 数え始める TSN はまだない
    expect((client.association as any).lastReceivedTsn).toBeUndefined();
  });

  test("every INIT ACK before the association is up announces the same Initial TSN", () => {
    // Arrange: PR-SCTP を告げる INIT に答えた responder
    const { clock, server, drain, receive, client } = createPair();
    client.association.start(5000);
    drain(client);
    const [init] = client.packets.splice(0);
    server.association.start(5000);
    receive(server, init);

    // Act: 確立前に再送しないメッセージを送り、T3 で破棄させてから、同じ INIT がもう一度届く
    server.association.send(0, 53, Buffer.from("x"), undefined, 0, true);
    drain(server);
    clock.now += 10_000;
    server.association.handleTimeout();
    drain(server);
    receive(server, init);

    // Assert: 2 つの INIT ACK の Initial TSN は同じ
    const announced = server.packets.flatMap((packet) =>
      parsePacket(packet)[3].flatMap((c) =>
        c instanceof InitAckChunk ? [c.initialTsn] : [],
      ),
    );
    expect(announced).toHaveLength(2);
    expect(announced[1]).toBe(announced[0]);
  });

  test.each(["no INIT", "COOKIE-WAIT after the peer's INIT", "CLOSED"])(
    "DATA that arrives before the handshake fixed the peer's TSN is ignored (%s)",
    (when) => {
      // Arrange: 開始しただけの initiator。条件によって相手の INIT だけを受け取る
      const { client, server, drain, receive } = createPair();
      const end = when === "CLOSED" ? server : client;
      end.association.start(5000);
      drain(end);
      if (when !== "no INIT") {
        const init = new InitChunk();
        init.initiateTag = 0x1234;
        init.advertisedRwnd = 131072;
        init.outboundStreams = 16;
        init.inboundStreams = 16;
        init.initialTsn = 7;
        receive(end, serializePacket(5000, 5000, 0, init));
      }
      const chunk = new DataChunk(0x06, undefined);
      chunk.tsn = 7;
      chunk.userData = Buffer.from("x");
      const tag = (end.association as any).localVerificationTag;
      const packet = serializePacket(5000, 5000, tag, chunk);

      // Act: 分割の先頭の DATA が 2 回届く
      // Assert: 例外にならず、再構成に残らない
      expect(() => {
        receive(end, packet);
        receive(end, packet);
      }).not.toThrow();
      expect((end.association as any).inboundStreams.size).toBe(0);
    },
  );

  test.each([
    { port: 5000, remotePort: 70_000 },
    { port: 70_000, remotePort: 5000 },
  ])(
    "a port that cannot be written loses the packets and nothing throws (%s)",
    async ({ port, remotePort }) => {
      // Arrange: ヘッダに書けない port の client
      vi.useFakeTimers();
      const transport = { send: vi.fn(async () => {}), close: vi.fn() };
      const sctp = SCTP.client(transport, port);
      try {
        // Act: 開始し、T1 が何度も満了してから stop する
        await sctp.start(remotePort);
        await vi.advanceTimersByTimeAsync(10_000);
        await sctp.stop();

        // Assert: 何も送らず、例外もなく closed になる
        expect(transport.send).not.toHaveBeenCalled();
        expect(sctp.state).toBe("closed");
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
