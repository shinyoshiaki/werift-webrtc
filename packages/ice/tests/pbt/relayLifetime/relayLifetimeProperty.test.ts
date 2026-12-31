import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Address, Event } from "../../../../common/src";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  TransactionCancelled,
  TransactionTimeout,
} from "../../../src/exceptions";
import type { IceOptions } from "../../../src/iceBase";
import {
  type createStunOverTurnClient,
  StunOverTurnProtocol,
  type TurnProtocol,
} from "../../../src/turn/protocol";
import { createTestConnection } from "../../utils";

/**
 * The lifetime of TURN allocations across generations: a relay-only
 * `Connection` runs a random sequence of `gatherCandidates()`, `restart()`,
 * `close()` and waits (also after a close), while each UDP / TCP allocation
 * succeeds, fails or is never answered at a random time.
 *
 * - R1: once closed and settled, whatever was called after the close, no
 *   allocation, protocol or timer is left.
 * - R2: before the close, a settled agent holds only the allocations of its
 *   protocols: one per server entry, or two for a UDP entry whose TCP
 *   fallback starts early and is not left out for a TCP entry of the server.
 * - R3: candidates are emitted only for the current generation, and never
 *   after a close.
 * - R4: end-of-candidates comes once for a generation whose gathering ran to
 *   its end, and never twice.
 * - R5: a server's failure is reported at most once per generation and never
 *   after a close.
 *
 * CI runs `WERIFT_ICE_RELAY_LIFETIME_SEEDS` (default 300) seeds of
 * `WERIFT_ICE_RELAY_LIFETIME_STEPS` (default 10) operations from
 * `WERIFT_ICE_RELAY_LIFETIME_SEED` (default 1). Fake timers: no retry.
 */
const { cases, steps, title, replay, seedSelected } = propertySeeds(
  "WERIFT_ICE_RELAY_LIFETIME",
  { seeds: 300, steps: 10 },
);

type Attempt = typeof createStunOverTurnClient;
const allocate = vi.hoisted(() => ({ attempt: undefined as unknown }));
vi.mock("../../../src/turn/protocol", async (original) => ({
  ...(await original<object>()),
  createStunOverTurnClient: (...args: Parameters<Attempt>) =>
    (allocate.attempt as Attempt)(...args),
}));

/** Longer than any attempt, fallback delay and release drawn below. */
const SETTLE_MS = 30_000;
const OPERATIONS = ["gather", "restart", "close", "wait"] as const;
type Operation = (typeof OPERATIONS)[number];

function drawScene(random: SeededRandom) {
  const options: Partial<IceOptions> = {
    turnTcpFallbackDelayMs: random.pick([undefined, false, 0, 50, 700]),
    nomination: random.chance(0.3) ? "regular" : undefined,
    portRange: random.chance(0.3) ? [40_000, 40_100] : undefined,
  };
  const servers = Array.from({ length: random.int(1, 3) }, (_, index) => ({
    host: `192.0.2.${index + 1}`,
    alsoTcp: random.chance(0.2),
  }));
  const operations = Array.from({ length: steps }, () => {
    const roll = random.next();
    const operation: Operation =
      roll < 0.35
        ? "gather"
        : roll < 0.55
          ? "restart"
          : roll < 0.62
            ? "close"
            : "wait";
    return {
      operation,
      /** Time after the operation: often none, sometimes past every attempt. */
      waitMs: random.pick([
        () => 0,
        () => random.int(1, 100),
        () => random.int(100, 1_500),
        () => (random.chance(0.3) ? SETTLE_MS : random.int(1, 8_000)),
      ])(),
    };
  });
  return { options, servers, operations };
}

type Scene = ReturnType<typeof drawScene>;

/** The most allocations a settled generation of `scene` may hold (R2). */
function allocationLimit({ options, servers }: Scene) {
  const both =
    options.nomination !== "regular" &&
    options.turnTcpFallbackDelayMs !== false;
  return servers.reduce(
    (total, { alsoTcp }) => total + (alsoTcp || both ? 2 : 1),
    0,
  );
}

