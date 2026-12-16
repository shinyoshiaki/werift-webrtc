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
import { Flight3 } from "../../../src/flight/client/flight3";
import { arrangeFlight3Client } from "../../utils";
import {
  drawPromotionEvent,
  drawPromotionScenario,
  drawScenario,
  type HelloVerifyRequestEvent,
  lateAnswersToFirstCopies,
} from "./generator";

/**
 * HelloVerifyRequest judgement property of the DTLS 1.2 client (the real
 * `Flight3`), for the DTLS 1.2-only cookie ClientHello and the dual-stack one
 * (message_seq 0), 1–4 copies of the first ClientHello, and a server that
 * echoes the ClientHello's record number (werift, OpenSSL) or numbers its
 * records itself from 0–2 (werift before this change), or whose record
 * number the caller does not know, with late answers,
 * repeats and re-challenges delivered in random order:
 * (a) a late answer to an older ClientHello (or a repeat of the cookie in
 * use) changes nothing and sends nothing; (b) a re-challenge of the current
 * cookie ClientHello (echoed, also with message_seq 0 as OpenSSL sends it, or
 * an unechoed one with the current message_seq) is followed with its cookie; (c) the cookie ClientHello keeps
 * its message_seq and starts at `COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE`.
 *
 * CI runs `WERIFT_DTLS_HVR_SEEDS` (default 100) seeds from
 * `WERIFT_DTLS_HVR_SEED` (default 1), `WERIFT_DTLS_HVR_STEPS` (default 12)
 * HelloVerifyRequests per seed. A failing title prints the replay environment.
 */
