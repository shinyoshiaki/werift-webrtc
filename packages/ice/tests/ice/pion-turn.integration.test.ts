import type { Address } from "../../../common/src";
import { createTurnClient } from "../../src/turn/protocol";
import {
  allocateTwiceOnOnePort,
  createTestConnection,
  createTurnClientPair,
  exchangeOverTurnRequests,
} from "../utils";

/**
 * Opt-in interop against a third-party pion TURN server.
 *
 * Gate: set PION_TURN_HOST (and usually PION_TURN_PORT / credentials).
 * Recommended (starts UDP + TCP servers; trap always downs compose):
 *   npm run test:pion-turn --workspace packages/ice
 * Manual:
 *   eval "$(./packages/ice/scripts/run-pion-turn.sh --print-env)"
 *   npm test --workspace packages/ice -- pion-turn
 *   ./packages/ice/scripts/run-pion-turn.sh --down
 *
 * TCP control-connection test: additionally set PION_TURN_TCP_PORT to the port of
 * a pion TURN TCP server (docker/pion-turn-tcp, run with TCP_PORT=<port>).
 *
 * Without PION_TURN_HOST this suite is skipped so default CI stays green.
 */
const pionHost = process.env.PION_TURN_HOST;
const pionPort = Number(process.env.PION_TURN_PORT ?? "3478");
const pionUsername = process.env.PION_TURN_USERNAME ?? "username";
const pionPassword = process.env.PION_TURN_PASSWORD ?? "password";
const pionTcpPort = Number(process.env.PION_TURN_TCP_PORT);
const describePion = pionHost ? describe : describe.skip;
const describePionTcp = pionHost && pionTcpPort ? describe : describe.skip;

describePion("pion TURN interop (opt-in via PION_TURN_HOST)", () => {
  const turnServer: Address = [pionHost!, pionPort];

  test("ICE forceTurn relay connects through pion and exchanges data both ways", async () => {
    // Arrange: 両端とも pion TURN の relay のみ
    const connectionOptions = {
      stunServer: undefined,
      turnServer,
      turnUsername: pionUsername,
      turnPassword: pionPassword,
      turnTransport: "udp" as const,
      forceTurn: true,
    };
    const a = createTestConnection(true, connectionOptions);
    const b = createTestConnection(false, connectionOptions);

    try {
      // Act: 候補収集 → relay のみ交換 → 接続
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

      // Assert: relay 候補が得られている
      expect(a.localCandidates.length).toBeGreaterThan(0);
      expect(b.localCandidates.length).toBeGreaterThan(0);
      expect(
        a.localCandidates.every((candidate) => candidate.type === "relay"),
      ).toBe(true);
      expect(
        b.localCandidates.every((candidate) => candidate.type === "relay"),
      ).toBe(true);

      // Act: ICE 接続
      await Promise.all([a.connect(), b.connect()]);

      // Assert: nominated が relay 同士
      expect(a.nominated?.localCandidate.type).toBe("relay");
      expect(a.nominated?.remoteCandidate.type).toBe("relay");
      expect(b.nominated?.localCandidate.type).toBe("relay");
      expect(b.nominated?.remoteCandidate.type).toBe("relay");

      // Act / Assert: 双方向データ
      await a.send(Buffer.from("howdee-over-pion"));
      let [data] = await b.onData.asPromise();
      expect(data.toString()).toBe("howdee-over-pion");

      await b.send(Buffer.from("gotcha-over-pion"));
      [data] = await a.onData.asPromise();
      expect(data.toString()).toBe("gotcha-over-pion");
    } finally {
      await a.close();
      await b.close();
    }
  }, 60_000);

  test("createTurnClient pair can ChannelBind and exchange ChannelData via pion", async () => {
    // Arrange: TURN client を 2 つ allocation
    const receiver = await createTurnClient(
      {
        address: turnServer,
        username: pionUsername,
        password: pionPassword,
      },
      { transport: "udp" },
    );
    const sender = await createTurnClient(
      {
        address: turnServer,
        username: pionUsername,
        password: pionPassword,
      },
      { transport: "udp" },
    );

    try {
      // Act: 相互 ChannelBind
      await sender.getChannel(receiver.relayedAddress);
      await receiver.getChannel(sender.relayedAddress);

      const received = new Promise<string>((resolve) => {
        receiver.onData.subscribe((data) => {
          resolve(data.toString());
        });
      });

      // Act: ChannelData 送信
      await sender.sendData(
        Buffer.from("pion-channel-data"),
        receiver.relayedAddress,
      );

      // Assert
      await expect(received).resolves.toBe("pion-channel-data");
    } finally {
      await sender.close();
      await receiver.close();
    }
  }, 60_000);
});

