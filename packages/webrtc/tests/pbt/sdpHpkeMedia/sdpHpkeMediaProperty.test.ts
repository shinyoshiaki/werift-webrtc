import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { RtpHeader } from "../../../../rtp/src";
import type { RTCPeerConnection } from "../../../src";
import type { SdpHpkeKeys } from "../../../src/transport/sdp-hpke";
import {
  addNumberedVideo,
  blockDtls,
  createPeerAuthenticationPeers,
  exchangeMedia,
  holdDtlsStart,
  injectDatagram,
  isErased,
  keyBytesOf,
  trickleAfterDescription,
} from "../../integrate/dtlsPqAuthArrange";
import { transportStatsOf } from "../../integrate/warpArrange";
import { waitForConnectionState, waitUntil } from "../../utils";

/**
 * SRTP under SDP HPKE keys (experimental) between two PeerConnections on real
 * sockets, whatever happens to DTLS and ICE:
 * - once the keys are installed and ICE has a path, RTP arrives both ways after
 *   every ICE restart, renegotiation or rollback by either side, also while
 *   DTLS datagrams are lost in one or both directions;
 * - RTP that arrives before `start()` is delivered in order, and RTP that
 *   arrives before the answer is delivered once the answer gives the keys;
 * - while a side has never sent a DTLS datagram both transports stay
 *   `connecting`, the DataChannel stays closed and no stat reports an
 *   authenticated peer or 0.5-RTT server data;
 * - every ICE restart gives a new ICE generation on the same DTLS transport,
 *   association and SRTP session;
 * - when DTLS then fails, the transport fails, media stops and the key bytes
 *   are overwritten;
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
  restartByAnswerer: 0,
  rtpBeforeAnswer: 0,
  dtlsNeverPassed: 0,
  dtlsFailed: 0,
};

async function negotiate(
  offerer: RTCPeerConnection,
  answerer: RTCPeerConnection,
  iceRestart: boolean,
  beforeAnswer = () => {},
) {
  await offerer.setLocalDescription(await offerer.createOffer({ iceRestart }));
  await answerer.setRemoteDescription(offerer.localDescription!);
  await answerer.setLocalDescription(await answerer.createAnswer());
  beforeAnswer();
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
        sealed.delete(pc);
      };
      /** Sides whose DTLS datagrams were all lost so far: DTLS cannot complete. */
      const sealed = new Set<RTCPeerConnection>();
      const generations = () =>
        pcs.map(
          (pc) => pc.dtlsTransports[0].iceTransport.connection.generation,
        );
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
        for (const pc of blocks.keys()) sealed.add(pc);
        const expectSealed = async () => {
          if (sealed.size === 0) return;
          coverage.dtlsNeverPassed++;
          expect(dc.readyState, log.join("\n")).toBe("connecting");
          for (const pc of pcs) {
            const stats = await transportStatsOf(pc);
            expect(stats, log.join("\n")).toMatchObject({
              dtlsState: "connecting",
              warpEarlyServerSendUsed: false,
            });
            expect(stats.warpPeerAuthentication).toBeUndefined();
          }
        };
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
        const beforeAnswer = random.chance(0.5);
        await negotiate(pc1, pc2, false, () => {
          if (!beforeAnswer) return;
          // answerer は鍵を持ち、offerer はまだ answer を受け取っていない
          coverage.rtpBeforeAnswer++;
          log.push("RTP before the answer");
          const { sdp } = pc2.localDescription!;
          const video = sdp.slice(sdp.indexOf("m=video"));
          const header = new RtpHeader({
            ssrc: Number(video.match(/^a=ssrc:(\d+)/m)![1]),
            payloadType: Number(video.match(/^m=video \d+ \S+ (\d+)/m)![1]),
            // 後で送る 0 からの番号より前
            sequenceNumber: 65_000,
          });
          injectDatagram(
            pc1.dtlsTransports[0],
            pc2.dtlsTransports[0].srtp.encrypt(
              Buffer.from("before-answer"),
              header,
            ),
          );
        });
        if (beforeAnswer) {
          // Assert: answer より先に届いた SRTP が、鍵の設定後に配送される
          await waitUntil(
            () => media[0].received.includes("before-answer"),
            `the RTP before the answer was not delivered:\n${log.join("\n")}`,
          );
        }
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
        await expectSealed();
        await settleDtls();
        const transports = pcs.map((pc) => pc.dtlsTransports[0]);
        const sessions = transports.map(({ association, srtp }) => ({
          association,
          srtp,
        }));

        for (let step = 0; step < steps; step++) {
          // Act: ICE restart、再交渉、rollback、DTLS の停止・再開のどれかを行う
          const side = random.int(0, 2);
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
          const before = generations();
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
              if (side === 1) coverage.restartByAnswerer++;
              if (isConnected()) coverage.restartAfterDtls++;
              else if (blocks.size > 0) coverage.restartBeforeDtls++;
            }
            if (operation === "restartIce") pc.restartIce();
            await negotiate(pc, other, operation === "createOffer iceRestart");
          }

          // Assert: どの操作の後も、両方向に届く
          await expectMedia(`step-${step}`);
          await expectSealed();
          // Assert: ICE restart だけが世代を進め、transport と SRTP の鍵はそのまま
          const restarted =
            operation === "createOffer iceRestart" ||
            operation === "restartIce";
          expect(generations(), log.join("\n")).toEqual(
            before.map((generation) => generation + (restarted ? 1 : 0)),
          );
          pcs.forEach((pc, i) => {
            expect(pc.dtlsTransports).toEqual([transports[i]]);
            expect(transports[i].srtp).toBe(sessions[i].srtp);
            expect(transports[i].association).toBe(sessions[i].association);
          });
          await settleDtls();
        }

        if (sealed.size > 0 && random.chance(0.7)) {
          coverage.dtlsFailed++;
          // Act: どちらかの DTLS が失敗する（再送の打ち切りと同じ経路）
          const failing = random.int(0, 2);
          const transport = transports[failing];
          const keys = keyBytesOf(
            (transport as unknown as { hpkeKeys: Required<SdpHpkeKeys> })
              .hpkeKeys,
          );
          expect(keys.some(isErased)).toBe(false);
          transport.dtls!.onError.execute(new Error("handshake timed out"));
          await waitForConnectionState(pcs[failing], "failed", 5_000);
          const { received } = media[failing];
          const count = received.length;
          await exchangeMedia(...media, "after the failure", 400).catch(
            () => {},
          );

          // Assert: 仮決めどおり SRTP も止まり、鍵のバイト列は上書きされている
          expect(transport.state).toBe("failed");
          expect(received.length, log.join("\n")).toBe(count);
          expect(keys.every(isErased)).toBe(true);
          return;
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
