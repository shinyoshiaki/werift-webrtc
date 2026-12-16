import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { DualCookieMessageSeqPromotion } from "../../../src/flight/client/dualCookieMessageSeq";
import { drawLenientServerRace, LENIENT_SERVER_KINDS } from "./generator";

/** CH-A retransmission times of the parked DTLS 1.3 engine (initial RTO 1 s, doubling). */
const CH_A_RETRANSMISSIONS_MS = [1_000, 3_000, 7_000, 15_000];
/** Times after accepting the cookie ClientHello at which the server (re)sends flight 4. */
const FLIGHT4_TRANSMISSIONS_MS = [0, 500, 1_500, 3_000, 5_000, 8_000, 12_000];
/** Where the unpinned cookie path's record numbers start (any number above CH-A's). */
const COOKIE_PATH_START = 0x1234_5678;

/**
 * The promotion of an unpinned dual-stack client's cookie ClientHello
 * against DTLS 1.2 servers that accept the message_seq 0 cookie ClientHello
 * (the real `DualCookieMessageSeqPromotion` on an injected clock, driven the
 * way `DtlsClient` drives it), with loss of the server's flight 4 for 0–4 s
 * after CH-A, a round trip of 0–1.5 s and an off-path forger (its
 * HelloVerifyRequest may park the engine, so the cookie in use is its own
 * until an echoing server re-challenges; `Flight3` follows no other
 * re-challenge on this path, see the e2e tests). Promoting after the server
 * accepted a message_seq 0 cookie ClientHello with the same cookie makes the
 * transcripts differ (handshake_failure). Property: that happens only with a
 * server that numbers its HelloVerifyRequests itself and repeats its cookie,
 * and only when its flight 4 arrives after the wait (the residual risk the
 * changelog and README describe); an echoing server is never promoted.
 *
 * `WERIFT_DTLS_LENIENT_SERVER_PROMOTION_SEEDS` (default 300) seeds from
 * `WERIFT_DTLS_LENIENT_SERVER_PROMOTION_SEED` (default 1), with up to
 * `WERIFT_DTLS_LENIENT_SERVER_PROMOTION_STEPS` (default 6) forged
 * HelloVerifyRequests. A failing title prints the replay environment.
 */
