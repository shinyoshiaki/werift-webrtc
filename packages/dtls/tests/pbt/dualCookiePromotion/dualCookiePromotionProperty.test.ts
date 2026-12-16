import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE } from "../../../src/context/dtls";
import {
  DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS,
  DualCookieMessageSeqPromotion,
} from "../../../src/flight/client/dualCookieMessageSeq";
import { drawForgerRace } from "./generator";

/**
 * The promotion of an unpinned dual-stack client's cookie ClientHello to
 * message_seq 1 (the real `DualCookieMessageSeqPromotion` on an injected
 * clock, driven the way `DtlsClient` drives it) in a race between a real
 * DTLS 1.3 server and an off-path forger: round trip 0–3 s, 0–2 lost
 * ServerHello flights (the server answers each CH-A copy, sent at 0, 1 s,
 * 3 s, …), a forged HelloVerifyRequest that parks the engine before the first
 * ServerHello that gets through (so the measured round trip is the forger's
 * and the cookie in use is the forger's, the forger's strongest position)
 * and 1–`STEPS` more forged HelloVerifyRequests with fresh record numbers.
 * The first ServerHello that arrives ends the probing phase (the client
 * commits to DTLS 1.3 and drops the promotion state):
 * (a) message_seq 1 is never sent earlier than
 * `DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS` after the first cookie
 * ClientHello; (b) when the ServerHello arrives within 2 s of the first CH-A
 * (no loss and a round trip under 2 s, or one lost flight and a round trip
 * under 1 s), message_seq 1 is never sent; (c) otherwise it is sent exactly
 * when the wait ends before the ServerHello and a forged HelloVerifyRequest
 * arrived before both: the residual risk the changelog and README describe.
 *
 * CI runs `WERIFT_DTLS_DUAL_COOKIE_PROMOTION_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_DUAL_COOKIE_PROMOTION_SEED` (default 1), with up to
 * `WERIFT_DTLS_DUAL_COOKIE_PROMOTION_STEPS` (default 6) more forged
 * HelloVerifyRequests per seed. A failing title prints the replay environment.
 */
describe(
  "dual-stack cookie ClientHello promotion against a DTLS 1.3 server and a forger (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_DTLS_DUAL_COOKIE_PROMOTION",
      { seeds: 200, steps: 6 },
    );
    const covered = new Set<string>();

    test.each(cases)(
      title(
        "never sends message_seq 1 before a ServerHello that arrives within 2 s of the first CH-A, nor before the wait",
      ),
      ({ seed }) => {
        // Arrange: 往復・失う ServerHello の数・偽 HelloVerifyRequest の時刻を乱数で選ぶ。
        // 時計は注入し、最初の CH-A を送った時刻を 0 にする
        const random = seededRandom(seed);
        const race = drawForgerRace(random, random.int(1, steps + 1));
        const { serverHelloAt, forgedAt } = race;
        let now = 0;
        const [parkedAt, ...laterForged] = forgedAt;
        // park させた偽 HelloVerifyRequest の時刻が往復の測定値になり、
        // そのとき cookie 付き ClientHello（65536 番）を送る
        now = parkedAt;
        const promotion = new DualCookieMessageSeqPromotion(
          parkedAt,
          () => now,
        );
        promotion.noteCookieClientHelloSent(1);
        const sent = new Set([0, COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE]);
        // park させた偽 HelloVerifyRequest の cookie が使用中なので、偽造者はそれを知っている
        const forgedCookie = Buffer.alloc(8, 0xee);
        const dueAt = promotion.dueAt!;
        const context = `${replay(seed)} ${JSON.stringify({ ...race, dueAt })}`;

        // Act: ServerHello が届くまで、偽 HelloVerifyRequest と待ち時間の終わり
        // （client の wake-up）を時刻順に起こし、昇格した時刻を記録する
        let promotedAt: number | undefined;
        let firstEvidenceAt: number | undefined;
        const events = [
          ...laterForged.map((at, i) => ({ at, record: 0x7000 + i })),
          { at: dueAt, record: undefined },
        ].sort((a, b) => a.at - b.at);
        for (const event of events) {
          if (event.at >= serverHelloAt || promotion.promoted) break;
          now = event.at;
          if (
            event.record !== undefined &&
            promotion.noteHelloVerifyRequest(
              event.record,
              sent,
              forgedCookie,
              forgedCookie,
            )
          ) {
            firstEvidenceAt ??= now;
          }
          if (promotion.readyToPromote(forgedCookie)) {
            promotion.markPromoted();
            promotedAt = now;
          }
        }

        // 文書化した境界（定数から導かず固定する）: 最初の CH-A から 2 s 以内の ServerHello
        const DOCUMENTED_BOUND_MS = 2_000;
        const withinBound = serverHelloAt < DOCUMENTED_BOUND_MS;
        covered.add(
          `${race.serverHelloLosses} lost/${withinBound ? "within" : "beyond"}/${promotedAt === undefined ? "not promoted" : "promoted"}`,
        );
        // Assert: (a) 最初の cookie 付き ClientHello から待ち時間が過ぎるまで昇格しない
        if (promotedAt !== undefined) {
          expect(promotedAt - parkedAt, context).toBeGreaterThanOrEqual(
            DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS,
          );
        }
        // Assert: (b) 最初の CH-A から 2 s 以内に ServerHello が届けば昇格しない
        if (withinBound) expect(promotedAt, context).toBeUndefined();
        // Assert: (c) それ以外は、待ち時間の終わりも偽 HelloVerifyRequest も
        // ServerHello より前のときに限り、待ち時間の終わりかその後の証拠で昇格する
        const expected =
          firstEvidenceAt !== undefined && dueAt < serverHelloAt
            ? Math.max(dueAt, firstEvidenceAt)
            : undefined;
        expect(promotedAt, context).toBe(expected);
      },
    );

    test.skipIf(seedSelected)(
      "covers every number of lost ServerHello flights inside and beyond the bound",
      () => {
        // Assert: 境界の内側（昇格しない）と外側（昇格する）を、損失 0–2 回で試した
        for (const key of [
          "0 lost/within/not promoted",
          "1 lost/within/not promoted",
          "0 lost/beyond/promoted",
          "1 lost/beyond/promoted",
          "2 lost/beyond/promoted",
          "1 lost/beyond/not promoted",
        ]) {
          expect(covered.has(key), key).toBe(true);
        }
      },
    );
  },
);
