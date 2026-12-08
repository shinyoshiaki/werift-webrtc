import { describe, expect, test } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { MediaStreamTrack, type RTCPeerConnection } from "../../../src";
import {
  createSilentStunServer,
  createTricklePeer,
  delay,
  waitFor,
} from "../../transport/iceGatheringCompletionUtils";

/**
 * End-of-candidates of `iceGatheringCompletion: "standard"` (W3C
 * webrtc-pc "update the ICE gathering state", RFC 8838) for any sequence of
 * operations a seed draws on one offerer: `addTransceiver()` (audio /
 * video), `createDataChannel()`, `addTrack()`, `setLocalDescription()` of an
 * offer, a rollback, an ICE restart (`createOffer({ iceRestart: true })`
 * and its `setLocalDescription()`), and short waits, so transports are added while a
 * gathering runs (the operations right after a resolve, before any
 * candidate), under `bundlePolicy` `max-compat` / `max-bundle` / `disable`,
 * with or without a STUN server that never answers.
 *
 * Claims (the log of `icecandidate` and `icegatheringstatechange`):
 * - E1: when the last description operation is a `setLocalDescription()`,
 *   a gathering that produced a candidate ends with exactly one
 *   end-of-candidates `null` after its last candidate (it never waits for
 *   a transport that has not gathered: `iceGatheringState` may read `"new"`).
 * - E2: each `null` comes after the state change that ended the gathering
 *   (`iceGatheringState` no longer reads `"gathering"` when it fires).
 * - E3: no candidate follows a `null` before a new gathering starts (a
 *   state change to `"gathering"`), and two `null`s always have a gathering
 *   between them.
 * - E4: an ICE restart ends no gathering: no `null` comes between
 *   `createOffer({ iceRestart: true })` and the next gathering (the
 *   gathering it replaces announces no end; the restart's own does).
 *
 * It stays apart from the model property (`tests/pbt/model`), whose peers
 * exchange complete descriptions in the default `"blocking"` mode.
 *
 * CI runs `WERIFT_GATHERING_END_SEEDS` (default 20) seeds from
 * `WERIFT_GATHERING_END_SEED` (default 1) with `WERIFT_GATHERING_END_STEPS`
 * (default 8) operations each. Real sockets and time: it keeps the package's
 * retry in `npm test`; the deep search runs it with `--retry=0`.
 */
const { cases, title, seedSelected, steps } = propertySeeds(
  "WERIFT_GATHERING_END",
  { seeds: 20, steps: 8 },
);

type LogEntry =
  | { kind: "candidate" }
  | { kind: "null"; gatheringState: string }
  | { kind: "state"; state: string }
  | { kind: "sld" }
  | { kind: "rollback" }
  | { kind: "restart" };

const exercised = {
  addedWhileGathering: 0,
  endedWithNull: 0,
  rollbacks: 0,
  restartsWhileGathering: 0,
};

/** Shared Arrange: record the gathering events of `pc` in order. */
function recordGathering(pc: RTCPeerConnection) {
  const log: LogEntry[] = [];
  pc.addEventListener("icecandidate", (event) => {
    const { candidate } = event as { candidate?: unknown };
    log.push(
      candidate
        ? { kind: "candidate" }
        : { kind: "null", gatheringState: pc.iceGatheringState },
    );
  });
  pc.iceGatheringStateChange.subscribe((state) => {
    log.push({ kind: "state", state });
  });
  return log;
}

const ADDS = [
  (pc: RTCPeerConnection) => pc.addTransceiver("audio"),
  (pc: RTCPeerConnection) => pc.addTransceiver("video"),
  (pc: RTCPeerConnection, n: number) => pc.createDataChannel(`dc${n}`),
  (pc: RTCPeerConnection) =>
    pc.addTrack(new MediaStreamTrack({ kind: "video" })),
] as const;

