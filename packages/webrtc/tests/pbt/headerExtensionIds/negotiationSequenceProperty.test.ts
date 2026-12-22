import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { RTCPeerConnection } from "../../../src";
import {
  type ConfigDraw,
  drawConfig,
  KINDS,
  mediaExtmaps,
  mustReject,
  toParameters,
  URIS,
} from "./generator";

/**
 * RTP header extension IDs over a session (RFC 8285 §6, §7; RFC 8843 §9.1):
 * two werift peers with any configurations run any sequence of
 * `addTransceiver`, `createOffer` that is not applied (in stable, while a
 * remote offer is pending, and before a replacement of that offer), complete
 * negotiations in either direction, rollbacks of a local / remote offer,
 * `setConfiguration` and `stop()`. In every offer an ID is in 1-255 and names
 * one URI, every answer lists only extensions its offer has on that m-line,
 * and the other peer accepts both.
 *
 * CI runs `WERIFT_HEADER_EXTENSION_NEGOTIATION_SEEDS` (default 100) seeds
 * from `WERIFT_HEADER_EXTENSION_NEGOTIATION_SEED` (default 1), each with
 * `WERIFT_HEADER_EXTENSION_NEGOTIATION_STEPS` (default 12) operations.
 * Deterministic, so no retry.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_HEADER_EXTENSION_NEGOTIATION",
  { seeds: 100, steps: 12 },
);

const exercised = {
  unapplied: 0,
  unappliedThenRemoteOffer: 0,
  offerDuringRemoteOffer: 0,
  replacedRemoteOffer: 0,
  negotiated: 0,
  offerWithTwoLines: 0,
  localRollback: 0,
  remoteRollback: 0,
  setConfiguration: 0,
  stopped: 0,
};

/**
 * Mostly a few common URIs without IDs in any order, so that the two peers
 * number the same URIs differently from 1; else any valid configuration.
 */
function drawValidConfig(rng: SeededRandom): ConfigDraw {
  if (rng.chance(0.7)) {
    const config: ConfigDraw = {};
    for (const kind of KINDS) {
      const pool = URIS.slice(0, 5);
      config[kind] = Array.from({ length: rng.int(1, 5) }, () => ({
        uri: pool.splice(rng.int(0, pool.length), 1)[0],
      }));
    }
    return config;
  }
  for (;;) {
    const config = drawConfig(rng);
    if (!mustReject(config)) return config;
  }
}

/** Assert that every offer keeps one URI per ID, and return the offer. */
async function createCheckedOffer(pc: RTCPeerConnection) {
  const offer = await pc.createOffer();
  const uriOf = new Map<number, string>();
  const lines = mediaExtmaps(offer.sdp);
  for (const { id, uri } of lines.flat()) {
    // Assert: ID は 1〜255 で、offer 全体で 1 つの URI だけを指す
    expect(id >= 1 && id <= 255).toBe(true);
    expect({ id, uri: uriOf.get(id) ?? uri }).toEqual({ id, uri });
    uriOf.set(id, uri);
  }
  if (lines.filter((line) => line.length > 0).length > 1) {
    exercised.offerWithTwoLines++;
  }
  return offer;
}

/** Assert that every m-line of the answer lists only the offer's (ID, URI) pairs. */
async function createCheckedAnswer(pc: RTCPeerConnection) {
  const answer = await pc.createAnswer();
  const offered = mediaExtmaps(pc.remoteDescription!.sdp);
  mediaExtmaps(answer.sdp).forEach((line, i) => {
    // Assert: answer の拡張は、offer の同じ m-line に同じ ID と URI である
    for (const extension of line) {
      expect(offered[i]).toContainEqual(extension);
    }
  });
  return answer;
}

