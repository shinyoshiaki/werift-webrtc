import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { type Chunk, DataChunk, serializePacket } from "../../../src/chunk";
import {
  buildSack,
  createDataChunk,
  createEstablishedMockSctp,
  createForwardTsnChunk,
  disposeMockSctp,
  outboundQueueOf,
  sentQueueOf,
  settle,
} from "../../utils";

/**
 * SCTP receive property: for a random loss-free chunk sequence (whole and
 * fragmented messages, ordered and unordered, a few streams, abandoned
 * messages skipped by FORWARD-TSN, SACKs in between), the messages an
 * application gets do not depend on how the chunks are grouped into packets
 * or on how it receives them:
 *
 * - a permanent subscriber, a loop over `onReceive.asPromise()` and a loop
 *   over `onReceive.once()` that take a random number of microtasks before
 *   they subscribe again, and a subscriber that replies to every message all
 *   get the messages of the reference (one chunk per packet, permanent
 *   subscriber), in the same order;
 * - a subscriber that unsubscribes after n messages gets exactly n of them;
 * - packets handed over in the same tick (one TCP read) keep that order for a
 *   permanent subscriber;
 * - the cumulative TSN and the free receive window end up the same.
 *
 * CI runs `WERIFT_SCTP_RECEIVE_TURN_SEEDS` (default 150) seeds from
 * `WERIFT_SCTP_RECEIVE_TURN_SEED` (default 1), `WERIFT_SCTP_RECEIVE_TURN_STEPS`
 * (default 14) messages each. A failing title prints the replay environment.
 */

const RECEIVERS = [
  "permanent",
  "asPromise",
  "once",
  "reply",
  "unsubscribe",
] as const;
type Receiver = (typeof RECEIVERS)[number];

/** TSN of the first reply. */
const LOCAL_TSN = 5_000;

/** Arrange: 損失のないチャンク列。TSN は 101 から、1 チャンクが放つメッセージは 1 件まで。 */
function drawChunks(random: SeededRandom, messages: number) {
  const chunks: Chunk[] = [];
  const nextSsn = new Map<number, number>();
  const seen = { fragmented: false, unordered: false, forwardTsn: false };
  let tsn = 101;
  /** 直前に飛ばされたメッセージ。次の DATA の前か後ろに FORWARD-TSN を置く。 */
  let skipped: Chunk | undefined;
  for (let id = 0; id < messages; id++) {
    const streamId = random.int(0, 3);
    const unordered = random.chance(0.3);
    const ssn = unordered ? 0 : (nextSsn.get(streamId) ?? 0);
    if (!unordered) nextSsn.set(streamId, ssn + 1);
    if (!skipped && id < messages - 1 && random.chance(0.15)) {
      skipped = createForwardTsnChunk(tsn, unordered ? [] : [[streamId, ssn]]);
      seen.forwardTsn = true;
      tsn++;
      continue;
    }
    const fragments = random.chance(0.25) ? random.int(2, 5) : 1;
    if (fragments > 1) seen.fragmented = true;
    if (unordered) seen.unordered = true;
    const data = Array.from({ length: fragments }, (_, i) =>
      createDataChunk({
        tsn: tsn++,
        streamId,
        ssn,
        unordered,
        data: `${id}.${i};`,
        fragment:
          fragments === 1
            ? "whole"
            : i === 0
              ? "first"
              : i === fragments - 1
                ? "last"
                : "middle",
      }),
    );
    const release = skipped;
    skipped = undefined;
    if (release && random.chance(0.5)) chunks.push(...data, release);
    else chunks.push(...(release ? [release] : []), ...data);
    if (random.chance(0.2)) chunks.push(buildSack(LOCAL_TSN - 1));
  }
  return { chunks, seen };
}

/** Arrange: チャンク列を順番を変えずにパケットへ分ける。 */
function drawPackets(random: SeededRandom, chunks: Chunk[]) {
  const packets: Chunk[][] = [];
  for (let at = 0; at < chunks.length; ) {
    const size = random.int(1, 8);
    packets.push(chunks.slice(at, at + size));
    at += size;
  }
  return packets;
}

