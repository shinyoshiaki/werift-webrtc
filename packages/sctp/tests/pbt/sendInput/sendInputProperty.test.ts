import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SctpSendResult } from "../../../src";
import {
  createConnectedSctpPair,
  createDataChunk,
  internalsOf,
} from "../../utils";

/**
 * SCTP send input property: on a loss-free path, for random sequences of
 * send() / sendWithCallback() on a few streams (ordered and unordered) with a
 * Buffer, a plain Uint8Array, a view with a byteOffset, an empty value, a
 * message of several fragments or an unsupported value, and with boundary,
 * out-of-range and wrongly typed streamId, ppId, expiry, maxRetransmits and
 * ordered (as untyped JavaScript can pass). In between, the association may
 * owe a SACK for a TSN too far ahead for a gap block, or a stream reset whose
 * queue holds an impossible stream ID:
 *
 * - every non-empty message whose send() reported `sent` is delivered exactly
 *   once with the bytes it had at send(), on its stream and with its PPID
 *   (a Uint8Array may be overwritten right after send());
 * - ordered messages of a stream arrive in send order;
 * - an unsupported or out-of-range value rejects, changes no TSN, SSN, queue
 *   or flightSize, and the other messages arrive as if it was never sent;
 * - an already passed expiry is `abandoned` and delivers nothing; an empty
 *   userData with valid arguments is `sent` and delivers nothing.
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

/** [渡す値, パケットに載る値]。境界値と、develop でも届いていた型違いの値。 */
const STREAMS: [unknown, number][] = [
  [0, 0],
  [1, 1],
  [65_535, 65_535],
  [undefined, 0],
  [null, 0],
  [Number.NaN, 0],
  ["1", 1],
  [1.9, 1],
];
const PPIDS: [unknown, number][] = [
  [51, 51],
  [53, 53],
  [0, 0],
  [2 ** 32 - 1, 2 ** 32 - 1],
  [undefined, 0],
  [53.5, 53],
];
const BAD_STREAMS: unknown[] = [
  -1,
  65_536,
  70_000,
  65_535.5,
  -0.5,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Symbol("stream"),
];
const BAD_PPIDS: unknown[] = [
  -1,
  2 ** 32,
  Number.POSITIVE_INFINITY,
  Symbol("ppid"),
];
/** 期限切れにならない値と、送る前に期限が切れている値。 */
const LIVE_EXPIRY: (() => unknown)[] = [
  () => undefined,
  () => null,
  () => Date.now() + 60_000,
  () => Number.MAX_SAFE_INTEGER,
  () => Number.POSITIVE_INFINITY,
  () => Number.NaN,
  () => BigInt(Date.now() + 60_000),
];
const PASSED_EXPIRY: unknown[] = [0, -1, Number.NEGATIVE_INFINITY];
const MAX_RETRANSMITS: unknown[] = [
  undefined,
  null,
  0,
  1,
  65_536,
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
];
/** [渡す値, 順序付きか]。 */
const ORDERED: [unknown, boolean][] = [
  [true, true],
  [1, true],
  [false, false],
  [undefined, false],
  [null, false],
];
/** 不正にする引数。 */
const BAD_ARGUMENTS = ["streamId", "ppId", "expiry", "maxRetransmits"] as const;
type BadArgument = (typeof BAD_ARGUMENTS)[number];

