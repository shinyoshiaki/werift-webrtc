import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import type { RTCPeerConnection } from "../../../src";
import {
  addNumberedVideo,
  blockDtls,
  createPeerAuthenticationPeers,
  exchangeMedia,
  holdDtlsStart,
  trickleAfterDescription,
} from "../../integrate/dtlsPqAuthArrange";
import { waitUntil } from "../../utils";

/**
 * SRTP under SDP HPKE keys (experimental) between two PeerConnections on real
 * sockets, whatever happens to DTLS and ICE:
 * - once the keys are installed and ICE has a path, RTP arrives both ways after
 *   every ICE restart, renegotiation or rollback by either side, also while
 *   DTLS datagrams are lost in one or both directions;
 * - RTP that arrives before `start()` is delivered in order;
 * - once DTLS datagrams pass again, the DataChannel opens.
 *
 * CI runs `WERIFT_SDP_HPKE_MEDIA_SEEDS` (default 8) seeds from
 * `WERIFT_SDP_HPKE_MEDIA_SEED` (default 1), `_STEPS` (default 5) operations
 * each. Real sockets and time: the package's retry applies.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_SDP_HPKE_MEDIA",
  { seeds: 8, steps: 5 },
);

/** What the seeds exercised: the property is vacuous without them. */
const coverage = {
  heldStart: 0,
  restartBeforeDtls: 0,
  restartAfterDtls: 0,
  rollback: 0,
};

async function negotiate(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  iceRestart: boolean,
) {
  await offerer.setLocalDescription(await offerer.createOffer({ iceRestart }));
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  await offerer.setRemoteDescription(answerer.localDescription!);
}

describe("SDP HPKE media (property)", () => {
  test.each(cases)(
    title("RTP arrives both ways whatever DTLS and ICE restarts do"),
    async ({ seed }) => {
      // Arrange: 映像と DataChannel を持つ 2 つの接続。DTLS は方向ごとに止められる
      const random = seededRandom(seed);
      const mode = random.pick([
        "sdp-hpke-required",
        "sdp-hpke-preferred",
      ] as const);
      const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
      const pcs = [pc1, pc2];
      const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;
      const dc = pc1.createDataChannel("dc");
      const log = [`mode ${mode}`];
      const blocks = new Map<RTCPeerConnection, ReturnType<typeof blockDtls>>();
      const block = (pc: RTCPeerConnection) => {
        if (!blocks.has(pc)) blocks.set(pc, blockDtls(pc));
      };
      const release = (pc: RTCPeerConnection) => {
        blocks.get(pc)?.release();
        blocks.delete(pc);
      };
      const isConnected = () =>
        pcs.every((pc) => pc.dtlsTransports[0].state === "connected");
      const expectMedia = async (label: string) => {
        try {
          await exchangeMedia(...media, label);
        } catch (error) {
          const states = pcs.map((pc) => pc.dtlsTransports[0].state);
          throw new Error(`${error} (${states}):\n${log.join("\n")}`);
        }
      };
      try {
        trickleAfterDescription(pc1, pc2);
        trickleAfterDescription(pc2, pc1);
        // DTLS を片方向か両方向で止めて始める seed と、すぐに完了させる seed がある
        if (random.chance(0.6)) {
          block(random.pick(pcs));
          if (random.chance(0.5)) for (const pc of pcs) block(pc);
        }
        const settleDtls = async () => {
          if (blocks.size > 0 || random.chance(0.25)) return;
          log.push("DTLS completes");
          await waitUntil(
            isConnected,
            `DTLS did not complete:\n${log.join("\n")}`,
            20_000,
          );
        };

        // Act: 接続する。answerer の start() を遅らせ、その前に RTP を送ることもある
        const held = random.chance(0.5) ? holdDtlsStart(pc2) : undefined;
        await negotiate(pc1, pc2, false);
        if (held) {
          coverage.heldStart++;
          log.push("start() of 1 is held");
          await waitUntil(
            () => held.requested() && pc1.dtlsTransports[0].state !== "new",
            "ICE did not connect",
          );
          const early = Array.from({ length: 10 }, (_, i) => `early-${i}`);
          const before = held.transport.packetsReceived;
          for (const payload of early) media[0].send(payload);
          await waitUntil(
            () => held.transport.packetsReceived - before >= early.length,
            "the early RTP did not arrive",
          );
          held.release();
          await waitUntil(
            () => media[1].received.length >= early.length,
            "the early RTP was not delivered",
          );
          // Assert: start() の前に届いた分が、順番どおりに配送される
          expect(media[1].received).toEqual(early);
        }

        // Assert: DTLS の状態に関係なく、両方向に届く
        await expectMedia("connected");
        await settleDtls();

        for (let step = 0; step < steps; step++) {
          // Act: ICE restart、再交渉、rollback、DTLS の停止・再開のどれかを行う
          const side = random.int(0, 1);
          const [pc, other] = side === 0 ? [pc1, pc2] : [pc2, pc1];
          const operation = random.pick([
            "createOffer iceRestart",
            "restartIce",
            "renegotiate",
            "rollback",
            "block",
            "release",
          ] as const);
          log.push(`${side} ${operation}`);
          if (operation === "block") block(pc);
          else if (operation === "release") release(pc);
          else if (operation === "rollback") {
            coverage.rollback++;
            await pc.setLocalDescription(
              await pc.createOffer({ iceRestart: random.chance(0.5) }),
            );
            await other.setRemoteDescription(pc.localDescription!);
            if (random.chance(0.5)) await other.createAnswer();
            await pc.setLocalDescription({ type: "rollback" });
            await other.setRemoteDescription({ type: "rollback" } as never);
          } else {
            if (operation !== "renegotiate") {
              if (isConnected()) coverage.restartAfterDtls++;
              else if (blocks.size > 0) coverage.restartBeforeDtls++;
            }
            if (operation === "restartIce") pc.restartIce();
            await negotiate(pc, other, operation === "createOffer iceRestart");
          }

          // Assert: どの操作の後も、両方向に届く
          await expectMedia(`step-${step}`);
          await settleDtls();
        }

        // Act: DTLS を通す
        for (const pc of pcs) release(pc);

        // Assert: 止めていたハンドシェイクが完了し、DataChannel が開く
        await waitUntil(
          () => dc.readyState === "open",
          `the DataChannel did not open:\n${log.join("\n")}`,
          20_000,
        );
        await expectMedia("end");
      } finally {
        await close();
      }
    },
    60_000,
  );

  // Assert: start() 前の RTP、DTLS の完了前後の ICE restart、rollback を実際に通った
  test.skipIf(seedSelected)("the seeds reach every situation", () => {
    for (const [situation, count] of Object.entries(coverage)) {
      expect(count, situation).toBeGreaterThan(0);
    }
  });
});