describe("header extension negotiation property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "交渉操作をどう並べても、offer の extension ID は 1 つの URI だけを指し、相手が受理する",
    ),
    async ({ seed }) => {
      // Arrange: 構成の違う 2 つの peer
      const rng = seededRandom(seed);
      const create = () =>
        new RTCPeerConnection({
          iceServers: [],
          headerExtensions: toParameters(drawValidConfig(rng)),
        });
      const peers = [create(), create()];
      const unapplied = new Set<RTCPeerConnection>();
      try {
        // Arrange: 半分の seed は、両側が別々に offer を作った (適用しない) 後の最初の交渉から始める
        if (rng.chance(0.5)) {
          for (const pc of peers) {
            pc.addTransceiver(rng.pick(KINDS));
            await createCheckedOffer(pc);
            unapplied.add(pc);
          }
        }
        for (let step = 0; step < steps; step++) {
          const first = rng.int(0, 2);
          const pc = peers[first];
          const peer = peers[1 - first];
          const roll = rng.next();
          if (roll < 0.2) {
            // Act: transceiver を足す
            if (pc.getTransceivers().length < 5) {
              pc.addTransceiver(rng.pick(KINDS));
            }
          } else if (roll < 0.4) {
            // Act: offer を作るだけで適用しない
            await createCheckedOffer(pc);
            unapplied.add(pc);
            exercised.unapplied++;
          } else if (roll < 0.5) {
            // Act: 構成を変える
            pc.setConfiguration({
              headerExtensions: toParameters(drawValidConfig(rng)),
            });
            exercised.setConfiguration++;
          } else if (roll < 0.55) {
            // Act: transceiver を止める (次の交渉で m-line が閉じる)
            const transceivers = pc.getTransceivers();
            if (transceivers.length > 0) {
              rng.pick(transceivers).stop();
              exercised.stopped++;
            }
          } else {
            // Act: offer を適用し、相手が受理する (例外にならない)
            if (pc.getTransceivers().length === 0) continue;
            await pc.setLocalDescription(await createCheckedOffer(pc));
            if (roll < 0.62) {
              await pc.setLocalDescription({ type: "rollback" });
              exercised.localRollback++;
              continue;
            }
            if (unapplied.has(peer)) exercised.unappliedThenRemoteOffer++;
            await peer.setRemoteDescription(pc.localDescription!);
            if (rng.chance(0.4)) {
              // Act: 保留中の remote offer を適用したまま、transceiver を足して offer を作る
              if (rng.chance(0.5) && peer.getTransceivers().length < 5) {
                peer.addTransceiver(rng.pick(KINDS));
              }
              await createCheckedOffer(peer);
              unapplied.add(peer);
              exercised.offerDuringRemoteOffer++;
            }
            if (rng.chance(0.3)) {
              // Act: 相手が transceiver を足して offer を作り直し、保留中の offer を置き換える
              await pc.setLocalDescription({ type: "rollback" });
              if (pc.getTransceivers().length < 5) {
                pc.addTransceiver(rng.pick(KINDS));
              }
              await pc.setLocalDescription(await createCheckedOffer(pc));
              await peer.setRemoteDescription(pc.localDescription!);
              exercised.replacedRemoteOffer++;
            }
            if (roll < 0.7) {
              // Act: 両側で rollback する
              await peer.setRemoteDescription({ type: "rollback" });
              await pc.setLocalDescription({ type: "rollback" });
              exercised.remoteRollback++;
              continue;
            }
            await peer.setLocalDescription(await createCheckedAnswer(peer));
            await pc.setRemoteDescription(peer.localDescription!);
            unapplied.delete(pc);
            exercised.negotiated++;
          }
        }
        // Act / Assert: 最後にどちらから offer しても 1 ID = 1 URI のまま受理される
        for (const [pc, peer] of [peers, [...peers].reverse()]) {
          if (pc.getTransceivers().length === 0) continue;
          await pc.setLocalDescription(await createCheckedOffer(pc));
          await peer.setRemoteDescription(pc.localDescription!);
          await peer.setLocalDescription(await createCheckedAnswer(peer));
          await pc.setRemoteDescription(peer.localDescription!);
        }
      } finally {
        await Promise.all(peers.map((pc) => pc.close()));
      }
    },
  );

  test.skipIf(seedSelected)("各操作を seed が通っている", () => {
    // Assert: 適用しない offer とその後の remote offer、保留中の offer と置き換え、交渉、複数 m-line、両側の rollback、構成の変更、停止を通っている
    for (const [name, count] of Object.entries(exercised)) {
      expect({ name, count: count > 0 }).toEqual({ name, count: true });
    }
  });
});
