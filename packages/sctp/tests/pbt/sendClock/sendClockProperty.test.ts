import { afterEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP, SCTP_STATE } from "../../../src";
import {
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
} from "../../../src/chunk";
import {
  createMemoryTransportPair,
  findFlightSizeViolation,
  internalsOf,
  settle,
} from "../../utils";

/**
 * SCTP send clock property: two associations over a lossy path, where the wall
 * clock moves on (sometimes back) at every `Date.now()` read, so a lifetime
 * can run out between any two decisions of one transmission. For random
 * messages (1 to 5 fragments, with and without a lifetime or maxRetransmits,
 * ordered and unordered, some sent before the association is up and bundled
 * with the COOKIE ECHO), small and default MTUs and random cwnd:
 *
 * - every DATA chunk on the wire carries the bytes of its fragment, never an
 *   empty payload, and its TSN was not skipped by an earlier FORWARD-TSN;
 * - flightSize is the bookSize sum of the in-flight chunks after every step;
 * - in the end the receiver's cumulative TSN covers every TSN: what was
 *   abandoned was skipped by a FORWARD-TSN;
 * - every message without a limit is delivered once, intact, and a limited one
 *   at most once, intact.
 *
 * CI runs `WERIFT_SCTP_SEND_CLOCK_SEEDS` (default 150) seeds from
 * `WERIFT_SCTP_SEND_CLOCK_SEED` (default 1), `WERIFT_SCTP_SEND_CLOCK_STEPS`
 * (default 12) operations each. A failing title prints the replay environment.
 */

type Fragment = { size: number; fill: number };