/** The TURN servers: how each allocation ends is drawn when it starts. */
function createAllocator(random: SeededRandom) {
  /** Allocations handed out and not closed. */
  const live = new Set<StunOverTurnProtocol>();
  let port = 50_000;
  const attempt: Attempt = (_server, { transport = "udp", signal } = {}) => {
    const allocated = ++port;
    const outcome = random.pick(["success", "success", "failure", "never"]);
    const after = random.chance(0.3) ? random.int(0, 4) : random.int(1, 7_000);
    // DNS の解決中は、中止してもすぐには終わらない
    const heedsAbort = random.chance(0.7);
    const releaseMs = random.chance(0.5) ? 0 : random.int(1, 500);
    return new Promise<StunOverTurnProtocol>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        reject(new TransactionCancelled());
      };
      const settle = () => {
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) return reject(new TransactionCancelled());
        if (outcome !== "success") {
          return reject(new TransactionTimeout());
        }
        const protocol: StunOverTurnProtocol = new StunOverTurnProtocol({
          transport: { type: transport },
          relayedAddress: ["203.0.113.1", allocated] as Address,
          mappedAddress: ["198.51.100.1", allocated] as Address,
          transactions: {},
          onData: new Event(),
          onAllocationLost: new Event(),
          assertUsable: () => {},
          sendData: async () => {},
          close: async () => {
            live.delete(protocol);
            await new Promise((done) => setTimeout(done, releaseMs));
          },
        } as unknown as TurnProtocol);
        live.add(protocol);
        resolve(protocol);
      };
      // 無応答の Allocate は、再送が尽きると失敗する
      const timer = setTimeout(settle, outcome === "never" ? 6_350 : after);
      if (heedsAbort) {
        if (signal?.aborted) cancel();
        else signal?.addEventListener("abort", cancel, { once: true });
      }
    });
  };
  return { attempt, live };
}

