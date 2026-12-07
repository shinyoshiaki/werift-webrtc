import * as dgram from "node:dgram";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { Connection } from "../../src/ice";
import type { IceOptions } from "../../src/iceBase";
import {
  getDefaultRouteAddresses,
  getServerRouteAddress,
} from "../../src/internal/defaultRoute";
import { HostLocalPreference } from "../../src/internal/hostPreference";
import {
  createLocalTurnServer,
  createSelectiveStunServer,
  createTestConnection,
  localTurnOptions,
  restartWithIceServers,
} from "../utils";

// UDP socket の connect() 先 (経路プローブの宛先) をすべて記録する
const probes = vi.hoisted(() => ({ targets: [] as string[] }));
vi.mock("node:dgram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dgram")>();
  const createSocket = ((...args: Parameters<typeof actual.createSocket>) => {
    const socket = actual.createSocket(...args);
    const connect = socket.connect.bind(socket) as (...a: unknown[]) => void;
    socket.connect = ((port: number, address?: unknown, ...rest: unknown[]) => {
      if (typeof address === "string") probes.targets.push(address);
      return connect(port, address, ...rest);
    }) as typeof socket.connect;
    return socket;
  }) as typeof actual.createSocket;
  return { ...actual, createSocket, default: { ...actual, createSocket } };
});

// DNS 問い合わせ (ホスト名と family) をすべて記録する。
// routes: 経路プローブ (node:dns/promises)、requests: STUN / TURN 送信 (node:dns)
const lookups = vi.hoisted(() => ({
  routes: [] as { host: string; family: unknown }[],
  requests: [] as { host: string; family: unknown }[],
}));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = ((host: string, options?: { family?: unknown }) => {
    lookups.routes.push({ host, family: options?.family });
    return (actual.lookup as (...a: unknown[]) => unknown)(host, options);
  }) as typeof actual.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } };
});
vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const lookup = ((host: string, options?: { family?: unknown }) => {
    lookups.requests.push({ host, family: options?.family });
    return (actual.promises.lookup as (...a: unknown[]) => unknown)(
      host,
      options,
    );
  }) as typeof actual.promises.lookup;
  const promises = { ...actual.promises, lookup };
  return { ...actual, promises, default: { ...actual, promises } };
});

const DEFAULT_STUN_HOST = "stun.l.google.com";
const UNRESOLVABLE_STUN: [string, number] = [
  "stun.werift-relay-only.invalid",
  3478,
];

/** 記録した DNS 問い合わせのうち `host` 宛てのもの (経路プローブと送信の両方) */
function lookupsOf(host: string) {
  return [...lookups.routes, ...lookups.requests].filter(
    (lookup) => lookup.host === host,
  );
}

/**
 * Shared Arrange: ループバック上の TURN server と、それを `turnHost`
 * (IP リテラルかホスト名) で指す TURN 設定。ポリシー (`forceTurn`) は
 * 各テストが決めるので、ここでは含めない (IPv4 のみで収集する)。
 */
async function createLoopbackTurn(turnHost = "127.0.0.1") {
  const server = await createLocalTurnServer("127.0.0.1");
  const { forceTurn: _policy, ...options } = localTurnOptions(server);
  return {
    server,
    turnOptions: {
      ...options,
      turnServer: [turnHost, options.turnServer[1]] as [string, number],
      useIpv6: false,
    },
  };
}

/** Shared Arrange: 候補収集を終えるまで待つ */
async function gather(connection: Connection) {
  await connection.gatherCandidates();
  await connection.waitForLocalCandidatesEnd();
}

function relayCandidates(connection: Connection) {
  return connection.localCandidates.filter(
    (candidate) => candidate.type === "relay",
  );
}

