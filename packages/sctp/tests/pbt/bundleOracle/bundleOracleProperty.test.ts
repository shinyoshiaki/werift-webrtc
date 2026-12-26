import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import type { SCTP } from "../../../src";
import {
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  SackChunk,
} from "../../../src/chunk";
import { installLegacyTransmit } from "../../baseline/legacyTransmit";
import type { SCTP as BaselineSCTP } from "../../baseline/sctp";
import {
  buildSack,
  createMockBaselineSctp,
  createMockSctp,
  disposeMockSctp,
  internalsOf,
  type MockSctpTransport,
  receiveSack,
  settle,
} from "../../utils";

/**
 * Bundling oracle property: the bundling transmit sends the same chunks as
 * the chunk-per-packet transmit it replaced (`legacyTransmitOnce` in
 * `tests/baseline/`), only fewer packets. Two ESTABLISHED senders, one with
 * each transmit, get the same random input (sends of small and fragmented
 * messages, some unordered without retransmissions; SACKs of a receiver that
 * loses DATA at random; T3-rtx expiries, which also exercise Fast Retransmit
 * through the gaps) and after every step
 *
 * - the chunks they sent, flattened in order (DATA: TSN, stream, SSN, flags,
 *   payload; FORWARD-TSN: cumulative TSN and streams), are equal;
 * - cwnd, ssthresh, flightSize, the retransmission and outbound queues,
 *   Fast Recovery and whether T3-rtx runs are equal;
 * - the bundling sender used no more packets, each within the MTU.
 *
 * CI runs `WERIFT_SCTP_BUNDLE_ORACLE_SEEDS` (default 60) seeds from
 * `WERIFT_SCTP_BUNDLE_ORACLE_SEED` (default 1), each
 * `WERIFT_SCTP_BUNDLE_ORACLE_STEPS` (default 40) steps. A failing title
 * prints the replay environment.
 */

type Sender = {
  sctp: SCTP | BaselineSCTP;
  transport: MockSctpTransport;
  initialTsn: number;
  /** transport.send calls already compared. */
  seen: number;
  /** Relative TSNs the receiver has (or that a FORWARD-TSN skipped). */
  received: Set<number>;
  forwardedThrough: number;
};

const MOD = 0x100000000;

function createLegacyMock() {
  const mock = createMockBaselineSctp({ established: true });
  installLegacyTransmit(mock.sctp);
  return mock;
}

function createSender(legacy: boolean): Sender {
  const { sctp, transport } = legacy
    ? createLegacyMock()
    : createMockSctp({ established: true });
  return {
    sctp,
    transport,
    initialTsn: internalsOf(sctp).localTsn,
    seen: 0,
    received: new Set(),
    forwardedThrough: -1,
  };
}

const rel = (sender: Sender, tsn: number) =>
  (tsn - sender.initialTsn + MOD) % MOD;
const abs = (sender: Sender, relative: number) =>
  (sender.initialTsn + relative + MOD) % MOD;

/** New packets of the sender since the last call, parsed. */
function takePackets(sender: Sender) {
  const calls = sender.transport.send.mock.calls.slice(sender.seen);
  sender.seen += calls.length;
  return calls.map(([packet]) => packet as Buffer);
}

/** Flattened chunks without SACK, normalized to relative TSNs. */
function describeChunks(sender: Sender, chunks: ReturnType<typeof parse>) {
  return chunks
    .filter((chunk) => chunk.type !== SackChunk.type)
    .map((chunk) => {
      if (chunk instanceof DataChunk) {
        return `DATA ${rel(sender, chunk.tsn)} s${chunk.streamId} n${chunk.streamSeqNum} f${chunk.flags} ${chunk.userData.length}x${chunk.userData[0] ?? ""}`;
      }
      if (chunk instanceof ForwardTsnChunk) {
        return `FWD ${rel(sender, chunk.cumulativeTsn)} ${JSON.stringify(chunk.streams)}`;
      }
      return `type ${chunk.type}`;
    });
}

const parse = (packet: Buffer) => parsePacket(packet)[3];

function congestionState(sender: Sender) {
  const s = internalsOf(sender.sctp);
  return {
    cwnd: s.cwnd,
    ssthresh: s.ssthresh,
    flightSize: s.flightSize,
    partialBytesAcked: s.partialBytesAcked,
    retransmitCount: s.retransmitCount,
    outbound: s.outboundQueue.length,
    sent: s.sentQueue.length,
    fastRecovery:
      s.fastRecoveryExit === undefined
        ? undefined
        : rel(sender, s.fastRecoveryExit),
    t3: (s.timer3Handle ?? s.timer3At) !== undefined,
    advancedPeerAck: rel(sender, s.advancedPeerAckTsn),
  };
}