describe("SCTP send clock (property)", propertyOptions(), () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_SEND_CLOCK",
    { seeds: 150, steps: 12 },
  );
  const coverage = {
    abandonedFragmented: 0,
    deliveredFragmented: 0,
    abandonedAfterFirstFragment: 0,
    retransmitted: 0,
    forwardTsn: 0,
    dataWithCookieEcho: 0,
    clockBack: 0,
  };

  test.each(cases)(
    title(
      "never sends abandoned or empty DATA, whenever the clock crosses a lifetime",
    ),
    async ({ seed }) => {
      // Arrange: 読むたびに進む壁時計
      vi.useFakeTimers({
        toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
      });
      const random = seededRandom(seed);
      const at = (label: string) => `${replay(seed)} ${label}`;
      const fakeNow = Date.now.bind(Date);
      let skew = 0;
      let ticking = true;
      vi.spyOn(Date, "now").mockImplementation(() => {
        if (ticking && random.chance(0.4)) skew += random.int(1, 6);
        return fakeNow() + skew;
      });

      // Arrange: 損失のある経路。送った DATA は元の断片と照合する
      const fragments = new Map<number, Fragment>();
      const onWire = new Set<number>();
      let forwardedTo: number | undefined;
      let lossy = true;
      let failure: unknown;
      const check = (packet: Buffer) => {
        const chunks = parsePacket(packet)[3];
        for (const chunk of chunks) {
          if (chunk instanceof ForwardTsnChunk) {
            forwardedTo = chunk.cumulativeTsn;
            coverage.forwardTsn++;
          }
          if (!(chunk instanceof DataChunk)) continue;
          if (chunks[0] instanceof CookieEchoChunk) {
            coverage.dataWithCookieEcho++;
          }
          const { size, fill } = fragments.get(chunk.tsn)!;
          // Assert: 中身は空にならず、元のメッセージの該当部分と一致する
          expect(chunk.userData.length, at(`size of ${chunk.tsn}`)).toBe(size);
          expect(
            chunk.userData.every((byte) => byte === fill),
            at(`bytes of ${chunk.tsn}`),
          ).toBe(true);
          // Assert: 飛ばした TSN は送らない
          if (forwardedTo !== undefined) {
            expect(
              (chunk.tsn - forwardedTo) >>> 0,
              at(`skipped ${chunk.tsn}`),
            ).toBeLessThan(0x80000000);
          }
          if (onWire.has(chunk.tsn)) coverage.retransmitted++;
          onWire.add(chunk.tsn);
        }
      };
      const transports = createMemoryTransportPair({
        dropClient: (packet) => {
          try {
            check(packet);
          } catch (error) {
            // transport.send の例外は損失の扱いになるので、後で投げ直す
            failure ??= error;
          }
          return lossy && random.chance(0.2);
        },
        dropServer: () => lossy && random.chance(0.1),
      });
      const mtu = random.chance(0.5) ? random.int(120, 400) : undefined;
      const client = SCTP.client(transports.client, 5000, { mtu });
      const server = SCTP.server(transports.server, 5000);
      const internal = internalsOf(client);
      const received: string[] = [];
      server.onReceive.subscribe((_stream, _ppId, data) => {
        received.push(`${data[0]}:${data.length}`);
        if (!data.every((byte) => byte === data[0])) {
          failure ??= new Error(at("mixed payload"));
        }
      });

      const messages: {
        key: string;
        limited: boolean;
        tsns: number[];
        result?: string;
      }[] = [];
      const send = () => {
        const max = internal.maxPayloadSize as number;
        const size = random.chance(0.6)
          ? random.int(max + 1, 5 * max)
          : random.int(1, 80);
        const fill = messages.length + 1;
        const tsns: number[] = [];
        for (let pos = 0, tsn = internal.localTsn; pos < size; pos += max) {
          fragments.set(tsn, { size: Math.min(max, size - pos), fill });
          tsns.push(tsn);
          tsn = (tsn + 1) % 0x100000000;
        }
        const expiry = random.chance(0.6)
          ? Date.now() + random.int(0, 60)
          : undefined;
        const maxRetransmits = random.chance(0.2)
          ? random.int(0, 3)
          : undefined;
        const message: (typeof messages)[number] = {
          key: `${fill}:${size}`,
          limited: expiry !== undefined || maxRetransmits !== undefined,
          tsns,
        };
        messages.push(message);
        void client
          .send(random.int(0, 3), 53, Buffer.alloc(size, fill), {
            expiry,
            maxRetransmits,
            ordered: random.chance(0.6),
          })
          .then((result) => {
            message.result = result;
          });
      };
      const checkState = (label: string) => {
        if (failure) throw failure;
        expect(findFlightSizeViolation(client), at(label)).toBeUndefined();
      };

      try {
        // Act: INIT ACK を待つ間に送り、COOKIE ECHO に同梱させる
        await Promise.all([client.start(5000), server.start(5000)]);
        for (let i = random.int(0, 4); i > 0; i--) send();

        for (let step = 0; step < steps; step++) {
          // Act: 送信、時間の経過、T3、cwnd の変化、時計の巻き戻し
          const op = random.pick([
            "send",
            "send",
            "send",
            "time",
            "time",
            "t3",
            "cwnd",
            "clockBack",
          ] as const);
          if (op === "send") {
            for (let i = random.int(1, 4); i > 0; i--) send();
          } else if (op === "time") {
            await vi.advanceTimersByTimeAsync(random.int(1, 80));
          } else if (op === "t3") {
            if (internal.timer3At) {
              internal.timer3Cancel();
              internal.timer3Expired();
            }
          } else if (op === "cwnd") {
            internal.cwnd = internal.maxPayloadSize * random.int(1, 12);
          } else {
            skew -= random.int(1, 40);
            coverage.clockBack++;
          }
          await settle(random.int(0, 4));
          checkState(`step ${step} ${op}`);
        }

        // Act: 損失をなくし、送り終わるまで時間を進める
        lossy = false;
        ticking = false;
        const last = (internal.localTsn - 1) >>> 0;
        for (let round = 0; round < 200; round++) {
          await settle(3);
          checkState(`drain ${round}`);
          if (
            client.associationState === SCTP_STATE.ESTABLISHED &&
            internal.sentQueue.length === 0 &&
            internal.outboundQueue.length === 0 &&
            (messages.length === 0 ||
              internalsOf(server).lastReceivedTsn === last)
          ) {
            break;
          }
          await vi.advanceTimersByTimeAsync(1_000);
        }

        // Assert: 破棄した TSN もすべて飛ばされ、受信側の累積 TSN が最後まで進む
        if (messages.length > 0) {
          expect(
            internalsOf(server).lastReceivedTsn,
            at("cumulative TSN"),
          ).toBe(last);
        }
        // Assert: 制限のないメッセージは 1 回ずつ、制限付きは多くても 1 回届く
        for (const { key, limited, tsns, result } of messages) {
          const count = received.filter((r) => r === key).length;
          if (limited) expect(count, at(key)).toBeLessThanOrEqual(1);
          else expect(count, at(key)).toBe(1);
          expect(result, at(`${key} settled`)).toBeDefined();
          if (tsns.length > 1) {
            if (count) coverage.deliveredFragmented++;
            if (result === "abandoned") {
              coverage.abandonedFragmented++;
              if (onWire.has(tsns[0])) coverage.abandonedAfterFirstFragment++;
            }
          }
        }
        expect(received.length, at("no unknown message")).toBeLessThanOrEqual(
          messages.length,
        );
      } finally {
        await client.stop();
        await server.stop();
        transports.client.close();
        transports.server.close();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds abandon and deliver fragmented messages, abandon one after its first fragment, retransmit, skip TSNs, bundle DATA with the COOKIE ECHO and step the clock back",
    () => {
      // Assert: 既定シードで、すべての条件が少なくとも 1 回は現れる
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
