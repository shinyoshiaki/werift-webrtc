import { describe, expect, test } from "vitest";

import {
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  type DtlsPeerAuthentication,
  isMlDsa44Supported,
  type RTCPeerConnection,
} from "../../../src";
import {
  createPeerAuthenticationPeers,
  trickleAfterDescription,
} from "../../integrate/dtlsPqAuthArrange";
import { transportStatsOf } from "../../integrate/warpArrange";
import { waitUntil } from "../../utils";

/**
 * Renegotiation of the experimental `dtls.peerAuthentication` modes between two
 * PeerConnections on real sockets:
 * - a mode set by `setConfiguration()` after any `createOffer()` calls is the
 *   mode the connection then uses, also when `setLocalDescription()` without
 *   arguments follows;
 * - with SDP HPKE, after any order of adding media / a DataChannel, stopping
 *   transceivers and negotiating from either side (also adding while an offer
 *   is in flight), no description is rejected, and every answer that accepts
 *   an m-line leaves both sides connected with the PSK.
 *
 * CI runs `WERIFT_SDP_HPKE_RENEGOTIATION_SEEDS` (default 8) seeds from
 * `WERIFT_SDP_HPKE_RENEGOTIATION_SEED` (default 1), `_STEPS` (default 5)
 * negotiations each. Real sockets and time: the package's retry applies.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_SDP_HPKE_RENEGOTIATION",
  { seeds: 8, steps: 5 },
);

const HPKE_MODES = ["sdp-hpke-required", "sdp-hpke-preferred"] as const;
const EXPECTED: Partial<Record<DtlsPeerAuthentication, string>> = {
  classic: "ecdsa_secp256r1_sha256",
  "sdp-hpke-preferred": "psk",
  "sdp-hpke-required": "psk",
  ...(isMlDsa44Supported()
    ? { "ml-dsa-44": "mldsa44", "ml-dsa-44-unsigned": "mldsa44" }
    : {}),
};
const MODES = Object.keys(EXPECTED) as DtlsPeerAuthentication[];

/** What the seeds exercised: the property is vacuous without them. */
const coverage = {
  emptied: 0,
  revived: 0,
  inFlight: 0,
  modeChanged: 0,
  implicit: 0,
};

function add(pc: RTCPeerConnection, random: SeededRandom) {
  const kind = random.pick(["audio", "video", "video", "application"] as const);
  if (kind === "application") pc.createDataChannel("dc");
  else pc.addTransceiver(kind);
  return `add ${kind}`;
}

function stop(pc: RTCPeerConnection, random: SeededRandom) {
  const live = pc.getTransceivers().filter((t) => !t.stopped && !t.stopping);
  if (live.length === 0) return "stop nothing";
  const transceiver = random.pick(live);
  transceiver.stop();
  return `stop ${transceiver.kind} mid=${transceiver.mid}`;
}

/** m-line positions with port 0. */
const rejectedLines = (sdp = "") =>
  [...sdp.matchAll(/^m=\S+ (\d+)/gm)].flatMap(([, port], index) =>
    port === "0" ? [index] : [],
  );

const acceptsMedia = (sdp: string) => /^m=\S+ [1-9]/m.test(sdp);

async function expectConnected(
  pcs: readonly RTCPeerConnection[],
  mode: DtlsPeerAuthentication,
  log: string[],
) {
  for (const pc of pcs) {
    await waitUntil(
      () =>
        pc.dtlsTransports.length === 1 &&
        pc.dtlsTransports[0].state === "connected",
      `not connected (${pc.dtlsTransports.map(({ state }) => state)}):\n${log.join("\n")}`,
    );
    expect(
      (await transportStatsOf(pc)).warpPeerAuthentication,
      log.join("\n"),
    ).toBe(EXPECTED[mode]);
  }
}