describePion(
  "pion TURN long-term credentials (opt-in via PION_TURN_HOST)",
  () => {
    test.each(["udp", "tcp"] as const)(
      "%s: Allocate / Refresh / CreatePermission / ChannelBind が RFC 5389 形式の署名で通り、ChannelData が届く",
      async (transport) => {
        // Arrange: pion に TURN client を 2 つ allocation する (TCP は PION_TURN_TCP_PORT のサーバー)
        if (transport === "tcp" && !pionTcpPort) return;
        const { sender, receiver } = await createTurnClientPair(
          {
            address: [pionHost!, transport === "tcp" ? pionTcpPort : pionPort],
            username: pionUsername,
            password: pionPassword,
          },
          transport,
        );

        try {
          // Act: 認証付き request を一通り送り、ChannelData を送る
          const received = exchangeOverTurnRequests(
            sender,
            receiver,
            `pion-${transport}`,
          );

          // Assert: データが届き、PASSWORD-ALGORITHMS のない challenge なので MESSAGE-INTEGRITY のまま署名している
          await expect(received).resolves.toBe(`pion-${transport}`);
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
      "%s: close() が Allocation を削除し、同じポートですぐ再 Allocate できる",
      async (transport) => {
        // Arrange: TCP は PION_TURN_TCP_PORT のサーバーを使う
        if (transport === "tcp" && !pionTcpPort) return;

        // Act: 同じ UDP ポート (TCP は接続ごとのポート) で Allocate と close を 2 回行う
        const { deletions, ports, portRange } = await allocateTwiceOnOnePort(
          {
            address: [pionHost!, transport === "tcp" ? pionTcpPort : pionPort],
            username: pionUsername,
            password: pionPassword,
          },
          transport,
        );

        // Assert: Refresh(LIFETIME=0) が毎回成功し、2 回目も 437 にならない
        expect(deletions).toEqual([["success"], ["success"]]);
        expect(ports).toEqual(
          transport === "udp" ? [portRange[0], portRange[0]] : [],
        );
      },
      60_000,
    );
  },
);

describePionTcp(
  "pion TURN interop over TCP (opt-in via PION_TURN_TCP_PORT)",
  () => {
    test("createTurnClient pair over TCP can ChannelBind and exchange ChannelData via pion", async () => {
      // Arrange: TCP 制御接続で TURN client を 2 つ allocation
      const turnServer: Address = [pionHost!, pionTcpPort];
      const config = {
        address: turnServer,
        username: pionUsername,
        password: pionPassword,
      };
      const receiver = await createTurnClient(config, { transport: "tcp" });
      const sender = await createTurnClient(config, { transport: "tcp" });

      try {
        // Act: 相互 ChannelBind
        await sender.getChannel(receiver.relayedAddress);
        await receiver.getChannel(sender.relayedAddress);

        const received = new Promise<string>((resolve) => {
          receiver.onData.subscribe((data) => {
            resolve(data.toString());
          });
        });

        // Act: ChannelData 送信
        await sender.sendData(
          Buffer.from("pion-channel-data-tcp"),
          receiver.relayedAddress,
        );

        // Assert: TCP 経由でも ChannelData が届く
        await expect(received).resolves.toBe("pion-channel-data-tcp");
      } finally {
        await sender.close();
        await receiver.close();
      }
    }, 60_000);
  },
);
