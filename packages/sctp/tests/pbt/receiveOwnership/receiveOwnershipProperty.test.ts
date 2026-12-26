import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { type DataChunk, serializePacket } from "../../../src/chunk";
import {
  createDataChunk,
  createEstablishedMockSctp,
  detachArrayBuffer,
  inDedicatedArrayBuffer,
} from "../../utils";

/**
 * SCTP receive ownership property: for random messages on several streams
 * (ordered and unordered, single-fragment and fragmented up to ~6 KB),
 * bundled several DATA chunks per packet into packets in ArrayBuffers of
 * their own (as DTLS decryption produces), delivered partly out of order so
 * messages wait for delivery or reassembly, transferring (detaching) the
 * ArrayBuffer of chosen delivered messages (the first, middle or several)
 * inside the receive handler never changes anything else: the deliveries
 * (stream, PPID, bytes, order), the bytes of the other delivered messages
 * kept by the application, the cumulative TSN and the gap state are the same
 * as in the same run without transfers. A transfer that succeeds really
 * detaches (the message's own Buffer becomes empty). werift hands over
 * copies from Node's Buffer allocator, which Node refuses to transfer; each
 * seed first checks that the same transfer does detach an ArrayBuffer of
 * its own, so a refusal is not mistaken for safety (the implementation that
 * handed over views of the packet fails this property: they detach).
 *
 * CI runs `WERIFT_SCTP_RECEIVE_OWNERSHIP_SEEDS` (default 60) seeds from
 * `WERIFT_SCTP_RECEIVE_OWNERSHIP_SEED` (default 1),
 * `WERIFT_SCTP_RECEIVE_OWNERSHIP_STEPS` (default 10) messages each. A failing
 * title prints the replay environment.
 */

const FRAGMENT = 1100;

type Delivery = { stream: number; ppId: number; bytes: string };

function drawPackets(random: SeededRandom, messages: number) {
  const chunks: DataChunk[] = [];
  const ssn = [0, 0, 0];
  let tsn = 101;
  for (let m = 0; m < messages; m++) {
    const stream = random.int(0, 3);
    const unordered = random.chance(0.4);
    const size = random.chance(0.35)
      ? random.int(FRAGMENT + 1, 6000)
      : random.int(1, 200);
    const fill = String.fromCharCode(65 + (m % 26));
    const count = Math.ceil(size / FRAGMENT);
    for (let f = 0; f < count; f++) {
      const length = Math.min(FRAGMENT, size - f * FRAGMENT);
      const chunk = createDataChunk({
        tsn: tsn++,
        streamId: stream,
        ssn: unordered ? 0 : ssn[stream],
        data: `${fill}${String(m).padStart(3, "0")}`.padEnd(length, fill),
        unordered,
        fragment:
          count === 1
            ? "whole"
            : f === 0
              ? "first"
              : f === count - 1
                ? "last"
                : "middle",
      });
      chunk.protocol = random.pick([51, 53]);
      chunks.push(chunk);
    }
    if (!unordered) ssn[stream] = (ssn[stream] + 1) % 0x10000;
  }
  // Several consecutive DATA chunks per packet.
  const packets: DataChunk[][] = [];
  for (let i = 0; i < chunks.length; ) {
    const n = random.int(1, 5);
    packets.push(chunks.slice(i, i + n));
    i += n;
  }
  // Some packets arrive late, so messages wait for delivery or reassembly.
  for (let i = 0; i < packets.length; i++) {
    if (random.chance(0.3)) {
      const j = random.int(i, packets.length);
      [packets[i], packets[j]] = [packets[j], packets[i]];
    }
  }
  return packets;
}