describe(
  "DTLS 1.2 client HelloVerifyRequest judgement (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_DTLS_HVR",
      { seeds: 100, steps: 12 },
    );
    const covered = new Set<string>();

    test.each(cases)(
      title(
        "ignores late answers to older ClientHellos and follows re-challenges of the current one with the same message_seq",
      ),
      async ({ seed }) => {
        // Arrange: 経路・server の採番・最初の ClientHello の写しの数を乱数で選び、
        // 最初の cookie（A）で cookie 付き ClientHello を送った client
        const random = seededRandom(seed);
        const scenario = drawScenario(random);
        const { path, server, copies, offset } = scenario;
        let nextFill = 2;
        const newCookie = () => nextFill++;
        const firstCookie = 1;
        const client =
          path === "dtls12"
            ? await arrangeFlight3Client({ sentClientHello: true })
            : await arrangeFlight3Client({
                dualStackCookieClientHello: {
                  cookieFill: firstCookie,
                  firstClientHelloRecords: [0],
                  firstRecord: COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE,
                },
              });
        const { transport, sent, dtls, hello, udp, hvr } = client;
        const receive = async (event: HelloVerifyRequestEvent) => {
          await new Flight3(udp, dtls).exec(
            hvr(event.cookieFill),
            event.messageSeq,
            event.recordSequence,
          );
          // 送信後に Flight4 待ち（flight 3）へ戻す
          dtls.flight = 3;
        };
        const context = `${replay(seed)} ${JSON.stringify(scenario)}`;
        try {
          if (path === "dtls12") {
            // 最初の ClientHello の写しを 0, 1, … 番で送り、写し 0 への応答で cookie A を受ける
            for (let copy = 0; copy < copies; copy++) {
              dtls.clientHelloRecordSequences.add(
                dtls.nextRecordSequenceNumber(0),
              );
            }
            await receive({
              expect: "rechallenge",
              origin: "echoed re-challenge",
              messageSeq: 0,
              recordSequence:
                server === "echo"
                  ? 0
                  : server === "independent"
                    ? offset
                    : undefined,
              cookieFill: firstCookie,
            });
          }
          const messageSeq = path === "dtls12" ? 1 : 0;
          // Assert: cookie 付き ClientHello は cookie A・決まった message_seq・65536 以上の番号
          expect(
            hello.cookie.equals(Buffer.alloc(20, firstCookie)),
            context,
          ).toBe(true);
          expect(hello.messageSeq, context).toBe(messageSeq);
          expect(
            dtls.cookieClientHelloFirstRecordSequence,
            context,
          ).toBeGreaterThanOrEqual(COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE);

          const pending = lateAnswersToFirstCopies({
            ...scenario,
            firstCookie,
            newCookie,
            random,
          });
          let independentNumber = offset + copies;
          let cookieInUse = firstCookie;
          for (let step = 0; step < steps; step++) {
            // Act: 遅れた応答を乱数の順で（複製も含めて）届けるか、再チャレンジを届ける
            let event: HelloVerifyRequestEvent;
            const canRechallenge = server === "echo" || path === "dtls12";
            const ownNumber = () =>
              server === "independent" ? independentNumber++ : undefined;
            if (server !== "echo" && path === "dtls12" && random.chance(0.15)) {
              // server 自身の番号（または番号なし）・現在の message_seq で、使用中の cookie を繰り返す
              event = {
                expect: "stale",
                origin:
                  "repeat of the cookie in use with the current message_seq",
                messageSeq,
                recordSequence: ownNumber(),
                cookieFill: cookieInUse,
              };
            } else if (
              canRechallenge &&
              (pending.length === 0 || random.chance(0.25))
            ) {
              event =
                server === "echo"
                  ? {
                      expect: "rechallenge",
                      origin: "echoed re-challenge",
                      // OpenSSL の DTLSv1_listen() は message_seq 0 のまま再チャレンジする
                      messageSeq: random.pick([messageSeq, 0]),
                      recordSequence:
                        dtls.cookieClientHelloFirstRecordSequence!,
                      cookieFill: newCookie(),
                    }
                  : {
                      expect: "rechallenge",
                      origin: "independent re-challenge",
                      messageSeq,
                      recordSequence: ownNumber(),
                      cookieFill: newCookie(),
                    };
            } else if (pending.length > 0) {
              const index = random.int(0, pending.length);
              event = pending[index];
              if (!random.chance(0.3)) pending.splice(index, 1);
            } else {
              break;
            }
            const before = {
              cookie: Buffer.from(hello.cookie),
              sent: sent.length,
              generation: dtls.hvrGeneration,
              firstRecord: dtls.cookieClientHelloFirstRecordSequence!,
            };
            await receive(event);
            covered.add(`${path}/${server}/${event.origin}`);

            const at = `${context} step=${step} ${JSON.stringify(event)}`;
            if (event.expect === "stale") {
              // Assert: (a) 古い応答では cookie・送信・再送の世代・message_seq が変わらない
              expect(hello.cookie.equals(before.cookie), at).toBe(true);
              expect(sent.length, at).toBe(before.sent);
              expect(dtls.hvrGeneration, at).toBe(before.generation);
            } else {
              // Assert: (b) 再チャレンジには新しい cookie で 1 回送り直す
              expect(
                hello.cookie.equals(Buffer.alloc(20, event.cookieFill)),
                at,
              ).toBe(true);
              expect(sent.length, at).toBe(before.sent + 1);
              expect(dtls.hvrGeneration, at).toBe(before.generation + 1);
              cookieInUse = event.cookieFill;
              // echo する server は、置き換えられた cookie 付き ClientHello にも遅れて応答する
              if (server === "echo") {
                pending.push({
                  expect: "stale",
                  origin: "late answer to an older cookie ClientHello",
                  messageSeq,
                  recordSequence: before.firstRecord,
                  cookieFill: newCookie(),
                });
              }
            }
            // Assert: (c) message_seq は進まない
            expect(hello.messageSeq, at).toBe(messageSeq);
          }
        } finally {
          await transport.close().catch(() => {});
        }
      },
    );

    test.skipIf(seedSelected)(
      "covers both cookie paths, both server kinds and every kind of HelloVerifyRequest",
      () => {
        // Assert: 各経路・server の種類で、古い応答と再チャレンジの両方を試した
        for (const key of [
          "dtls12/echo/late answer to a first ClientHello copy",
          "dtls12/echo/repeat of the cookie in use",
          "dtls12/echo/late answer to an older cookie ClientHello",
          "dtls12/echo/echoed re-challenge",
          "dtls12/independent/late answer to a first ClientHello copy",
          "dtls12/independent/independent re-challenge",
          "dtls12/independent/repeat of the cookie in use with the current message_seq",
          "dualStack/echo/late answer to a first ClientHello copy",
          "dualStack/echo/late answer to an older cookie ClientHello",
          "dualStack/echo/echoed re-challenge",
          "dualStack/independent/late answer to a first ClientHello copy",
          "dualStack/independent/repeat of the cookie in use",
          "dtls12/unnumbered/late answer to a first ClientHello copy",
          "dtls12/unnumbered/repeat of the cookie in use with the current message_seq",
          "dtls12/unnumbered/independent re-challenge",
          "dualStack/unnumbered/late answer to a first ClientHello copy",
        ]) {
          expect(covered.has(key), key).toBe(true);
        }
      },
    );
  },
);

