import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { COOKIE_CLIENT_HELLO_FIRST_RECORD_SEQUENCE } from "../../../src/context/dtls";
import { Flight3 } from "../../../src/flight/client/flight3";
import { arrangeFlight3Client } from "../../utils";
import {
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