/** Act: `receiver` の受信方法で `packets` を受け、届いたものを返す。 */
async function receive(
  packets: Chunk[][],
  {
    receiver,
    pause = () => 0,
    limit = Number.POSITIVE_INFINITY,
    sameTick = () => false,
  }: {
    receiver: Receiver;
    /** 次に購読するまでに使う microtask の数。 */
    pause?: () => number;
    limit?: number;
    /** 次のパケットを同じ tick で渡すか。 */
    sameTick?: () => boolean;
  },
) {
  const { sctp, internal } = createEstablishedMockSctp();
  // 相手の SACK は、返信をまだ 1 件も確認していない
  internal.localTsn = LOCAL_TSN;
  internal.lastSackedTsn = LOCAL_TSN - 1;
  internal.peerAdvertisedRwnd = 1024 * 1024;
  internal.ssthresh = 1024 * 1024;
  const window = internal.advertisedRwnd;
  const received: string[] = [];
  const record = (stream: number, data: Buffer) =>
    received.push(`${stream}:${data}`);

  if (receiver === "asPromise" || receiver === "once") {
    void (async () => {
      for (;;) {
        const [stream, , data] =
          receiver === "asPromise"
            ? await sctp.onReceive.asPromise()
            : await new Promise<[number, number, Buffer]>((resolve) =>
                sctp.onReceive.once((...args) => resolve(args)),
              );
        record(stream, data);
        for (let i = pause(); i > 0; i--) await undefined;
      }
    })();
  } else {
    const { unSubscribe } = sctp.onReceive.subscribe((stream, ppId, data) => {
      record(stream, data);
      if (receiver === "reply") void sctp.send(stream, ppId, data);
      if (receiver === "unsubscribe" && received.length === limit) {
        unSubscribe();
      }
    });
  }

  for (const packet of packets) {
    // ソケットの通知と同じく、同期の呼び出しの中で渡す
    void internal.handleData(
      serializePacket(5001, 5000, internal.localVerificationTag, packet),
    );
    if (!sameTick()) await new Promise<void>((r) => setImmediate(r));
  }
  await settle();
  const replies = [...sentQueueOf(sctp), ...outboundQueueOf(sctp)].map(
    (chunk) => `${chunk.streamId}:${chunk.userData}`,
  );
  const state = {
    lastReceivedTsn: internal.lastReceivedTsn as number,
    held: window - internal.advertisedRwnd,
  };
  await disposeMockSctp(sctp);
  return { received, replies, state };
}

describe("SCTP receive turns (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_RECEIVE_TURN",
    { seeds: 150, steps: 14 },
  );
  const coverage = {
    severalMessages: 0,
    fragmented: 0,
    unordered: 0,
    forwardTsn: 0,
    sackBetween: 0,
    sameTick: 0,
  };

  test.each(cases)(
    title("every way to receive gets the same messages in any packet grouping"),
    async ({ seed }) => {
      // Arrange: チャンク列、パケットへの分け方、1 パケット 1 チャンクの基準
      const random = seededRandom(seed);
      const at = replay(seed);
      const { chunks, seen } = drawChunks(random, steps);
      const packets = drawPackets(random, chunks);
      const reference = await receive(
        chunks.map((chunk) => [chunk]),
        { receiver: "permanent" },
      );
      expect(reference.received.length, at).toBeGreaterThan(0);
      expect(reference.state.held, at).toBe(0);
      if (seen.fragmented) coverage.fragmented++;
      if (seen.unordered) coverage.unordered++;
      if (seen.forwardTsn) coverage.forwardTsn++;
      for (const packet of packets) {
        const data = packet.filter((chunk) => chunk instanceof DataChunk);
        if (data.length > 1) coverage.severalMessages++;
        if (data.length > 0 && data.length < packet.length) {
          coverage.sackBetween++;
        }
      }

      for (const receiver of RECEIVERS) {
        // Act: 同じチャンク列をまとめて受ける
        const limit = random.int(1, reference.received.length + 1);
        const result = await receive(packets, {
          receiver,
          pause: () => random.int(0, 12),
          limit,
        });

        // Assert: 受信方法によらず、基準と同じメッセージが同じ順で届く
        const expected =
          receiver === "unsubscribe"
            ? reference.received.slice(0, limit)
            : reference.received;
        expect(result.received, `${at} ${receiver}`).toEqual(expected);
        expect(result.state, `${at} ${receiver}`).toEqual(reference.state);
        if (receiver === "reply") {
          // Assert: 返信も受信した順に 1 件ずつ積まれる
          expect(result.replies, `${at} replies`).toEqual(expected);
        }
      }

      // Act: いくつかのパケットを同じ tick で続けて渡す
      const burst = await receive(packets, {
        receiver: "permanent",
        sameTick: () => {
          const same = random.chance(0.6);
          if (same) coverage.sameTick++;
          return same;
        },
      });

      // Assert: 後のパケットが、前のパケットの残りを追い越さない
      expect(burst.received, `${at} same tick`).toEqual(reference.received);
      expect(burst.state, `${at} same tick`).toEqual(reference.state);
    },
  );

  test.skipIf(seedSelected)(
    "the seeds cover several messages in a packet, fragments, unordered messages, FORWARD-TSN, other chunks between DATA and packets in one tick",
    () => {
      // Assert: 既定シードで、すべての条件が少なくとも 1 回は現れる
      for (const [name, count] of Object.entries(coverage)) {
        expect(count, name).toBeGreaterThan(0);
      }
    },
  );
});