async function receive(
  packets: DataChunk[][],
  transferAt: Set<number>,
  coverage: { attempted: number; detached?: number; refused: number },
) {
  const { sctp, internal } = createEstablishedMockSctp();
  const deliveries: Delivery[] = [];
  const kept: { index: number; data: Buffer }[] = [];
  sctp.onReceive.subscribe((stream, ppId, data) => {
    const index = deliveries.length;
    deliveries.push({ stream, ppId, bytes: data.toString("latin1") });
    if (transferAt.has(index)) {
      // 配送されたメッセージの ArrayBuffer を転送する
      coverage.attempted++;
      if (detachArrayBuffer(data)) {
        // A successful transfer really detaches this message's Buffer.
        expect(data.length).toBe(0);
      } else {
        coverage.refused++;
      }
    } else {
      kept.push({ index, data });
    }
  });
  try {
    for (const chunks of packets) {
      await internal.handleData(
        inDedicatedArrayBuffer(
          serializePacket(5001, 5000, internal.localVerificationTag, chunks),
        ),
      );
    }
    return {
      deliveries,
      // The bytes the application still holds at the end.
      kept: kept.map(({ index, data }) => ({
        index,
        bytes: data.toString("latin1"),
      })),
      lastReceivedTsn: internal.lastReceivedTsn as number,
      misOrdered: [...(internal.sackMisOrdered as Set<number>)].sort(),
    };
  } finally {
    await sctp.stop();
  }
}

describe("SCTP receive ownership (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_RECEIVE_OWNERSHIP",
    { seeds: 60, steps: 10 },
  );
  const coverage = {
    attempted: 0,
    refused: 0,
    transferredFirst: 0,
    pending: 0,
  };

  test.each(cases)(
    title(
      "transferring a delivered message's ArrayBuffer changes no other delivery",
    ),
    async ({ seed }) => {
      // Arrange: 乱数のメッセージ列と、転送するメッセージの位置
      const random = seededRandom(seed);
      const packets = drawPackets(random, random.int(2, steps + 1));
      const messages = packets
        .flat()
        .filter((chunk) => chunk.flags & 0x01).length;
      const transferAt = new Set<number>();
      if (random.chance(0.4)) transferAt.add(0);
      transferAt.add(random.int(0, messages));
      if (transferAt.has(0)) coverage.transferredFirst++;
      const at = `${replay(seed)} transfer=${[...transferAt]}`;
      // Assert: この転送の方法は、専用の ArrayBuffer なら実際に detach する
      const probe = inDedicatedArrayBuffer(Buffer.from("probe"));
      expect(detachArrayBuffer(probe), at).toBe(true);
      expect(probe.length, at).toBe(0);

      // Act: 転送しない場合と、配送時に転送する場合で同じパケット列を受信する
      const baseline = await receive(packets, new Set(), {
        attempted: 0,
        refused: 0,
      });
      const run = await receive(packets, transferAt, coverage);

      // Assert: 配送の内容・順序・受信確認は、転送しない場合と同じ
      expect(run.deliveries, at).toEqual(baseline.deliveries);
      expect(run.deliveries, at).toHaveLength(messages);
      expect(run.lastReceivedTsn, at).toBe(baseline.lastReceivedTsn);
      expect(run.misOrdered, at).toEqual(baseline.misOrdered);
      // Assert: 転送しなかったメッセージの中身は、最後まで配送時のまま
      for (const { index, bytes } of run.kept) {
        expect(bytes, `${at} kept #${index}`).toBe(
          baseline.deliveries[index].bytes,
        );
      }
      if (
        packets.some(
          (packet, i) => i > 0 && packet[0].tsn < packets[i - 1][0].tsn,
        )
      ) {
        coverage.pending++;
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds attempt transfers (refused for werift's copies), transfer the first message and deliver out of order",
    () => {
      // Assert: 既定シードで転送の試行と拒否、先頭の転送、順序の入れ替えがある
      expect(coverage.attempted).toBeGreaterThan(0);
      expect(coverage.refused).toBeGreaterThan(0);
      expect(coverage.transferredFirst).toBeGreaterThan(0);
      expect(coverage.pending).toBeGreaterThan(0);
    },
  );
});