/** 送信が変える状態。 */
const sendState = (sctp: any) => ({
  localTsn: sctp.localTsn,
  streamSeq: Object.fromEntries(sctp.outboundStreamSeq),
  queued: sctp.outboundQueue.length,
  sent: sctp.sentQueue.length,
  waiters: sctp.sendWaiters.length,
  flightSize: sctp.flightSize,
  expiryAt: sctp.outboundExpiryAt,
});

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
    orderedAfterRejected: 0,
    emptyRejected: 0,
    badArguments: new Set<BadArgument>(),
    abandoned: 0,
    farTsn: 0,
    badReset: 0,
  };

  test.each(cases)(
    title(
      "a sent message arrives byte for byte, a rejected one changes nothing",
    ),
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
        const internal = internalsOf(client);
        const rejectedOn = new Set<number>();

        for (let id = 0; id < steps; id++) {
          const kind = random.pick(KINDS);
          const input = drawInput(random, kind, id);
          const [streamArg, stream] = random.pick(STREAMS);
          const [ppIdArg, ppId] = random.pick(PPIDS);
          const [orderedArg, ordered] = random.pick(ORDERED);
          const bad = random.chance(0.25)
            ? random.pick(BAD_ARGUMENTS)
            : undefined;
          const passed = random.chance(0.1);
          const args = {
            streamId: bad === "streamId" ? random.pick(BAD_STREAMS) : streamArg,
            ppId: bad === "ppId" ? random.pick(BAD_PPIDS) : ppIdArg,
            expiry:
              bad === "expiry"
                ? Symbol("expiry")
                : passed
                  ? random.pick(PASSED_EXPIRY)
                  : random.pick(LIVE_EXPIRY)(),
            maxRetransmits:
              bad === "maxRetransmits"
                ? Symbol("maxRetransmits")
                : random.pick(MAX_RETRANSMITS),
          } as {
            streamId: number;
            ppId: number;
            expiry: number | undefined;
            maxRetransmits: number | undefined;
          };
          // 空の userData でも、ほかの引数が不正なら失敗する
          const rejected = kind === "unsupported" || bad !== undefined;
          const abandoned = !rejected && kind !== "empty" && passed;
          coverage.kinds.add(kind);

          if (random.chance(0.15)) {
            // Arrange: gap ブロックで表せない TSN の SACK を、次のパケットに同梱させる
            internal.receiveDataChunk(
              createDataChunk({
                tsn: (internal.lastReceivedTsn + 70_000 + id) % 2 ** 32,
                streamId: 9,
                unordered: true,
              }),
            );
            coverage.farTsn++;
          }
          if (random.chance(0.15)) {
            // Arrange: ありえないストリーム ID のリセットを要求しておく
            client.reconfigQueue.push(random.pick([-1, 65_536, 70_000]));
            results.push(client.transmitReconfigRequest());
            coverage.badReset++;
          }
          const before = sendState(internalsOf(client));

          // Act: Promise 版かコールバック版で送る
          const sending = random.chance(0.5)
            ? client.send(args.streamId, args.ppId, input as Buffer, {
                expiry: args.expiry,
                maxRetransmits: args.maxRetransmits,
                ordered: orderedArg as boolean,
              })
            : new Promise<SctpSendResult>((resolve, reject) =>
                client.sendWithCallback(
                  args.streamId,
                  args.ppId,
                  input as Buffer,
                  args.expiry,
                  args.maxRetransmits,
                  orderedArg as boolean,
                  resolve,
                  reject,
                ),
              );

          if (rejected) {
            // Assert: 失敗し、TSN・SSN・キュー・flightSize を変えない
            const error = kind === "unsupported" ? TypeError : Error;
            results.push(expect(sending, at).rejects.toBeInstanceOf(error));
            expect(sendState(internalsOf(client)), at).toEqual(before);
            if (kind !== "unsupported") coverage.badArguments.add(bad!);
            if (kind === "empty") coverage.emptyRejected++;
            rejectedOn.add(stream);
          } else {
            // Assert: 受け付けた入力は sent、期限切れなら abandoned になる
            if (abandoned) coverage.abandoned++;
            results.push(
              expect(sending, at).resolves.toBe(
                abandoned ? SctpSendResult.abandoned : SctpSendResult.sent,
              ),
            );
          }
          if (!rejected && !abandoned && kind !== "empty") {
            const bytes = input as Uint8Array;
            expected.push({
              stream,
              ppId,
              hex: Buffer.from(bytes).toString("hex"),
              ordered,
            });
            if (ordered && rejectedOn.has(stream)) {
              coverage.orderedAfterRejected++;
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
        for (const stream of [0, 1, 65_535]) {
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
    "the seeds send every kind of input, every invalid argument, and an ordered message after a rejected one",
    () => {
      // Assert: 既定シードで、すべての種類と退行の条件が少なくとも 1 回は現れる
      expect([...coverage.kinds].sort()).toEqual([...KINDS].sort());
      expect(coverage.fragmentedUint8Array).toBeGreaterThan(0);
      expect(coverage.orderedAfterRejected).toBeGreaterThan(0);
      expect(coverage.emptyRejected).toBeGreaterThan(0);
      expect([...coverage.badArguments].sort()).toEqual(
        [...BAD_ARGUMENTS].sort(),
      );
      expect(coverage.abandoned).toBeGreaterThan(0);
      expect(coverage.farTsn).toBeGreaterThan(0);
      expect(coverage.badReset).toBeGreaterThan(0);
    },
  );
});