/** The receiver's SACK: cumulative TSN and gap blocks of what it has. */
function receiverSack(sender: Sender) {
  let cum = sender.forwardedThrough;
  while (sender.received.has(cum + 1)) cum++;
  const above = [...sender.received]
    .filter((t) => t > cum)
    .sort((a, b) => a - b);
  const gaps: [number, number][] = [];
  for (const t of above) {
    const offset = t - cum;
    const last = gaps[gaps.length - 1];
    if (last && last[1] === offset - 1) last[1] = offset;
    else gaps.push([offset, offset]);
  }
  return buildSack(abs(sender, cum), gaps);
}

describe(
  "sctp bundling against the chunk-per-packet transmit (property)",
  propertyOptions(60_000),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_SCTP_BUNDLE_ORACLE",
      { seeds: 60, steps: 40 },
    );
    const coverage = {
      bundledPackets: 0,
      fastRetransmit: 0,
      t3: 0,
      forwardTsn: 0,
    };

    test.each(cases)(
      title(
        "sends the same chunks and keeps the same congestion state with fewer packets",
      ),
      async ({ seed }) => {
        // Arrange: 旧実装（1 チャンク 1 パケット）と新実装の送信側を同じ状態で用意する
        const random: SeededRandom = seededRandom(seed);
        const legacy = createSender(true);
        const bundling = createSender(false);
        const senders = [legacy, bundling] as const;
        let stream = 0;
        try {
          for (let step = 0; step < steps; step++) {
            const at = `${replay(seed)} step=${step}`;
            const op = random.pick([
              "send",
              "send",
              "sack",
              "sack",
              "t3",
            ] as const);
            const lossMask = Array.from({ length: 400 }, () =>
              random.chance(0.2),
            );

            // Act: 同じ入力を両方に与える
            if (op === "send") {
              const messages = Array.from({ length: random.int(1, 6) }, () => ({
                size: random.chance(0.8)
                  ? random.int(1, 200)
                  : random.int(500, 3000),
                partial: random.chance(0.3),
                byte: random.int(0, 256),
              }));
              stream = (stream + 1) % 3;
              for (const sender of senders) {
                for (const m of messages) {
                  void sender.sctp.send(
                    stream,
                    51,
                    Buffer.alloc(m.size, m.byte),
                    m.partial
                      ? { ordered: false, maxRetransmits: 0 }
                      : { ordered: true },
                  );
                }
              }
            } else if (op === "sack") {
              for (const sender of senders) {
                await receiveSack(sender.sctp, receiverSack(sender));
              }
            } else if ((legacy.sctp as any).timer3Handle) {
              coverage.t3++;
              for (const sender of senders) {
                internalsOf(sender.sctp).timer3Cancel();
                internalsOf(sender.sctp).timer3Expired();
              }
            }
            for (const sender of senders) await settle();

            // 受信側のモデル: このステップの DATA / FORWARD-TSN を乱数で落として受け取る
            const sent = senders.map((sender) => {
              const packets = takePackets(sender);
              const chunks = packets.flatMap(parse);
              let index = 0;
              for (const chunk of chunks) {
                if (chunk instanceof DataChunk) {
                  if (!lossMask[index++ % lossMask.length]) {
                    sender.received.add(rel(sender, chunk.tsn));
                  }
                } else if (chunk instanceof ForwardTsnChunk) {
                  sender.forwardedThrough = Math.max(
                    sender.forwardedThrough,
                    rel(sender, chunk.cumulativeTsn),
                  );
                }
              }
              return { packets, chunks: describeChunks(sender, chunks) };
            });

            // Assert: 平らにしたチャンク列と輻輳制御の状態が一致する
            expect(sent[1].chunks, at).toEqual(sent[0].chunks);
            expect(congestionState(bundling), at).toEqual(
              congestionState(legacy),
            );
            // Assert: パケット数は増えず、どのパケットも MTU 以内
            expect(sent[1].packets.length, at).toBeLessThanOrEqual(
              sent[0].packets.length,
            );
            for (const packet of sent[1].packets) {
              expect(packet.length, at).toBeLessThanOrEqual(bundling.sctp.mtu);
            }

            if (sent[1].packets.length < sent[0].packets.length)
              coverage.bundledPackets++;
            if (sent[0].chunks.some((c) => c.startsWith("FWD")))
              coverage.forwardTsn++;
            if (
              op === "sack" &&
              sent[0].chunks.some((c) => c.startsWith("DATA")) &&
              (legacy.sctp as any).fastRecoveryExit !== undefined
            ) {
              coverage.fastRetransmit++;
            }
          }
        } finally {
          for (const sender of senders) await disposeMockSctp(sender.sctp);
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds bundle packets and cover T3, Fast Retransmit and FORWARD-TSN",
      () => {
        // Assert: 既定のシードで比較の前提となる事象が起きている
        expect(coverage.bundledPackets).toBeGreaterThan(0);
        expect(coverage.t3).toBeGreaterThan(0);
        expect(coverage.fastRetransmit).toBeGreaterThan(0);
        expect(coverage.forwardTsn).toBeGreaterThan(0);
      },
    );
  },
);