describe("SDP HPKE renegotiation (property)", () => {
  test.each(cases)(
    title(
      "after any adds and stops, either side can negotiate and what was accepted connects",
    ),
    async ({ seed }) => {
      // Arrange: 同じ HPKE の方式の 2 つの PeerConnection
      const random = seededRandom(seed);
      const mode = random.pick(HPKE_MODES);
      const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
      const pcs = [pc1, pc2];
      const name = (pc: RTCPeerConnection) => (pc === pc1 ? "a" : "b");
      trickleAfterDescription(pc1, pc2);
      trickleAfterDescription(pc2, pc1);
      const log = [`mode ${mode}`];
      let emptied = false;
      try {
        for (let step = 0; step < steps; step++) {
          // Act: stable のうちに足したり止めたりする
          for (let i = random.int(1, 3); i > 0; i--) {
            const pc = random.pick(pcs);
            const operation = random.chance(0.5) ? add : stop;
            log.push(`${name(pc)} ${operation(pc, random)}`);
          }

          // Act: どちらかの offer で交渉する。交渉の途中でも足すことがある
          const offerer = random.pick(pcs);
          const answerer = offerer === pc1 ? pc2 : pc1;
          log.push(`${name(offerer)} offers`);
          const addInFlight = (pc: RTCPeerConnection) => {
            if (!random.chance(0.25)) return;
            log.push(`${name(pc)} in flight: ${add(pc, random)}`);
            coverage.inFlight++;
          };
          try {
            await offerer.setLocalDescription(await offerer.createOffer());
            addInFlight(offerer);
            // Not this property's subject, the same with "classic": media added
            // before createAnswer() while the offer repeats an m-line that was
            // already rejected fails with "No compatible codec remains".
            const repeated = rejectedLines(answerer.localDescription?.sdp);
            const repeatsRejected = rejectedLines(
              offerer.localDescription!.sdp,
            ).some((index) => repeated.includes(index));
            await answerer.setRemoteDescription(offerer.localDescription!);
            if (!repeatsRejected) addInFlight(answerer);
            await answerer.setLocalDescription(await answerer.createAnswer());
            await offerer.setRemoteDescription(answerer.localDescription!);
          } catch (error) {
            // Assert: どの記述も拒否されない
            throw new Error(`${error}\n${log.join("\n")}`, { cause: error });
          }

          // Assert: m-line を受け入れた answer の後は、両側とも PSK で接続している
          if (acceptsMedia(answerer.localDescription!.sdp)) {
            if (emptied) coverage.revived++;
            emptied = false;
            await expectConnected(pcs, mode, log);
          } else {
            emptied = true;
            coverage.emptied++;
          }
        }
      } finally {
        await close();
      }
    },
    60_000,
  );

  test.each(cases)(
    title("the last configured mode is the one the connection uses"),
    async ({ seed }) => {
      // Arrange: transport のないうちに createOffer と setConfiguration を繰り返す
      const random = seededRandom(seed);
      const mode = random.pick(MODES);
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        random.pick(MODES),
        random.pick(MODES),
      );
      const log = [`mode ${mode}`];
      try {
        const unawaited: Promise<unknown>[] = [];
        for (const pc of [pc1, pc2]) {
          for (const next of [random.pick(MODES), mode]) {
            // 証明書の生成が終わる前の変更も含める
            const offer = pc.createOffer();
            if (random.chance(0.5)) await offer;
            else unawaited.push(offer);
            pc.setConfiguration({ dtls: { peerAuthentication: next } });
            log.push(`${pc === pc1 ? "a" : "b"} createOffer, then ${next}`);
            coverage.modeChanged++;
          }
        }
        await Promise.all(unawaited);
        trickleAfterDescription(pc1, pc2);
        trickleAfterDescription(pc2, pc1);
        // 引数なしの setLocalDescription は、最後に作った offer を再利用し得る
        const negotiate = async () => {
          const implicit = random.chance(0.75);
          log.push(implicit ? "a offers implicitly" : "a offers");
          if (implicit) coverage.implicit++;
          await pc1.setLocalDescription(
            implicit ? undefined : await pc1.createOffer(),
          );
          await pc2.setRemoteDescription(pc1.localDescription!);
          await pc2.setLocalDescription(
            implicit ? undefined : await pc2.createAnswer(),
          );
          await pc1.setRemoteDescription(pc2.localDescription!);
        };

        // Act: m-line のないまま交渉することもあり、その後 DataChannel で接続する
        try {
          if (random.chance(0.75)) await negotiate();
          pc1.createDataChannel("dc");
          await negotiate();
        } catch (error) {
          // Assert: 受理した設定の後は、どの記述も拒否されない
          throw new Error(`${error}\n${log.join("\n")}`, { cause: error });
        }

        // Assert: 両側とも最後に設定した方式で認証している
        await expectConnected([pc1, pc2], mode, log);
      } finally {
        await close();
      }
    },
    30_000,
  );

  // Assert: 全 m-line の停止、その後の再追加、交渉中の追加を実際に通った
  test.skipIf(seedSelected)("the seeds reach every situation", () => {
    for (const [situation, count] of Object.entries(coverage)) {
      expect(count, situation).toBeGreaterThan(0);
    }
  });
});
