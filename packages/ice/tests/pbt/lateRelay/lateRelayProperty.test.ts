import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  createLateRelayNetwork,
  describeSelection,
  type PeerCandidateKind,
} from "../../ice/lateRelayUtils";

vi.mock(
  "node:timers/promises",
  () =>
    // hoist-imports-allow: mock factory lazy-loads the timer replacement
    import("../../ice/virtualTimersPromises"),
);

/**
 * Moving to a relay that comes later (`IceOptions.turnTcpFallbackDelayMs`):
 * a relay-only agent has a TURN/TCP relay at once and a TURN/UDP relay at any
 * time, on an in-memory TURN server with permissions per IP address, in
 * virtual time with the real STUN transactions.
 *
 * - L1: when the UDP path can be used and the controlling agent may replace
 *   the selection, both agents are on the UDP relay within `MOVE_LIMIT_MS`
 *   after the last event, whatever unreachable candidates (0 to 6, of any
 *   priority) the peer signalled and whenever they, the UDP relay and the
 *   peer's knowledge of it arrive.
 * - L2: otherwise, and in every case at the end, both agents use one path
 *   and data passes both ways.
 *
 * CI runs `WERIFT_ICE_LATE_RELAY_SEEDS` (default 100) seeds from
 * `WERIFT_ICE_LATE_RELAY_SEED` (default 1). Fake timers: no retry.
 */
const { cases, title, seedSelected, replay } = propertySeeds(
  "WERIFT_ICE_LATE_RELAY",
  { seeds: 100 },
);

/** Below the 6.6 s one unreachable candidate cost before the relay checks. */
const MOVE_LIMIT_MS = 5_000;
const KINDS: PeerCandidateKind[] = ["host", "srflx", "otherPort"];

function drawScene(seed: number) {
  const random = seededRandom(seed);
  const peerKind = random.pick(KINDS);
  const nomination = random.chance(0.2) ? ("regular" as const) : undefined;
  return {
    agentControlling: random.chance(0.4),
    peerKind,
    peerFiltered: random.chance(0.4),
    legMs: { udp: random.int(1, 170), tcp: random.int(1, 80) },
    /** Of the controlling agent: "regular" never replaces the selection. */
    nomination,
    renomination: random.chance(0.3),
    /** After connect(): often before the selection over TCP. */
    udpAt: random.chance(0.3) ? random.int(0, 600) : random.int(600, 4_000),
    /** When the peer is told the UDP relay, after it; undefined: never. */
    toldAfter: random.chance(0.6) ? random.int(0, 1_000) : undefined,
    unreachable: Array.from({ length: random.int(0, 7) }, () => ({
      type: random.chance(0.8) ? ("host" as const) : ("srflx" as const),
      localPreference: random.int(1, 65_536),
      /** From the UDP relay; most are known before connect(). */
      after: random.chance(0.3) ? random.int(-600, 600) : undefined,
    })),
  };
}
type Scene = ReturnType<typeof drawScene>;

/** The UDP path can be used, and the controlling agent takes it. */
const moves = ({ nomination, toldAfter, peerFiltered, peerKind }: Scene) =>
  nomination !== "regular" &&
  // Otherwise the agent has to check the peer first: on an address it was told
  // (a peer-reflexive one belongs to the relay it was learned on, RFC 8445
  // §7.3.1.3), through a NAT that admits it.
  (toldAfter !== undefined || (!peerFiltered && peerKind !== "otherPort"));

describe("late UDP relay: model property", propertyOptions(), () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each(cases)(
    title(
      "both agents move to a late UDP relay whatever unreachable candidates the peer signals",
    ),
    async ({ seed }) => {
      // Arrange: TCP の relay だけで接続を始める。到達できない候補の多くは最初から知らされている。
      const scene = drawScene(seed);
      const { nomination, renomination } = scene;
      const h = createLateRelayNetwork({
        ...scene,
        agent: { renomination, ...(scene.agentControlling && { nomination }) },
        peer: { renomination, ...(!scene.agentControlling && { nomination }) },
      });
      h.agent.remoteRenomination = renomination;
      h.peer.remoteRenomination = renomination;
      const why = () =>
        `${replay(seed)}; ${JSON.stringify(scene)}; ${describeSelection(h)}`;
      const at = new Map<number, (() => unknown)[]>();
      const schedule = (time: number, run: () => unknown) =>
        at.set(time, [...(at.get(time) ?? []), run]);

      try {
        await h.tellPeer(h.allocate("tcp"));
        for (const [index, c] of scene.unreachable.entries()) {
          const tell = () =>
            h.tellAgentUnreachable(index, c.type, c.localPreference);
          if (c.after === undefined) await tell();
          else schedule(Math.max(0, scene.udpAt + c.after), tell);
        }
        await h.tellAgentPeer();
        schedule(scene.udpAt, () => {
          const relay = h.allocate("udp");
          if (scene.toldAfter === undefined) return;
          setTimeout(() => void h.tellPeer(relay), scene.toldAfter);
        });

        // Act: 接続を始め、UDP の relay と残りの候補を決めた時刻に加える。
        h.connect();
        let now = 0;
        for (const time of [...at.keys()].sort((a, b) => a - b)) {
          await h.advance(time - now);
          now = time;
          for (const run of at.get(time)!) await run();
        }
        const settled = await h.advance(
          (scene.toldAfter ?? 0) + MOVE_LIMIT_MS,
          () => (moves(scene) ? h.bothOverUdp() : false),
        );

        // Assert: 移れる構成なら制限時間内に両端が UDP の relay を使う。
        if (moves(scene)) expect(settled, why()).toBe(true);
        // Assert: どの構成でも両端は同じ経路を使い、データが両方向に届く。
        expect(await h.advance(1_000, () => h.samePath()), why()).toBe(true);
        expect(await h.exchange("after"), why()).toBe(true);
      } finally {
        await h.close();
      }
    },
  );

  test.skipIf(seedSelected)("the seeds cover every kind of scene", () => {
    // Arrange / Act: 既定の seed が引く場面を集める。
    const scenes = cases.map(({ seed }) => drawScene(seed));
    const some = (matches: (scene: Scene) => boolean) => scenes.some(matches);

    // Assert: 役割、候補の種別、3 件以上の到達できない候補、時期、移れない構成がすべて含まれる。
    for (const agentControlling of [true, false]) {
      for (const peerKind of KINDS) {
        expect(
          some(
            (s) =>
              s.agentControlling === agentControlling &&
              s.peerKind === peerKind &&
              s.unreachable.length >= 3 &&
              moves(s),
          ),
        ).toBe(true);
      }
      expect(
        some((s) => s.agentControlling === agentControlling && !moves(s)),
      ).toBe(true);
    }
    expect(some((s) => !s.agentControlling && s.toldAfter === undefined)).toBe(
      true,
    );
    expect(some((s) => s.unreachable.some((c) => (c.after ?? 0) > 0))).toBe(
      true,
    );
    expect(some((s) => s.renomination && moves(s))).toBe(true);
  });
});
