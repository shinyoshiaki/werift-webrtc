import { describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP_STATE } from "../../../src";
import { CookieEchoChunk, DataChunk } from "../../../src/chunk";
import {
  createLossyEndpointPair,
  findFlightSizeViolation,
  flushImmediates,
  internalsOf,
  sentQueueOf,
} from "../../utils";

/**
 * COOKIE ECHO retransmission property (RFC 9260 §5.1): for messages queued
 * before the association is up, random handshake loss, T1 expiry and
 * `retransmitStartNow()` in any order,
 *
 * - every COOKIE ECHO carries exactly the DATA of the first one that is
 *   neither acknowledged nor abandoned (same TSNs), however it was resent;
 * - nothing but COOKIE ECHO packets carries DATA before the association is up;
 * - every reliable message arrives once, in order.
 *
 * CI runs `WERIFT_SCTP_COOKIE_ECHO_SEEDS` (default 80) seeds from
 * `WERIFT_SCTP_COOKIE_ECHO_SEED` (default 1),
 * `WERIFT_SCTP_COOKIE_ECHO_STEPS` (default 12) operations each. A failing
 * title prints the replay environment.
 */
describe(
  "SCTP COOKIE ECHO retransmission (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_SCTP_COOKIE_ECHO",
      { seeds: 80, steps: 12 },
    );
    const coverage = {
      resentByT1: 0,
      resentNow: 0,
      resentWithData: 0,
      unreliable: 0,
    };

    test.each(cases)(
      title("always resends the DATA bundled with the first COOKIE ECHO"),
      async ({ seed }) => {
        // Arrange: 接続前にメッセージを積んだ client と、パケットを落とす経路
        const random = seededRandom(seed);
        const { endpoints, control, stop } = createLossyEndpointPair([
          "client",
          "server",
        ]);
        const [client, server] = endpoints;
        const internal = internalsOf(client);
        const at = (claim: string) => `${replay(seed)} ${claim}`;
        const violations: string[] = [];
        const loss = random.pick([0, 0.3, 0.6]);
        let firstData: number[] | undefined;
        let resending: "resentByT1" | "resentNow" = "resentByT1";
        control.dropIf = () => {
          const { chunks } = control.wire[control.wire.length - 1];
          const data = chunks
            .filter((c): c is DataChunk => c instanceof DataChunk)
            .map((c) => c.tsn);
          if (chunks[0] instanceof CookieEchoChunk) {
            if (!firstData) {
              firstData = data;
            } else {
              coverage[resending]++;
              if (data.length > 0) coverage.resentWithData++;
              const outstanding = new Set(
                sentQueueOf(client)
                  .filter((c) => !c.acked && !c.abandoned)
                  .map((c) => c.tsn),
              );
              const expected = firstData.filter((tsn) => outstanding.has(tsn));
              if (data.join() !== expected.join()) {
                violations.push(
                  at(`COOKIE ECHO with [${data}], expected [${expected}]`),
                );
              }
            }
          } else if (
            data.length > 0 &&
            internal.associationState !== SCTP_STATE.ESTABLISHED
          ) {
            violations.push(at(`DATA [${data}] before the association is up`));
          }
          return random.chance(loss);
        };
        const received: string[] = [];
        server.onReceive.subscribe((_s, _p, data) => {
          received.push(data.toString().replace(/\.*$/, ""));
        });
        const reliable: string[] = [];
        let id = 0;
        const send = () => {
          const unreliable = random.chance(0.2);
          const name = `${unreliable ? "u" : "r"}${id++}`;
          const size = random.chance(0.3)
            ? random.int(1000, 3000)
            : random.int(8, 200);
          if (unreliable) coverage.unreliable++;
          else reliable.push(name);
          void client.send(1, 51, Buffer.from(name.padEnd(size, ".")), {
            ordered: true,
            maxRetransmits: unreliable ? 0 : undefined,
          });
        };

        try {
          server.setRemotePort(5000);
          void server.start(5000);
          await client.start(5000);
          for (let i = random.int(1, 5); i > 0; i--) send();

          for (let step = 0; step < steps; step++) {
            const op = random.pick(["now", "now", "time", "wait", "send"]);
            if (op === "now") {
              // Act: 下位層の都合で、T1 を待たずに再送する
              resending = "resentNow";
              client.retransmitStartNow();
              resending = "resentByT1";
            } else if (op === "time") {
              // Act: T1 / T3 が満了しうる時間を進める
              await vi.advanceTimersByTimeAsync(random.int(1, 4000));
            } else if (op === "send") {
              // Act: 接続の途中でも送る
              send();
            } else {
              // Act: 経路上のパケットを届ける
              await flushImmediates(random.int(1, 4));
            }
            // Assert: 送信中のバイト数の会計が合っている
            expect(
              findFlightSizeViolation(client),
              at(`step ${step} ${op}`),
            ).toBe(undefined);
          }

          // Act: 損失を止め、確立して全件届くまで進める
          const observe = control.dropIf;
          control.dropIf = () => {
            observe();
            return false;
          };
          for (
            let i = 0;
            i < 60 &&
            (client.associationState !== SCTP_STATE.ESTABLISHED ||
              sentQueueOf(client).length > 0 ||
              internal.outboundQueue.length > 0);
            i++
          ) {
            await vi.advanceTimersByTimeAsync(5_000);
            await flushImmediates();
          }

          // Assert: どの COOKIE ECHO も、最初に同梱した未確認の DATA をすべて含む
          expect(violations).toEqual([]);
          // Assert: 信頼性のあるメッセージが、1 回ずつ順番どおりに届く
          expect(client.associationState, at("state")).toBe(
            SCTP_STATE.ESTABLISHED,
          );
          expect(
            received.filter((name) => name.startsWith("r")),
            at("received"),
          ).toEqual(reliable);
        } finally {
          await stop();
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds resend the COOKIE ECHO by T1 and by retransmitStartNow, with DATA, and send unreliable messages",
      () => {
        // Assert: 既定シードで各経路が少なくとも 1 回検査されている
        for (const [name, count] of Object.entries(coverage)) {
          expect(count, name).toBeGreaterThan(0);
        }
      },
    );
  },
);