/**
 * Promotion property of an unpinned dual-stack client's cookie ClientHello
 * (the real `DualCookieMessageSeqPromotion`, on a fake clock that starts when
 * the first message_seq 0 cookie ClientHello is sent), with an echoing
 * server, a pion/dtls-like server that ignores that ClientHello and numbers
 * its HelloVerifyRequests itself, or an off-path forger beside a DTLS 1.3
 * server, 1–4 CH-A copies before park, loss and duplicates:
 * (a) a HelloVerifyRequest is evidence exactly when its record number is
 * none of the client's ClientHello records and it carries the cookie in use
 * (a duplicate is the same evidence; an off-path forger knows that cookie
 * only when its own HelloVerifyRequest parked the engine, and an echoed
 * re-challenge may replace it, after which older evidence no longer counts);
 * an echoing server never gives evidence; (b) the promotion is never ready before
 * `DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS` or two round trips (0–1.2 s
 * measured at park), whichever is longer (a DTLS 1.3 server's ServerHello,
 * or a lenient DTLS 1.2 server's answer to the message_seq 0 cookie
 * ClientHello, wins), and is ready from then on exactly when evidence about
 * the cookie in use arrived;
 * (c) it happens at most once and stays latched; (d) a pion/dtls-like server
 * that sent more HelloVerifyRequests than CH-A copies went out before park
 * has given evidence; (e) the promotion keeps only the record numbers of the
 * client's own CH-A retransmissions, never anything of a HelloVerifyRequest.
 *
 * Same variables as the property above (`WERIFT_DTLS_HVR_SEEDS`,
 * `WERIFT_DTLS_HVR_SEED`, `WERIFT_DTLS_HVR_STEPS` events per seed).
 */