describe("standard end-of-candidates property", () => {
  test.each(cases)(
    title(
      "gathering は最後の候補の後に null を 1 回だけ出し、新しい transport を待たない",
    ),
    async ({ seed }) => {
      // Arrange: seed が選ぶ bundlePolicy と server の standard の offerer
      const rng = seededRandom(seed);
      const stun = rng.chance(0.3) ? await createSilentStunServer() : undefined;
      const peer = createTricklePeer({
        bundlePolicy: rng.pick([
          "max-compat",
          "max-bundle",
          "disable",
        ] as const),
        iceServers: stun ? [{ urls: stun.url }] : [],
        iceStunGatherTimeout: 1,
      });
      const { pc } = peer;
      const log = recordGathering(pc);
      let created = 0;
      let lastDescription: "sld" | "rollback" | undefined;
      try {
        ADDS[rng.int(0, ADDS.length)](pc, created++);

        // Act: seed が選ぶ操作を順に行う (setLocalDescription の resolve 直後の追加を含む)
        for (let step = 0; step < steps; step++) {
          const op = rng.pick([
            "add",
            "sld",
            "sld",
            "wait",
            "rollback",
            "restart",
          ]);
          if (op === "add") {
            if (pc.iceGatheringState === "gathering") {
              exercised.addedWhileGathering++;
            }
            ADDS[rng.int(0, ADDS.length)](pc, created++);
          } else if (op === "sld") {
            log.push({ kind: "sld" });
            await pc.setLocalDescription();
            lastDescription = "sld";
            if (rng.chance(0.5)) {
              if (pc.iceGatheringState === "gathering") {
                exercised.addedWhileGathering++;
              }
              ADDS[rng.int(0, ADDS.length)](pc, created++);
            }
          } else if (op === "restart") {
            // ICE restart の offer を作り、適用する
            if (pc.iceGatheringState === "gathering") {
              exercised.restartsWhileGathering++;
            }
            log.push({ kind: "restart" });
            const offer = await pc.createOffer({ iceRestart: true });
            log.push({ kind: "sld" });
            await pc.setLocalDescription(offer);
            lastDescription = "sld";
          } else if (op === "rollback") {
            if (pc.signalingState !== "have-local-offer") continue;
            log.push({ kind: "rollback" });
            exercised.rollbacks++;
            await pc.setLocalDescription({ type: "rollback" });
            lastDescription = "rollback";
          } else {
            await delay(rng.int(0, 30));
          }
        }
        if (lastDescription === undefined) {
          log.push({ kind: "sld" });
          await pc.setLocalDescription();
          lastDescription = "sld";
        }
        const signals = () =>
          log.filter(({ kind }) => kind === "candidate" || kind === "null");
        if (lastDescription === "sld") {
          // Act: 最後の setLocalDescription の gathering が終わるのを待つ
          await waitFor(
            () =>
              pc.iceTransports.every(
                ({ gatheringState }) => gatheringState !== "gathering",
              ) &&
              (signals().length === 0 || signals().at(-1)!.kind === "null"),
            `no end-of-candidates: ${JSON.stringify(log)}`,
          );
        }
        await delay(200);

        // Assert E1: 最後が setLocalDescription なら、候補の後に null で終わる
        if (lastDescription === "sld" && signals().length > 0) {
          expect(signals().at(-1)!.kind, JSON.stringify(log)).toBe("null");
          exercised.endedWithNull++;
        }
        // Assert E2 / E3 / E4: null は gathering の終了の状態変化の後に出て、
        // 次の gathering が始まるまで候補も null も続かない。restart は gathering を終わらせない
        let ended = false;
        let restarting = false;
        let lastState: string | undefined;
        for (const entry of log) {
          if (entry.kind === "restart") {
            restarting = true;
          } else if (entry.kind === "state") {
            lastState = entry.state;
            if (entry.state === "gathering") {
              ended = false;
              restarting = false;
            }
          } else if (entry.kind === "null") {
            expect(
              restarting,
              `null of a restart: ${JSON.stringify(log)}`,
            ).toBe(false);
            expect(entry.gatheringState, JSON.stringify(log)).not.toBe(
              "gathering",
            );
            expect(lastState, JSON.stringify(log)).not.toBe("gathering");
            expect(ended, `two nulls: ${JSON.stringify(log)}`).toBe(false);
            ended = true;
          } else if (entry.kind === "candidate") {
            expect(ended, `candidate after null: ${JSON.stringify(log)}`).toBe(
              false,
            );
          }
        }
      } finally {
        await pc.close();
        await stun?.close();
      }
    },
    30_000,
  );

  test.skipIf(seedSelected)(
    "seeds added transports while gathering, restarted and rolled back",
    () => {
      // Assert: gathering 中の追加・restart、null での終了、rollback をそれぞれ調べた
      expect(exercised.addedWhileGathering).toBeGreaterThan(0);
      expect(exercised.restartsWhileGathering).toBeGreaterThan(0);
      expect(exercised.endedWithNull).toBeGreaterThan(0);
      expect(exercised.rollbacks).toBeGreaterThan(0);
    },
  );
});
