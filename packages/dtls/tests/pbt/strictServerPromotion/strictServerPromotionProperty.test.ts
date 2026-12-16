import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { DtlsVersion } from "../../../src";
import {
  clientHellosOf,
  createDtlsPair,
  emulateStrictMessageSeqServer,
  helloVerifyRequestRecord,
  observeDtlsPair,
  waitUntil,
} from "../../utils";
import {
  drawForgedHelloVerifyRequests,
  FORGED_MESSAGE_SEQ_KINDS,
  FORGED_RECORD_KINDS,
} from "./generator";

/**
 * An unpinned dual-stack client against a pion/dtls-like DTLS 1.2 server
 * (`emulateStrictMessageSeqServer`: drops, or answers with a
 * HelloVerifyRequest, a message_seq 0 cookie ClientHello; numbers its records
 * itself), while 4–`STEPS` forged HelloVerifyRequests (message_seq 0, 1, 2 or
 * large; any cookie of 1–32 bytes; record numbers of CH-A, of a cookie
 * ClientHello that started at the fixed 0x10000, or any) arrive during the
 * promotion wait, after the server's HelloVerifyRequest parked the engine:
 * (a) the client sends message_seq 1 once and never message_seq 0 after it;
 * (b) every cookie ClientHello carries the server's cookie, never a forged
 * one (evidence must carry the cookie in use, and on this path only an
 * echoing re-challenge replaces it); (c) both sides connect. A timeout fails
 * with the cookie ClientHellos sent so far.
 *
 * Real sockets and time (about 2–3 s per seed): `npm test` runs
 * `WERIFT_DTLS_STRICT_SERVER_PROMOTION_SEEDS` (default 3) seeds from
 * `WERIFT_DTLS_STRICT_SERVER_PROMOTION_SEED` (default 1) with up to
 * `WERIFT_DTLS_STRICT_SERVER_PROMOTION_STEPS` (default 8) forged
 * HelloVerifyRequests; `npm run pbt:deep -- --suite strictServerPromotion`
 * runs more. A failing title prints the replay environment.
 */
describe("dual-stack client and a pion/dtls-like server under forged HelloVerifyRequests with any cookie (property)", () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_DTLS_STRICT_SERVER_PROMOTION",
    { seeds: 3, steps: 8 },
  );
  const covered = new Set<string>();

  test.each(cases)(
    title(
      "promotes once with the server's cookie and connects whatever cookies the forged HelloVerifyRequests carry",
    ),
    async ({ seed }) => {
      // Arrange: pion 型の server（message_seq 0 の cookie 付き ClientHello を捨てるか
      // HelloVerifyRequest で返す）と、park 後の待ち時間中に届く偽 HelloVerifyRequest
      const random = seededRandom(seed);
      const answerCookieHelloWithHvr = random.chance(0.5);
      const forged = drawForgedHelloVerifyRequests(
        random,
        random.int(1, steps + 1),
      );
      const pair = createDtlsPair({
        client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
      });
      const server = emulateStrictMessageSeqServer(pair, {
        answerCookieHelloWithHvr,
      });
      const seen = observeDtlsPair(pair);
      const context = `${replay(seed)} ${JSON.stringify({
        answerCookieHelloWithHvr,
        forged: forged.map((f) => ({ ...f, cookie: f.cookie.toString("hex") })),
      })}`;
      const timers: ReturnType<typeof setTimeout>[] = [];

      try {
        // Act: 接続を始め、server の HelloVerifyRequest で park したら偽
        // HelloVerifyRequest を乱数の時刻に届ける
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () => pair.client.dualAssociationPhase === "probing",
          5_000,
        );
        for (const f of forged) {
          const record = helloVerifyRequestRecord({
            cookie: f.cookie,
            recordNumber: f.recordNumber,
            messageSeq: f.messageSeq,
          });
          timers.push(
            setTimeout(() => {
              if (!pair.clientTransport.closed) {
                covered
                  .add(f.recordKind)
                  .add(`message_seq ${f.messageSeqKind}`);
                pair.clientTransport.onData(
                  record,
                  pair.serverTransport.address,
                );
              }
            }, f.afterParkMs),
          );
        }
        const cookieHellosSent = () =>
          pair.clientTransport.sent
            .flatMap(clientHellosOf)
            .filter((h) => h.cookieLength > 0);
        await waitUntil(
          () => seen.clientConnected && seen.serverConnected,
          15_000,
        ).catch((e: Error) => {
          throw new Error(
            `${context} not connected (${e.message}); cookie ClientHellos ${JSON.stringify(
              cookieHellosSent().map((h) => `${h.messageSeq}:${h.cookie}`),
            )}; server cookies ${JSON.stringify([...server.cookies])}; errors ${seen.clientErrors.map((x) => x.message).join(", ")}`,
          );
        });

        const cookieHellos = cookieHellosSent();
        const promotedAt = cookieHellos.findIndex((h) => h.messageSeq === 1);
        // Assert: (a) message_seq 1 に 1 回上げ、その後 0 に戻らない
        expect(promotedAt, context).toBeGreaterThanOrEqual(0);
        expect(
          cookieHellos.slice(promotedAt).every((h) => h.messageSeq === 1),
          context,
        ).toBe(true);
        // Assert: (b) cookie 付き ClientHello はすべて server の cookie で、偽の cookie を使わない
        for (const h of cookieHellos) {
          expect(server.cookies.has(h.cookie), context).toBe(true);
        }
        // Assert: (c) 両側が DTLS 1.2 で接続する
        expect(seen.clientConnected && seen.serverConnected, context).toBe(
          true,
        );
        expect(pair.client.isDtls13, context).toBe(false);
      } finally {
        for (const t of timers) clearTimeout(t);
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    25_000,
  );

  test.skipIf(seedSelected)(
    "covers every forged record number kind and message_seq kind",
    () => {
      // Assert: 偽 HelloVerifyRequest のレコード番号と message_seq の種類をすべて届けた
      for (const key of [
        ...FORGED_RECORD_KINDS,
        ...FORGED_MESSAGE_SEQ_KINDS.map((k) => `message_seq ${k}`),
      ]) {
        expect(covered.has(key), key).toBe(true);
      }
    },
  );
});
