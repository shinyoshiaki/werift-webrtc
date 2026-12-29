import type { Address } from "../../../common/src";
import {
  allocateTwiceOnOnePort,
  createTestConnection,
  createTurnClientPair,
  exchangeOverTurnRequests,
} from "../utils";

/**
 * Opt-in interop against coturn in Docker: `npm run test:coturn`
 * (scripts/run-coturn.sh sets COTURN_HOST). Skipped without COTURN_HOST.
 */
const coturnHost = process.env.COTURN_HOST;
const describeCoturn = coturnHost ? describe : describe.skip;

describeCoturn("coturn interop (opt-in via COTURN_HOST)", () => {
  const server = {
    address: [coturnHost!, Number(process.env.COTURN_PORT)] as Address,
    username: process.env.COTURN_USERNAME ?? "username",
    password: process.env.COTURN_PASSWORD ?? "password",
  };

  test.each(["udp", "tcp"] as const)(
    "%s: Allocate / Refresh / CreatePermission / ChannelBind が RFC 5389 形式の署名で通り、ChannelData が届く",
    async (transport) => {
      // Arrange: coturn に TURN client を 2 つ allocation する
      const { sender, receiver } = await createTurnClientPair(
        server,
        transport,
      );

      try {
        // Act: 認証付き request を一通り送り、ChannelData を送る
        const received = exchangeOverTurnRequests(
          sender,
          receiver,
          `coturn-${transport}`,
        );

        // Assert: データが届き、PASSWORD-ALGORITHMS のない challenge なので MESSAGE-INTEGRITY のまま署名している
        await expect(received).resolves.toBe(`coturn-${transport}`);
        expect(sender.passwordAlgorithm).toBeUndefined();
        expect(receiver.passwordAlgorithm).toBeUndefined();
      } finally {
        await sender.close();
        await receiver.close();
      }
    },
    60_000,
  );

  test.each(["udp", "tcp"] as const)(
    "%s: close() が Allocation を削除し、同じポートで再 Allocate できる",
    async (transport) => {
      // Arrange: coturn 4.19.2 は成功を返した約 1 秒後に削除するので猶予を置く (既定の LIFETIME は 600 秒)
      const deletionGraceMs = 5_000;

      // Act: 同じ UDP ポート (TCP は接続ごとのポート) で Allocate と close を 2 回行う
      const { deletions, ports, portRange } = await allocateTwiceOnOnePort(
        server,
        transport,
        { deletionGraceMs },
      );

      // Assert: Refresh(LIFETIME=0) が毎回成功し、2 回目は LIFETIME の満了を待たずに通る
      expect(deletions).toEqual([["success"], ["success"]]);
      expect(ports).toEqual(
        transport === "udp" ? [portRange[0], portRange[0]] : [],
      );
    },
    60_000,
  );

  test("ICE forceTurn relay connects through coturn and exchanges data both ways", async () => {
    // Arrange: 両端とも coturn の relay のみ
    const options = {
      stunServer: undefined,
      turnServer: server.address,
      turnUsername: server.username,
      turnPassword: server.password,
      turnTransport: "udp" as const,
      forceTurn: true,
    };
    const a = createTestConnection(true, options);
    const b = createTestConnection(false, options);

    try {
      // Act: 候補収集 → relay 候補だけ交換 → 接続
      await a.gatherCandidates();
      await b.gatherCandidates();
      b.remoteCandidates = a.localCandidates.filter(
        (candidate) => candidate.type === "relay",
      );
      b.remoteUsername = a.localUsername;
      b.remotePassword = a.localPassword;
      a.remoteCandidates = b.localCandidates.filter(
        (candidate) => candidate.type === "relay",
      );
      a.remoteUsername = b.localUsername;
      a.remotePassword = b.localPassword;
      await Promise.all([a.connect(), b.connect()]);

      // Assert: relay 同士で接続し、双方向にデータが届く
      expect(a.nominated?.localCandidate.type).toBe("relay");
      expect(b.nominated?.localCandidate.type).toBe("relay");
      await a.send(Buffer.from("howdee-over-coturn"));
      expect((await b.onData.asPromise())[0].toString()).toBe(
        "howdee-over-coturn",
      );
      await b.send(Buffer.from("gotcha-over-coturn"));
      expect((await a.onData.asPromise())[0].toString()).toBe(
        "gotcha-over-coturn",
      );
    } finally {
      await a.close();
      await b.close();
    }
  }, 60_000);
});