describe(
  "dual-stack cookie ClientHello message_seq promotion (property)",
  propertyOptions(),
  () => {
    const { cases, title, replay, steps, seedSelected } = propertySeeds(
      "WERIFT_DTLS_HVR",
      { seeds: 100, steps: 12 },
    );
    const covered = new Set<string>();

    test.each(cases)(
      title(
        "promotes to message_seq 1 once, only after the wait and only on a HelloVerifyRequest that echoes no ClientHello record",
      ),
      ({ seed }) => {
        // Arrange: server の種類・park 前の CH-A の数・損失率を乱数で選ぶ。
        // CH-A は 0, 1, … 番、cookie 付き ClientHello は 65536 番から
        const random = seededRandom(seed);
        const scenario = drawPromotionScenario(random);
        const { server, preParkCopies, offset, loss, roundTripMs } = scenario;
        // cookie: server（と park させた HelloVerifyRequest）の cookie が使用中。
        // エコーする再チャレンジで新しい cookie に替わりうる
        let cookieGeneration = 1;
        const cookieOf = (generation: number) => Buffer.alloc(8, generation);
        let inUse: Buffer = cookieOf(cookieGeneration);
        const otherCookie = cookieOf(0xee);
        const wait = Math.max(
          DUAL_COOKIE_MESSAGE_SEQ_PROMOTION_DELAY_MS,
          2 * roundTripMs,
        );
        const sent = new Set<number>();
        for (let n = 0; n < preParkCopies; n++) sent.add(n);
        let nextRecord = COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE;
        sent.add(nextRecord++);
        const parked = new Set<number>();
        // 時計は注入する（cookie 付き ClientHello を送った時刻が 0）
        let now = 0;
        const promotion = new DualCookieMessageSeqPromotion(
          roundTripMs,
          () => now,
        );
        promotion.noteCookieClientHelloSent(1);
        const delivered: { record: number; cookie: Buffer }[] = [];
        let evidenceCookie: Buffer | undefined;
        const independentRecords = new Set<number>();
        // pion 型の server は park させた HelloVerifyRequest に offset 番を使い、続きは
        // その次から（park 前の CH-A の番号と重なりうる）
        let independentNumber = offset + 1;
        let evidence = false;
        let promotions = 0;
        const context = `${replay(seed)} ${JSON.stringify(scenario)}`;

        for (let step = 0; step < steps * 2; step++) {
          now += random.int(0, 900);
          const event = drawPromotionEvent(random, server);
          // Act: 次の出来事を起こし、client に届く HelloVerifyRequest のレコード番号を決める
          let hvr: number | undefined;
          // echo / pion 型の server は自分の cookie（使用中）を繰り返す
          let cookie: Buffer = inUse;
          if (event === "echoed re-challenge with a new cookie") {
            // client が従う（エコーで確かめた）再チャレンジ: 使用中の cookie が替わる
            const n = nextRecord++;
            sent.add(n);
            inUse = cookieOf(++cookieGeneration);
            independentRecords.clear();
            covered.add(`${server}/${event}`);
            continue;
          }
          if (event === "CH-A retransmission") {
            const n = nextRecord++;
            promotion.noteParkedClientHelloRecord(n);
            parked.add(n);
            if (server === "echo") hvr = n;
            if (server === "independent") hvr = independentNumber++;
          } else if (event === "cookie ClientHello retransmission") {
            const n = nextRecord++;
            sent.add(n);
            // echo する server（OpenSSL）はその番号で再チャレンジしうる。pion は黙って捨てる
            if (server === "echo") hvr = n;
          } else if (event === "late answer to a CH-A copy before park") {
            hvr =
              server === "echo"
                ? random.int(0, preParkCopies)
                : independentNumber++;
          } else if (event === "duplicate HelloVerifyRequest") {
            if (delivered.length > 0) {
              const copy = random.pick(delivered);
              hvr = copy.record;
              cookie = copy.cookie;
            }
          } else {
            hvr = random.int(0, COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE + 8);
            // off-path の偽造者は、自分の HelloVerifyRequest で park させたときだけ
            // 使用中の cookie を知る
            cookie = scenario.forgerKnowsCookie ? inUse : otherCookie;
          }
          if (hvr === undefined || random.chance(loss)) continue;
          delivered.push({ record: hvr, cookie });
          if (server === "independent") independentRecords.add(hvr);

          const ours = sent.has(hvr) || parked.has(hvr);
          const cookieMatches = cookie.equals(inUse);
          const expectEvidence = promotions === 0 && !ours && cookieMatches;
          const at = `${context} step=${step} now=${now} ${event} record=${hvr} cookie=${cookie.toString("hex")} inUse=${inUse.toString("hex")}`;
          const isEvidence = promotion.noteHelloVerifyRequest(
            hvr,
            sent,
            cookie,
            inUse,
          );
          covered.add(
            `${server}/${event}/${isEvidence ? "evidence" : ours ? "echo" : cookieMatches ? "ignored" : "other cookie"}`,
          );

          // Assert: (a) 自分の ClientHello の番号でなく、使用中の cookie を運ぶときだけ
          // 証拠になる（重複は同じ証拠）
          expect(isEvidence, at).toBe(expectEvidence);
          if (server === "echo") expect(isEvidence, at).toBe(false);
          if (isEvidence) evidenceCookie = cookie;
          evidence = evidenceCookie?.equals(inUse) ?? false;

          // Assert: (b) 待ち時間の前は昇格しない。その後は使用中の cookie の証拠があれば昇格する
          const ready = promotion.readyToPromote(inUse);
          expect(ready, at).toBe(promotions === 0 && evidence && now >= wait);
          if (evidence && now < wait) {
            covered.add(`${server}/evidence before the wait`);
          }
          if (ready) {
            promotion.markPromoted();
            promotions++;
            covered.add(`${server}/promoted`);
          }
          // Assert: (e) 保持する番号は自分の CH-A 再送の分だけで、HelloVerifyRequest では増えない
          expect(promotion.retainedRecordCount, at).toBe(parked.size);
          // Assert: (c) 昇格は 1 回だけで、戻らない
          expect(promotions, at).toBeLessThanOrEqual(1);
          expect(promotion.promoted, at).toBe(promotions === 1);
          if (promotions === 1) {
            now += 60_000;
            expect(promotion.readyToPromote(inUse), at).toBe(false);
            now -= 60_000;
          }
        }

        // Assert: (d) park 前の CH-A より多くの HelloVerifyRequest を返した pion 型の
        // server は証拠を与えている
        if (
          server === "independent" &&
          independentRecords.size > preParkCopies
        ) {
          expect(
            promotion.evidenceRecordSequence !== undefined || promotions === 1,
            context,
          ).toBe(true);
        }
      },
    );

    test.skipIf(seedSelected)(
      "covers every server kind, evidence before the wait, promotion and echoed HelloVerifyRequests",
      () => {
        // Assert: 各 server の種類で、証拠・エコー・昇格を試した
        for (const key of [
          "echo/CH-A retransmission/echo",
          "echo/cookie ClientHello retransmission/echo",
          "echo/late answer to a CH-A copy before park/echo",
          "echo/duplicate HelloVerifyRequest/echo",
          "independent/CH-A retransmission/evidence",
          "independent/late answer to a CH-A copy before park/echo",
          "independent/duplicate HelloVerifyRequest/ignored",
          "independent/evidence before the wait",
          "independent/promoted",
          "forger/forged HelloVerifyRequest/evidence",
          "forger/forged HelloVerifyRequest/other cookie",
          "echo/echoed re-challenge with a new cookie",
          "independent/echoed re-challenge with a new cookie",
          "forger/duplicate HelloVerifyRequest/ignored",
          "forger/evidence before the wait",
          "forger/promoted",
        ]) {
          expect(covered.has(key), key).toBe(true);
        }
      },
    );
  },
);