describe("relay lifetime: model property", propertyOptions(), () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(cases)(
    title("no allocation outlives its generation or the agent"),
    async ({ seed }) => {
      // Arrange: relay だけを使う agent と、結果と時刻を乱数で決める TURN サーバー
      const random = seededRandom(seed);
      const scene = drawScene(random);
      const allocator = createAllocator(random);
      allocate.attempt = allocator.attempt;
      const connection = createTestConnection(true, {
        ...scene.options,
        forceTurn: true,
        useIpv6: false,
        turnServers: scene.servers.flatMap(({ host, alsoTcp }) =>
          (alsoTcp ? (["udp", "tcp"] as const) : (["udp"] as const)).map(
            (transport) => ({
              address: [host, 3478] as Address,
              username: "user",
              password: "password",
              transport,
            }),
          ),
        ),
      });
      const trace: string[] = [];
      const why = () =>
        `${replay(seed)}; ${JSON.stringify(scene)}; ${trace.join(" ")}`;
      let closed = false;
      const gathered = new Set<number>();
      const ends = new Map<number, number>();
      const candidates: { generation?: number; current: number }[] = [];
      const errors = new Map<string, number>();
      const eventsAfterClose: string[] = [];
      connection.onIceCandidate.subscribe((candidate) => {
        const current = connection.generation;
        if (closed) eventsAfterClose.push("candidate");
        if (candidate) {
          candidates.push({ generation: candidate.generation, current });
        }
      });
      connection.onIceCandidateError.subscribe(({ server, generation }) => {
        if (closed) eventsAfterClose.push("error");
        const transport = server.kind === "turn" ? server.transport : "";
        const key = `${server.address}/${transport}#${generation}`;
        errors.set(key, (errors.get(key) ?? 0) + 1);
      });
      const internals = connection as unknown as {
        protocols: unknown[];
        endLocalCandidates(generation: number): void;
      };
      const end = internals.endLocalCandidates.bind(connection);
      vi.spyOn(internals, "endLocalCandidates").mockImplementation(
        (generation) => {
          ends.set(generation, (ends.get(generation) ?? 0) + 1);
          end(generation);
        },
      );
      const gatherings: Promise<unknown>[] = [];
      const run: Record<Operation, () => void> = {
        gather: () => {
          if (!closed) gathered.add(connection.generation);
          gatherings.push(connection.gatherCandidates());
        },
        restart: () => void connection.restart(),
        close: () => {
          closed = true;
          void connection.close();
        },
        wait: () => {},
      };

      // Act: 操作の列を、間に待ち時間を挟んで実行する
      for (const { operation, waitMs } of scene.operations) {
        trace.push(`${operation}+${waitMs}`);
        run[operation]();
        await vi.advanceTimersByTimeAsync(waitMs);

        // Assert (R1/R2): 落ち着いた時点で、agent が持つ分以外の Allocation は残らない
        if (waitMs === SETTLE_MS) {
          expect(allocator.live.size, why()).toBe(
            closed ? 0 : internals.protocols.length,
          );
        }
      }
      await vi.advanceTimersByTimeAsync(SETTLE_MS);

      // Assert (R2): 閉じる前は、protocol の分だけを保持し、世代の gathering は終わっている
      if (!closed) {
        expect([...allocator.live], why()).toEqual(
          expect.arrayContaining(internals.protocols),
        );
        expect(allocator.live.size, why()).toBe(internals.protocols.length);
        expect(internals.protocols.length, why()).toBeLessThanOrEqual(
          allocationLimit(scene),
        );
        if (gathered.has(connection.generation)) {
          expect(connection.localCandidatesEnd, why()).toBe(true);
          expect(ends.get(connection.generation), why()).toBe(1);
        }
      }

      // Act: まだなら閉じる。閉じた後に操作した agent は、閉じ直さずに検査する
      if (!closed) {
        run.close();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
      }
      const settled = await Promise.allSettled(gatherings);

      // Assert (R1): Allocation、protocol、タイマーが残らず、gathering は失敗しない
      expect(allocator.live.size, why()).toBe(0);
      expect(internals.protocols, why()).toEqual([]);
      expect(vi.getTimerCount(), why()).toBe(0);
      expect(
        settled.filter(({ status }) => status === "rejected"),
        why(),
      ).toEqual([]);
      // Assert (R3): 候補は現在の世代の分だけで、閉じた後の通知はない
      expect(
        candidates.filter((c) => c.generation !== c.current),
        why(),
      ).toEqual([]);
      expect(eventsAfterClose, why()).toEqual([]);
      // Assert (R4/R5): 終了と失敗の通知は、世代ごとに最大 1 回
      expect(Math.max(0, ...ends.values()), why()).toBeLessThanOrEqual(1);
      expect(Math.max(0, ...errors.values()), why()).toBeLessThanOrEqual(1);
    },
  );

  test.skipIf(seedSelected)("the seeds cover every kind of scene", () => {
    // Arrange / Act: 既定の seed が引く場面を集める。
    const scenes = cases.map(({ seed }) => drawScene(seededRandom(seed)));
    /** close の後に restart と gather が続く (閉じた agent の再利用)。 */
    const reusesClosed = ({ operations }: Scene) => {
      const names = operations.map(({ operation }) => operation);
      const close = names.indexOf("close");
      const restart = names.indexOf("restart", close + 1);
      return close >= 0 && restart > 0 && names.lastIndexOf("gather") > restart;
    };
    const count = (matches: (scene: Scene) => boolean) =>
      scenes.filter(matches).length;

    // Assert: 早期開始の有無のどちらでも、閉じた agent の再利用と TCP の併記を含む。
    for (const early of [true, false]) {
      const kind = ({ options }: Scene) =>
        (options.turnTcpFallbackDelayMs !== false &&
          (options.turnTcpFallbackDelayMs !== undefined ||
            options.nomination !== "regular")) === early;
      expect(count((s) => kind(s) && reusesClosed(s))).toBeGreaterThan(5);
      expect(
        count((s) => kind(s) && s.servers.some(({ alsoTcp }) => alsoTcp)),
      ).toBeGreaterThan(5);
    }
  });
});
