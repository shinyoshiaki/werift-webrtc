import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { DtlsVersion } from "../../../src";
import {
  clientHellosOf,
  createDtlsPair,
  forgeAfterClientSends,
  helloVerifyRequestRecord,
  loseServerFlightsExceptHvrFor,
  observeDtlsPair,
  waitUntil,
} from "../../utils";
import { FORGED_RECORD_KINDS } from "../strictServerPromotion/generator";
import { drawLenientServerRace } from "./generator";

/**
 * The race of `lenientServerPromotionProperty.test.ts` against the real
 * werift DTLS 1.2 server (it echoes record
 * numbers and accepts the message_seq 0 cookie ClientHello): its
 * non-HelloVerifyRequest datagrams are lost for 0–3.5 s, and an off-path
 * forger, whose HelloVerifyRequest may park the engine first, sends 4–`STEPS`
 * HelloVerifyRequests (record numbers of CH-A, of a cookie ClientHello that
 * started at the fixed 0x10000, or any; message_seq 0, 1, 2 or large; its own
 * cookie) within 3.5 s of the first cookie ClientHello. Property: the client
 * never sends message_seq 1 and both sides connect. A timeout fails with the
 * cookie ClientHellos sent so far.
 *
 * Real sockets and time (about 1–5 s per seed): `npm test` runs
 * `WERIFT_DTLS_LENIENT_SERVER_E2E_SEEDS` (default 2) seeds from
 * `WERIFT_DTLS_LENIENT_SERVER_E2E_SEED` (default 1);
 * `npm run pbt:deep -- --suite lenientServerPromotion` runs more.
 */
describe("dual-stack client and the werift DTLS 1.2 server under flight 4 loss and forged HelloVerifyRequests (property)", () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_DTLS_LENIENT_SERVER_E2E",
    { seeds: 2, steps: 6 },
  );
  const covered = new Set<string>();

  test.each(cases)(
    title(
      "never promotes the cookie ClientHello and connects with the message_seq 0 transcript the server hashed",
    ),
    async ({ seed }) => {
      // Arrange: werift の DTLS 1.2 server、flight 4 の損失、偽 HelloVerifyRequest
      const random = seededRandom(seed);
      const race = drawLenientServerRace(random, steps);
      const lostMs = Math.min(race.flight4LostMs, 3_500);
      const pair = createDtlsPair({
        client: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
      });
      const forgerCookie = Buffer.alloc(16, 0xf0);
      if (race.forgerParked) {
        forgeAfterClientSends(pair, () => true, [
          helloVerifyRequestRecord({ cookie: forgerCookie, recordNumber: 7 }),
        ]);
      }
      const timers: ReturnType<typeof setTimeout>[] = [];
      let delivered = 0;
      const inner = pair.clientTransport.impair;
      let fired = false;
      pair.clientTransport.impair = (data, index) => {
        if (!fired && clientHellosOf(data).some((h) => h.cookieLength > 0)) {
          fired = true;
          for (const f of race.forged) {
            const record = helloVerifyRequestRecord({
              cookie: race.forgerParked ? forgerCookie : f.cookie,
              recordNumber: f.recordNumber,
              messageSeq: f.messageSeq,
            });
            timers.push(
              setTimeout(() => {
                if (pair.clientTransport.closed) return;
                delivered++;
                covered
                  .add(f.recordKind)
                  .add(`message_seq ${f.messageSeqKind}`);
                pair.clientTransport.onData(
                  record,
                  pair.serverTransport.address,
                );
              }, f.afterParkMs),
            );
          }
        }
        return inner ? inner(data, index) : [data];
      };
      loseServerFlightsExceptHvrFor(pair, lostMs);
      const seen = observeDtlsPair(pair);
      const context = `${replay(seed)} ${JSON.stringify({
        lostMs,
        forgerParked: race.forgerParked,
        forged: race.forged.map((f) => ({
          at: f.afterParkMs,
          record: f.recordNumber,
          messageSeq: f.messageSeq,
        })),
      })}`;
      const cookieHellosSent = () =>
        pair.clientTransport.sent
          .flatMap(clientHellosOf)
          .filter((h) => h.cookieLength > 0)
          .map((h) => `${h.messageSeq}:${h.cookie}`);

      try {
        // Act: 接続し、偽 HelloVerifyRequest がすべて届くまで観測する
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            seen.clientConnected &&
            seen.serverConnected &&
            delivered === race.forged.length,
          15_000,
        ).catch((e: Error) => {
          throw new Error(
            `${context} not connected (${e.message}); delivered ${delivered}; cookie ClientHellos ${JSON.stringify(cookieHellosSent())}; errors ${[...seen.clientErrors, ...seen.serverErrors].map((x) => x.message).join(", ")}`,
          );
        });

        // Assert: message_seq 1 を送らず、server が hash した message_seq 0 の
        // ClientHello と同じ transcript で両側が DTLS 1.2 で接続する
        expect(
          cookieHellosSent().filter((h) => !h.startsWith("0:")),
          context,
        ).toEqual([]);
        expect(seen.clientConnected && seen.serverConnected, context).toBe(
          true,
        );
        expect(pair.client.isDtls13, context).toBe(false);
        expect(seen.clientErrors, context).toEqual([]);
      } finally {
        for (const t of timers) clearTimeout(t);
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    25_000,
  );

  test.skipIf(seedSelected)("covers every forged record number kind", () => {
    // Assert: 偽 HelloVerifyRequest のレコード番号の種類をすべて届けた
    for (const key of FORGED_RECORD_KINDS) {
      expect(covered.has(key), key).toBe(true);
    }
  });
});
