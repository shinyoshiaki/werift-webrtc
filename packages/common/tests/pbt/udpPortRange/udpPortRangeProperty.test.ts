/**
 * A `UdpTransport` opened with a `portRange` takes the lowest free port of the
 * range and never a port outside it; when there is none, `init` rejects with
 * "port not found" and leaves no socket. Ranges start at 0 (with `[0, 0]`) or
 * lie in a block of free ports, some of which are occupied; they may be empty.
 *
 * CI defaults: 20 seeds, 15 ranges. Variables:
 * WERIFT_COMMON_UDP_PORT_RANGE_SEED, _SEEDS, _STEPS.
 */
import { describe, expect, test } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  createLoopbackUdpTransport,
  findLoopbackUdpPortRange,
  recordCreatedUdpSockets,
} from "../../utils";

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_COMMON_UDP_PORT_RANGE",
  { seeds: 20, steps: 15 },
);
const BLOCK = 6;
const covered = { first: 0, skipped: 0, notFound: 0, zeroStart: 0 };

/** 開いて閉じ、得たポートか失敗の理由を返す。 */
const open = (portRange: [number, number]) =>
  createLoopbackUdpTransport({ portRange }).then(
    async (transport) => {
      const { port } = transport;
      await transport.close();
      return port;
    },
    (error: Error) => error.message,
  );

// 実 socket を使うため、propertyOptions() の retry: 0 は指定しない。
describe("UDP port range", { timeout: 60_000 }, () => {
  test.each(cases)(
    title("the port is the lowest free one of the range"),
    async ({ seed }) => {
      const random = seededRandom(seed);
      const [base] = await findLoopbackUdpPortRange(BLOCK);
      for (let step = 0; step < steps; step++) {
        // Arrange: ブロックの一部を占有し、下限 0 かブロック内の範囲を選ぶ
        const used = Array.from({ length: BLOCK }, (_, i) => base + i).filter(
          () => random.chance(0.5),
        );
        const occupied = await Promise.all(
          used.map((port) => createLoopbackUdpTransport({ port })),
        );
        const zeroStart = random.chance(0.25);
        const range: [number, number] = zeroStart
          ? [0, random.int(0, 4)]
          : [base + random.int(0, BLOCK), base + random.int(0, BLOCK)];
        const created = recordCreatedUdpSockets();
        const label = JSON.stringify({ step, range, used });

        try {
          // Act: 範囲を指定して開く
          const result = await open(range);

          // Assert: 範囲内の最小の空きポートで、なければ port not found
          if (zeroStart) {
            // 特権ポートは権限と他のプロセスによるため、範囲内であることだけ見る
            const inRange = Array.from({ length: range[1] }, (_, i) => i + 1);
            expect([...inRange, "port not found"], label).toContain(result);
            covered.zeroStart++;
          } else {
            let expected: number | string = "port not found";
            for (let port = range[1]; port >= range[0]; port--) {
              if (!used.includes(port)) expected = port;
            }
            expect(result, label).toBe(expected);
            if (expected === "port not found") covered.notFound++;
            else if (expected === range[0]) covered.first++;
            else covered.skipped++;
          }

          // Assert: 成功でも失敗でも socket は残らない
          expect(created.sockets, label).toHaveLength(1);
          expect(() => created.sockets[0].address(), label).toThrow();
        } finally {
          created.dispose();
          await Promise.all(occupied.map((transport) => transport.close()));
        }
      }
    },
  );

  test.skipIf(seedSelected)("every outcome was drawn", () => {
    // Assert: どの結果も全体の 5% 以上ある
    const least = (cases.length * steps) / 20;
    for (const [kind, count] of Object.entries(covered)) {
      expect(count, `${kind} ${JSON.stringify(covered)}`).toBeGreaterThan(
        least,
      );
    }
  });
});