describe(
  "dual-stack cookie ClientHello promotion against DTLS 1.2 servers that accept message_seq 0 (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_DTLS_LENIENT_SERVER_PROMOTION",
      { seeds: 300, steps: 6 },
    );
    const covered = new Set<string>();

    test.each(cases)(
      title(
        "promotes after the server accepted the message_seq 0 cookie ClientHello only for a non-echoing same-cookie server whose flight 4 arrives after the wait",
      ),
      ({ seed }) => {
        // Arrange: server の種類・往復・flight 4 を失う時間・偽造者を乱数で選ぶ。
        // 時計は注入し、最初の CH-A を送った時刻を 0 にする
        const random = seededRandom(seed);
        const race = drawLenientServerRace(random, steps);
        const { server, roundTripMs: rtt, flight4LostMs, forgerParked } = race;
        const answersChAAfterAccept = random.chance(0.5);
        const serverCookie = Buffer.alloc(8, 0x5e);
        const forgerCookie = Buffer.alloc(8, 0xf0);
        const otherCookie = Buffer.alloc(8, 0x0e);
        // 偽造者の HelloVerifyRequest は server のものより先に届いて park させる
        const parkedAt = forgerParked ? 0 : rtt;
        let now = parkedAt;
        let cookieInUse = forgerParked ? forgerCookie : serverCookie;
        const promotion = new DualCookieMessageSeqPromotion(
          parkedAt,
          () => now,
        );
        promotion.noteCookieClientHelloSent(1);
        const dueAt = promotion.dueAt!;
        let nextRecord = COOKIE_PATH_START;
        const sent = new Set([0, nextRecord++]);
        // server が message_seq 0 の cookie 付き ClientHello を受け付ける時刻。エコーしない
        // server は偽の cookie への再チャレンジを client に従ってもらえないので受け付けない
        const acceptedAt = !forgerParked
          ? parkedAt + rtt / 2
          : server === "echo"
            ? parkedAt + rtt + rtt / 2
            : Number.POSITIVE_INFINITY;
        const flight4At =
          FLIGHT4_TRANSMISSIONS_MS.map((t) => acceptedAt + t + rtt / 2).find(
            (t) => t >= flight4LostMs,
          ) ?? Number.POSITIVE_INFINITY;
        const context = `${replay(seed)} ${JSON.stringify({
          ...race,
          forged: race.forged.map((f) => ({
            at: f.afterParkMs,
            kind: f.recordKind,
          })),
          answersChAAfterAccept,
          dueAt,
          acceptedAt,
          flight4At,
        })}`;

        // HelloVerifyRequest が client に届く出来事（時刻順）
        type Arrival = {
          at: number;
          record?: number;
          cookie?: Buffer;
          rechallenge?: true;
        };
        const arrivals: Arrival[] = [];
        let ownNumber = 1;
        let freshCookie = 0x80;
        for (const t of CH_A_RETRANSMISSIONS_MS) {
          if (t <= parkedAt) continue;
          const record = nextRecord++;
          promotion.noteParkedClientHelloRecord(record);
          if (!answersChAAfterAccept && t + rtt / 2 >= acceptedAt) continue;
          arrivals.push(
            server === "echo"
              ? { at: t + rtt, record, cookie: serverCookie }
              : {
                  at: t + rtt,
                  record: ownNumber++,
                  cookie:
                    server === "own numbers, same cookie"
                      ? serverCookie
                      : Buffer.alloc(8, freshCookie++),
                },
          );
        }
        if (forgerParked && server === "echo") {
          // 偽の cookie の ClientHello に、server がそのレコード番号をエコーして再チャレンジする
          arrivals.push({ at: parkedAt + rtt, rechallenge: true });
        }
        for (const f of race.forged) {
          arrivals.push({
            at: parkedAt + f.afterParkMs,
            record: f.recordNumber,
            cookie: forgerParked ? forgerCookie : otherCookie,
          });
        }
        arrivals.push({ at: dueAt });
        arrivals.sort((a, b) => a.at - b.at);

        // Act: flight 4 が届くまで、HelloVerifyRequest と待ち時間の終わりを時刻順に起こす
        let promotedAt: number | undefined;
        let promotedCookie: Buffer | undefined;
        for (const arrival of arrivals) {
          if (arrival.at >= flight4At || promotion.promoted) break;
          now = Math.max(now, arrival.at);
          if (arrival.rechallenge) {
            const record = nextRecord++;
            sent.add(record);
            cookieInUse = serverCookie;
          } else if (arrival.record !== undefined && arrival.cookie) {
            promotion.noteHelloVerifyRequest(
              arrival.record,
              sent,
              arrival.cookie,
              cookieInUse,
            );
          }
          if (now >= dueAt && promotion.readyToPromote(cookieInUse)) {
            promotion.markPromoted();
            promotedAt = now;
            promotedCookie = cookieInUse;
          }
        }

        const mismatch =
          promotedAt !== undefined &&
          acceptedAt < Number.POSITIVE_INFINITY &&
          promotedCookie!.equals(serverCookie);
        covered.add(
          `${server}/${forgerParked ? "forger parked" : "server parked"}/${mismatch ? "mismatch" : promotedAt === undefined ? "not promoted" : "promoted, nothing accepted"}`,
        );
        // Assert: 待ち時間より前に昇格しない
        if (promotedAt !== undefined) {
          expect(promotedAt, context).toBeGreaterThanOrEqual(dueAt);
        }
        // Assert: エコーする server は昇格させない
        if (server === "echo") expect(promotedAt, context).toBeUndefined();
        // Assert: transcript が食い違うのは、自分で採番して同じ cookie を繰り返す
        // server の flight 4 が待ち時間の後に届く場合だけ（文書化した残余リスク）
        if (mismatch) {
          expect(server, context).toBe("own numbers, same cookie");
          expect(flight4At, context).toBeGreaterThanOrEqual(dueAt);
        }
      },
    );

    test.skipIf(seedSelected)(
      "covers each server kind with and without a forger that parked the engine, and the residual mismatch",
      () => {
        // Assert: 各 server と偽造者の組み合わせで、昇格しない場合と残余リスクの場合を試した
        // （エコーしない server は偽の cookie への再チャレンジに従ってもらえず、
        // 何も受け付けないので、偽造者が park させると昇格しても食い違わない）
        for (const key of [
          ...LENIENT_SERVER_KINDS.map((s) => `${s}/server parked/not promoted`),
          "echo/forger parked/not promoted",
          "own numbers, fresh cookie/forger parked/promoted, nothing accepted",
          "own numbers, same cookie/forger parked/promoted, nothing accepted",
          "own numbers, same cookie/server parked/mismatch",
        ]) {
          expect(covered.has(key), key).toBe(true);
        }
      },
    );
  },
);
