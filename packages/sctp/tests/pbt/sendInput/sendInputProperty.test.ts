import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SctpSendResult } from "../../../src";
import { createConnectedSctpPair } from "../../utils";

/**
 * SCTP send input property: on a loss-free path, for random sequences of
 * send() / sendWithCallback() on a few streams (ordered and unordered) with a
 * Buffer, a plain Uint8Array, a view with a byteOffset, an empty value, a
 * message of several fragments or an unsupported value (as untyped JavaScript
 * can pass):
 *
 * - every non-empty message whose send() reported `sent` is delivered exactly
 *   once with the bytes it had at send(), on its stream and with its PPID
 *   (a Uint8Array may be overwritten right after send());
 * - ordered messages of a stream arrive in send order;
 * - an unsupported value fails with a TypeError, consumes no TSN and never
 *   stops the messages after it; an empty one is `sent` and delivers nothing.
 *
 * CI runs `WERIFT_SCTP_SEND_INPUT_SEEDS` (default 60) seeds from
 * `WERIFT_SCTP_SEND_INPUT_SEED` (default 1), `WERIFT_SCTP_SEND_INPUT_STEPS`
 * (default 12) messages each. A failing title prints the replay environment.
 */

const KINDS = [
  "buffer",
  "bufferView",
  "uint8Array",
  "uint8View",
  "empty",
  "unsupported",
] as const;
type Kind = (typeof KINDS)[number];

const UNSUPPORTED: (() => unknown)[] = [
  () => null,
  () => undefined,
  () => 7,
  () => "text",
  () => [1, 2, 3],
  () => ({ length: 4 }),
  () => new ArrayBuffer(4),
  () => new DataView(new ArrayBuffer(4)),
  () => new Uint16Array([1, 2]),
];

const drawSize = (random: SeededRandom) =>
  random.chance(0.3) ? random.int(1_200, 6_000) : random.int(4, 200);

/** Arrange: `kind` の入力値。メッセージ番号を先頭 4 バイトに入れる。 */
function drawInput(random: SeededRandom, kind: Kind, id: number): unknown {
  if (kind === "unsupported") return random.pick(UNSUPPORTED)();
  if (kind === "empty") {
    return random.chance(0.5) ? Buffer.alloc(0) : new Uint8Array(0);
  }
  const size = drawSize(random);
  const offset = kind.endsWith("View") ? random.int(1, 9) : 0;
  const whole = new Uint8Array(offset + size + offset).fill(id + 1);
  const view = whole.subarray(offset, offset + size);
  new DataView(view.buffer, view.byteOffset).setUint32(0, id);
  return kind.startsWith("buffer")
    ? Buffer.from(view.buffer, view.byteOffset, view.byteLength)
    : view;
}

describe("SCTP send input (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_SEND_INPUT",
    { seeds: 60, steps: 12 },
  );
  const coverage = {
    kinds: new Set<Kind>(),
    fragmentedUint8Array: 0,
    orderedAfterUnsupported: 0,
  };

  test.each(cases)(
    title("a sent message arrives byte for byte, an unsupported one rejects"),
    async ({ seed }) => {
      // Arrange: 損失のない接続済みのペアと、受信の記録
      const random = seededRandom(seed);
      const at = replay(seed);
      const { client, server, stop } = await createConnectedSctpPair();
      const received: { stream: number; ppId: number; hex: string }[] = [];
      server.onReceive.subscribe((stream, ppId, data) => {
        received.push({ stream, ppId, hex: data.toString("hex") });
      });
      try {
        const expected: {
          stream: number;
          ppId: number;
          hex: string;
          ordered: boolean;
        }[] = [];
        const results: Promise<void>[] = [];
        const rejectedOn = new Set<number>();

        for (let id = 0; id < steps; id++) {
          const kind = random.pick(KINDS);
          const input = drawInput(random, kind, id);
          const stream = random.int(0, 2);
          const ppId = random.pick([51, 53]);
          const ordered = random.chance(0.7);
          const tsnBefore = (client as any).localTsn;
          coverage.kinds.add(kind);

          // Act: Promise 版かコールバック版で送る
          const sending = random.chance(0.5)
            ? client.send(stream, ppId, input as Buffer, { ordered })
            : new Promise<SctpSendResult>((resolve, reject) =>
                client.sendWithCallback(
                  stream,
                  ppId,
                  input as Buffer,
                  undefined,
                  undefined,
                  ordered,
                  resolve,
                  reject,
                ),
              );

          if (kind === "unsupported") {
            // Assert: TypeError で失敗し、TSN を使わない
            results.push(expect(sending, at).rejects.toBeInstanceOf(TypeError));
            expect((client as any).localTsn, at).toBe(tsnBefore);
            rejectedOn.add(stream);
          } else {
            // Assert: 受け付けた入力は、必ず sent になる
            results.push(
              expect(sending, at).resolves.toBe(SctpSendResult.sent),
            );
          }
          if (kind !== "unsupported" && kind !== "empty") {
            const bytes = input as Uint8Array;
            expected.push({
              stream,
              ppId,
              hex: Buffer.from(bytes).toString("hex"),
              ordered,
            });
            if (ordered && rejectedOn.has(stream)) {
              coverage.orderedAfterUnsupported++;
            }
            if (!Buffer.isBuffer(input)) {
              if (bytes.length > 1_200) coverage.fragmentedUint8Array++;
              // Act: Uint8Array は送信直後に書き換えてもよい
              bytes.fill(0xff);
            }
          }
          if (random.chance(0.3)) await new Promise((r) => setImmediate(r));
        }
        await Promise.all(results);
        await expect
          .poll(() => received.length, { timeout: 5_000, interval: 2 })
          .toBeGreaterThanOrEqual(expected.length);

        // Assert: 受け付けたメッセージだけが、送信時のバイト列のまま 1 回ずつ届く
        const strip = ({ stream, ppId, hex }: (typeof received)[number]) =>
          `${stream}/${ppId}/${hex}`;
        expect(received.map(strip).sort(), at).toEqual(
          expected.map(strip).sort(),
        );
        // Assert: 順序付きメッセージは、ストリームごとに送信順で届く
        for (const stream of [0, 1]) {
          const order = expected
            .filter((m) => m.ordered && m.stream === stream)
            .map(strip);
          expect(
            received.map(strip).filter((m) => order.includes(m)),
            at,
          ).toEqual(order);
        }
      } finally {
        await stop();
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds send every kind of input, a fragmented Uint8Array and an ordered message after an unsupported value",
    () => {
      // Assert: 既定シードで、すべての種類と退行の条件が少なくとも 1 回は現れる
      expect([...coverage.kinds].sort()).toEqual([...KINDS].sort());
      expect(coverage.fragmentedUint8Array).toBeGreaterThan(0);
      expect(coverage.orderedAfterUnsupported).toBeGreaterThan(0);
    },
  );
});
