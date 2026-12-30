import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  SRTP_REPLAY_WINDOW_SIZE,
  SrtpReplayWindow,
} from "../../../src/imports/rtp";
import { LOST_SIZE, MAX_HOLES } from "../../../src/media/receiver/nack";
import {
  createMediaRtpPacket,
  createRtxRtpPacket,
  createVideoReceiver,
  defaultVideoSsrc,
  getReceiverNack,
} from "../../media/rtpReceiverTestUtils";
import { randomNackArrivals } from "./generator";

/**
 * Property of the numbers NACK asks for on a stream with RTX paired by
 * `ssrc-group:FID`, judged by the numbers the sender really used and not by
 * another run of the implementation. Media and RTX have their own SSRC, so
 * each passes its own SRTP replay window (`SrtpReplayWindow`). After every
 * packet that passes:
 *
 * - no number that arrived, as media or by RTX, is asked for;
 * - every number missing since the first packet of the position is asked for,
 *   except those that were once older than the 150 newest missing ones, and
 *   nothing else is;
 * - missing numbers stay verifiable for a late RTX (`holeCountOf`) while there
 *   were never more than the ledger keeps (1,024);
 * - the numbers kept stay within their bounds: 1,024 missing ones and 150
 *   restored ahead of the media.
 *
 * CI runs `WERIFT_NACK_POSITION_SEEDS` (default 100) seeds from
 * `WERIFT_NACK_POSITION_SEED` (default 1), `WERIFT_NACK_POSITION_STEPS`
 * (default 200) arrivals each. A failing title prints the replay environment.
 */
describe("the position of NACK (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_NACK_POSITION",
    { seeds: 100, steps: 200 },
  );
  /** NACK が一度に要求する個数 */
  const MAX_REQUESTED = 150;
  const coverage = {
    "media dropped by the replay window": 0,
    "late media at the edge, with RTX ahead of the media": 0,
    "RTX before the first media": 0,
    "RTX older than the window": 0,
    "RTX too far ahead of the media": 0,
    "sequence number wrap": 0,
    "jump of half the numbers or more": 0,
    "RTX from before the jump": 0,
    "more missing numbers than NACK asks for": 0,
    "missing numbers asked for": 0,
    "restored numbers remembered": 0,
  };

  test.each(cases)(
    title("NACK asks for exactly the missing numbers"),
    ({ seed }) => {
      // Arrange: 媒体と RTX の SSRC ごとに replay window を持つ受信器
      const arrivals = randomNackArrivals(seededRandom(seed), steps);
      const { receiver } = createVideoReceiver({ nack: true, rtx: true });
      const nack = getReceiverNack(receiver);
      const mediaWindow = new SrtpReplayWindow();
      const arrived = new Set<number>();
      /** 要求の上限から一度外れた番号 */
      const givenUp = new Set<number>();
      /** 今の位置の最初と最大の媒体、RTX を含む最大 */
      let position:
        | { first: number; media: number; newest: number }
        | undefined;
      let rtxSeq = 0;
      /** 台帳の上限 (1,024 個) を超えたことがある */
      let ledgerFull = false;

      try {
        arrivals.forEach(({ kind, ext, jump }, i) => {
          if (kind === "media") {
            if (!mediaWindow.check(ext)) {
              coverage["media dropped by the replay window"]++;
              return;
            }
            mediaWindow.accept(ext);
          }
          const at = `step ${i} ${kind} ${ext}`;
          const media = createMediaRtpPacket({ sequenceNumber: ext & 0xffff });

          // Act: SRTP を通った packet を受信する
          receiver.handleRtpBySsrc(
            kind === "media"
              ? media
              : createRtxRtpPacket(media, 97, rtxSeq++ & 0xffff),
            {},
          );

          // Arrange: 送信側の番号で、位置と届いた番号を進める
          arrived.add(ext);
          if (kind === "media" && (!position || jump)) {
            position = { first: ext, media: ext, newest: ext };
            givenUp.clear();
            ledgerFull = false;
            if (jump) coverage["jump of half the numbers or more"]++;
          } else if (!position) {
            coverage["RTX before the first media"]++;
          } else {
            const ahead = ext - position.media;
            if (kind === "media") {
              if (
                position.newest > position.media &&
                -ahead < SRTP_REPLAY_WINDOW_SIZE &&
                position.newest - ext >= SRTP_REPLAY_WINDOW_SIZE
              ) {
                coverage[
                  "late media at the edge, with RTX ahead of the media"
                ]++;
              }
              position.media = Math.max(position.media, ext);
            } else if (ext < position.first) {
              coverage["RTX from before the jump"]++;
            } else if (-ahead >= SRTP_REPLAY_WINDOW_SIZE) {
              coverage["RTX older than the window"]++;
            }
            if (kind === "rtx" && ahead >= SRTP_REPLAY_WINDOW_SIZE) {
              coverage["RTX too far ahead of the media"]++;
            } else {
              if (ext - position.newest > SRTP_REPLAY_WINDOW_SIZE) {
                ledgerFull = true;
              }
              position.newest = Math.max(position.newest, ext);
            }
          }
          const missing: number[] = [];
          if (position) {
            for (let n = position.first + 1; n < position.newest; n++) {
              if (!arrived.has(n)) missing.push(n);
            }
            if (position.newest > 0xffff) coverage["sequence number wrap"]++;
          }
          for (const n of missing.slice(0, -MAX_REQUESTED)) givenUp.add(n);
          if (missing.length > SRTP_REPLAY_WINDOW_SIZE) ledgerFull = true;
          if (missing.length > MAX_REQUESTED) {
            coverage["more missing numbers than NACK asks for"]++;
          }

          // Assert: 届いた番号は求めず、届いていない番号だけをすべて求める
          const wanted = missing.filter((n) => !givenUp.has(n));
          if (wanted.length > 0) coverage["missing numbers asked for"]++;
          expect(nack.lostSeqNumbers, at).toEqual(
            wanted.map((n) => n & 0xffff),
          );
          // Assert: 覚えている番号は、どちらも上限を超えない
          const restored = nack.restoredCountOf(defaultVideoSsrc);
          expect(restored, at).toBeLessThanOrEqual(LOST_SIZE);
          expect(nack.holeCountOf(defaultVideoSsrc), at).toBeLessThanOrEqual(
            MAX_HOLES,
          );
          if (restored > 0) coverage["restored numbers remembered"]++;
          // Assert: 求めなくなった欠落も、遅い RTX のために残る
          if (!ledgerFull) {
            expect(nack.holeCountOf(defaultVideoSsrc), at).toBe(missing.length);
          }
        });
      } finally {
        receiver.stop();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered every situation the property is about",
    () => {
      // Assert: 場面がすべて出た
      for (const [key, hits] of Object.entries(coverage)) {
        expect(hits, key).toBeGreaterThan(0);
      }
    },
  );
});