/** Shared Arrange: 受信したデータグラム数を数える UDP socket (STUN server の代わり) */
async function countingUdpServer(host: string) {
  const socket = dgram.createSocket("udp4");
  let received = 0;
  socket.on("message", () => {
    received++;
  });
  await new Promise<void>((resolve) => socket.bind(0, host, () => resolve()));
  return {
    received: () => received,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

describe("default-route probe", () => {
  beforeEach(() => {
    probes.targets = [];
  });

  test("probes the route to the configured server without sending to it", async () => {
    // Arrange: ループバック上の server
    const server = await countingUdpServer("127.0.0.1");

    try {
      // Act: server への経路の送信元を調べる
      const [address] = await getDefaultRouteAddresses(true, false, [
        "127.0.0.1",
      ]);
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Assert: server への経路の送信元 (ループバック) が既定経路になる
      expect(address).toBe("127.0.0.1");
      // Assert: プローブ先は server だけで、server にパケットは届かない
      expect(probes.targets).toEqual(["127.0.0.1"]);
      expect(server.received()).toBe(0);
    } finally {
      await server.close();
    }
  });

  test("a hostname is resolved in the probed family", async () => {
    // Act: ホスト名の server への経路を調べる
    const address = await getServerRouteAddress(4, ["localhost"]);

    // Assert: IPv4 で解決したアドレスへの経路の送信元になる
    expect(address).toBe("127.0.0.1");
  });

  test("the first server that resolves and has a route wins, in priority order", async () => {
    // Act: 解決できない server を先頭に置いて調べる
    const address = await getServerRouteAddress(4, [
      "werift-route-probe.invalid",
      "127.0.0.1",
    ]);

    // Assert: 次の server への経路が使われる
    expect(address).toBe("127.0.0.1");
  });

  test("a server of the other family gives no route", async () => {
    // Act: IPv4 リテラルの server で IPv6 の経路を調べる
    const address = await getServerRouteAddress(6, ["127.0.0.1"]);

    // Assert: 別ファミリーの server は対象にならず、どこにもプローブしない
    expect(address).toBeUndefined();
    expect(probes.targets).toEqual([]);
  });

  test("without a usable server there is no default route and no other address is probed", async () => {
    // Act: server なし / 解決できない server だけで調べる
    const none = await getDefaultRouteAddresses(true, true, []);
    const unresolved = await getDefaultRouteAddresses(true, true, [
      "werift-route-probe.invalid",
    ]);

    // Assert: 既定経路はなく、公開アドレスなどへのフォールバックのプローブもしない
    expect(none).toEqual([]);
    expect(unresolved).toEqual([]);
    expect(probes.targets).toEqual([]);
  });

  test("gathering without STUN / TURN servers probes no route", async () => {
    // Arrange: STUN / TURN server のない agent
    const connection = createTestConnection(true, {});

    try {
      // Act: candidate を収集する
      await connection.gatherCandidates();

      // Assert: 経路プローブは一度も行わない
      expect(probes.targets).toEqual([]);
      // Assert: 既定経路の区分の host candidate はない
      for (const candidate of connection.localCandidates) {
        expect((candidate.priority >> 8) & 0xffff).toBeLessThan(
          HostLocalPreference.defaultRoute,
        );
      }
    } finally {
      await connection.close();
    }
  });

  test("gathering probes only the configured STUN server", async () => {
    // Arrange: ループバック上の STUN server を設定した agent
    const stun = await createSelectiveStunServer("127.0.0.1");
    const connection = createTestConnection(true, {
      stunServer: stun.address,
      stunGatherTimeout: 1,
    });

    try {
      // Act: candidate を収集する
      await connection.gatherCandidates();
      await connection.waitForLocalCandidatesEnd();

      // Assert: プローブ先は設定した STUN server だけ
      expect(new Set(probes.targets)).toEqual(new Set(["127.0.0.1"]));
    } finally {
      await connection.close();
      await stun.close();
    }
  });
});

describe("relay-only gathering resolves no STUN host (#902)", () => {
  beforeEach(() => {
    probes.targets = [];
    lookups.routes = [];
    lookups.requests = [];
  });

  test("the built-in default STUN server is neither resolved nor probed", async () => {
    // Arrange: 既定 STUN が有効なまま、IP リテラルの TURN だけを設定した relay の agent
    const turn = await createLoopbackTurn();
    const connection = new Connection(true, {
      forceTurn: true,
      ...turn.turnOptions,
    });

    try {
      // Act: candidate を収集する
      await gather(connection);

      // Assert: 既定 STUN は設定上は残っている (relay → all の restart で使う)
      expect(connection.stunServers.map(([host]) => host)).toEqual([
        DEFAULT_STUN_HOST,
      ]);
      // Assert: 既定 STUN のホスト名は一度も名前解決されない
      expect(lookupsOf(DEFAULT_STUN_HOST)).toEqual([]);
      // Assert: 経路プローブ先は TURN の IP だけ
      expect(new Set(probes.targets)).toEqual(new Set(["127.0.0.1"]));
      // Assert: relay candidate は従来どおり 1 つ得られる
      expect(relayCandidates(connection)).toHaveLength(1);
    } finally {
      await connection.close();
      await turn.server.close();
    }
  });

  test("an explicit STUN host is not resolved while the TURN host is", async () => {
    // Arrange: 解決できない STUN ホストと、ホスト名で指す TURN を設定した relay の agent
    const turn = await createLoopbackTurn("localhost");
    const connection = createTestConnection(true, {
      forceTurn: true,
      ...turn.turnOptions,
      stunServer: UNRESOLVABLE_STUN,
    });

    try {
      // Act: candidate を収集する
      await gather(connection);

      // Assert: STUN ホストはどの経路でも名前解決されない
      expect(lookupsOf(UNRESOLVABLE_STUN[0])).toEqual([]);
      // Assert: TURN ホストは経路プローブと割り当ての両方で解決される
      expect(lookups.routes).toEqual([{ host: "localhost", family: 4 }]);
      expect(lookups.requests.map(({ host }) => host)).toContain("localhost");
      // Assert: relay candidate が得られる
      expect(relayCandidates(connection)).toHaveLength(1);
    } finally {
      await connection.close();
      await turn.server.close();
    }
  });

  test("a host configured as both STUN and TURN is still resolved for TURN", async () => {
    // Arrange: STUN と TURN に同じホスト名を設定した relay の agent
    const turn = await createLoopbackTurn("localhost");
    const connection = createTestConnection(true, {
      forceTurn: true,
      ...turn.turnOptions,
      stunServer: ["localhost", 3478],
    });

    try {
      // Act: candidate を収集する
      await gather(connection);

      // Assert: そのホストは TURN として経路プローブの対象になる (除外しすぎない)
      expect(lookups.routes).toEqual([{ host: "localhost", family: 4 }]);
      expect(new Set(probes.targets)).toEqual(new Set(["127.0.0.1"]));
      // Assert: relay candidate が得られる
      expect(relayCandidates(connection)).toHaveLength(1);
    } finally {
      await connection.close();
      await turn.server.close();
    }
  });

  test('the "all" policy still probes the STUN host before the TURN host', async () => {
    // Arrange: 解決できない STUN ホストとホスト名の TURN を設定した all の agent
    const turn = await createLoopbackTurn("localhost");
    const connection = createTestConnection(true, {
      ...turn.turnOptions,
      stunServer: UNRESOLVABLE_STUN,
      stunGatherTimeout: 1,
    });

    try {
      // Act: candidate を収集する
      await gather(connection);

      // Assert: 経路プローブは従来どおり STUN → TURN の順に名前解決する
      expect(lookups.routes.map(({ host }) => host)).toEqual([
        UNRESOLVABLE_STUN[0],
        "localhost",
      ]);
    } finally {
      await connection.close();
      await turn.server.close();
    }
  });

  test("with IPv4 and IPv6 enabled no family resolves the STUN host", async () => {
    // Arrange: IPv4 / IPv6 を有効にした relay と all の agent (同じ STUN / TURN 設定)
    const turn = await createLoopbackTurn();
    const options: Partial<IceOptions> = {
      ...turn.turnOptions,
      stunServer: UNRESOLVABLE_STUN,
      useIpv4: true,
      useIpv6: true,
      stunGatherTimeout: 1,
    };
    const relay = createTestConnection(true, { ...options, forceTurn: true });
    const all = createTestConnection(true, options);

    try {
      // Act: relay の agent で candidate を収集する
      await gather(relay);

      // Assert: どちらの family でも STUN ホストの名前解決は 0 回
      expect(lookupsOf(UNRESOLVABLE_STUN[0])).toEqual([]);

      // Act: 比較のため all の agent で candidate を収集する
      await gather(all);

      // Assert: all では family ごとに STUN ホストを名前解決する (記録が機能している)
      expect(
        lookups.routes
          .filter(({ host }) => host === UNRESOLVABLE_STUN[0])
          .map(({ family }) => family)
          .sort(),
      ).toEqual([4, 6]);
    } finally {
      await relay.close();
      await all.close();
      await turn.server.close();
    }
  });

  describe("across an ICE restart", () => {
    test("relay stays relay: the next generation resolves no STUN host either", async () => {
      // Arrange: 解決できない STUN ホストを設定した relay の agent が一度収集済み
      const turn = await createLoopbackTurn();
      const connection = createTestConnection(true, {
        forceTurn: true,
        ...turn.turnOptions,
        stunServer: UNRESOLVABLE_STUN,
      });

      try {
        await gather(connection);

        // Act: ICE restart して次の世代を収集する
        await connection.restart();
        await gather(connection);

        // Assert: どちらの世代でも STUN ホストは名前解決されない
        expect(lookupsOf(UNRESOLVABLE_STUN[0])).toEqual([]);
        expect(relayCandidates(connection)).toHaveLength(1);
      } finally {
        await connection.close();
        await turn.server.close();
      }
    });

    test("all → relay: the relay generation resolves no STUN host", async () => {
      // Arrange: 解決できない STUN ホストを設定した all の agent が一度収集済み
      const turn = await createLoopbackTurn();
      const connection = createTestConnection(true, {
        ...turn.turnOptions,
        stunServer: UNRESOLVABLE_STUN,
        stunGatherTimeout: 1,
      });

      try {
        await gather(connection);
        // Assert: all の世代では STUN ホストを経路プローブで名前解決している
        expect(
          lookups.routes.filter(({ host }) => host === UNRESOLVABLE_STUN[0]),
        ).not.toEqual([]);
        lookups.routes = [];
        lookups.requests = [];

        // Act: 同じ server のまま relay に切り替えて ICE restart し、次の世代を収集する
        // (setIceServers は server 設定を置き換えるので、server も渡し直す)
        await restartWithIceServers(connection, {
          ...turn.turnOptions,
          stunServer: UNRESOLVABLE_STUN,
          forceTurn: true,
        });
        await connection.waitForLocalCandidatesEnd();

        // Assert: relay の世代では STUN ホストを名前解決しない
        expect(lookupsOf(UNRESOLVABLE_STUN[0])).toEqual([]);
        expect(relayCandidates(connection)).toHaveLength(1);
      } finally {
        await connection.close();
        await turn.server.close();
      }
    });

    test("relay → all: the STUN host is probed again", async () => {
      // Arrange: 解決できない STUN ホストを設定した relay の agent が一度収集済み
      const turn = await createLoopbackTurn();
      const connection = createTestConnection(true, {
        forceTurn: true,
        ...turn.turnOptions,
        stunServer: UNRESOLVABLE_STUN,
        stunGatherTimeout: 1,
      });

      try {
        await gather(connection);
        // Assert: relay の世代では STUN ホストを名前解決していない
        expect(lookupsOf(UNRESOLVABLE_STUN[0])).toEqual([]);

        // Act: 同じ server のまま all に切り替えて ICE restart し、次の世代を収集する
        // (setIceServers は server 設定を置き換えるので、server も渡し直す)
        await restartWithIceServers(connection, {
          ...turn.turnOptions,
          stunServer: UNRESOLVABLE_STUN,
          forceTurn: false,
        });
        await connection.waitForLocalCandidatesEnd();

        // Assert: all の世代では STUN ホストが再び経路プローブの対象になる
        expect(lookups.routes.map(({ host }) => host)).toContain(
          UNRESOLVABLE_STUN[0],
        );
      } finally {
        await connection.close();
        await turn.server.close();
      }
    });
  });
});
