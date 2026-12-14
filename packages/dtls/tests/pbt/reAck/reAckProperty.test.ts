import { describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { HandshakeType } from "../../../src/handshake/const";
import {
  connectDtls13PairedPair,
  dtls13Engine,
  encryptedHandshakeRecordWithNumber,
  futureHandshakeFragment,
  settlePairedTransport,
} from "../../utils";

/**
 * DTLS 1.3 re-ACK of replayed handshake records property (RFC 9147 §7.1):
 * a connected peer receives a datagram of 1–70 encrypted records carrying a
 * fragment of an already processed message, then the same datagram (same
 * bytes, same record numbers) 1–3 more times. On every replay,
 * - the ACKs actually sent list every record number of the datagram, the
 *   newest included;
 * - they are as few as the per-ACK limit allows: ⌈records / limit⌉ ACKs, so
 *   a datagram within the limit is answered by one ACK, not one per record.
 *
 * CI runs `WERIFT_DTLS_RE_ACK_SEEDS` (default 50) seeds from
 * `WERIFT_DTLS_RE_ACK_SEED` (default 1); `WERIFT_DTLS_RE_ACK_STEPS` (default
 * 70) is the largest record count. A failing title prints the replay
 * environment.
 */
describe(
  "DTLS 1.3 re-ACK of replayed records (property)",
  propertyOptions(30_000),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_DTLS_RE_ACK",
      { seeds: 50, steps: 70 },
    );
    const coverage = { oneAck: 0, severalAcks: 0 };

    test.each(cases)(
      title(
        "every replay of a datagram of processed records is answered by the fewest ACKs that list all its record numbers",
      ),
      async ({ seed }) => {
        // Arrange: 接続済みの組と、処理済みメッセージの断片を載せた暗号化レコードの datagram
        const random = seededRandom(seed);
        const pair = await connectDtls13PairedPair();
        const server = dtls13Engine(pair.server);
        const length = random.int(2, 40);
        const fragment = futureHandshakeFragment(pair.server, {
          seqAhead: -1,
          msg_type: HandshakeType.finished_20,
          length,
          start: 0,
          end: random.int(1, length),
        });
        const records = Array.from({ length: random.int(1, steps + 1) }, () =>
          encryptedHandshakeRecordWithNumber(pair.client, [fragment]),
        );
        const datagram = Buffer.concat(records.map((r) => r.record));
        const all = records.map((r) => `${r.epoch}:${r.sequenceNumber}`).sort();
        // 1 回目で全レコードを受理済みにする
        await pair.clientTransport.send(datagram);
        await settlePairedTransport();
        // 実際に送った ACK（sendAck が返した件数ぶん、古い順）を記録する
        let acks: string[][] = [];
        const sendAck = server.sendAck.bind(server);
        vi.spyOn(server, "sendAck").mockImplementation(async (opts) => {
          const queued = [...server.receivedRecordNumbers].sort((a, b) =>
            a.epoch !== b.epoch
              ? a.epoch - b.epoch
              : a.sequenceNumber - b.sequenceNumber,
          );
          const sent = await sendAck(opts);
          if (sent > 0) {
            acks.push(
              queued
                .slice(0, sent)
                .map((r) => `${r.epoch}:${r.sequenceNumber}`),
            );
          }
          return sent;
        });
        const limit = server.maxAckRecordsForMtu();
        try {
          for (let replay = random.int(1, 4); replay > 0; replay--) {
            acks = [];

            // Act: 同じ datagram（同じバイト・同じレコード番号）を再送する
            await pair.clientTransport.send(datagram);
            await settlePairedTransport();

            // Assert: 送った ACK が全レコード番号を載せ、その数は上限が許す最小
            expect(acks.flat().sort()).toEqual(all);
            expect(acks).toHaveLength(Math.ceil(records.length / limit));
            if (acks.length === 1) coverage.oneAck++;
            else coverage.severalAcks++;
          }
          expect(pair.seen.serverErrors).toEqual([]);
        } finally {
          vi.restoreAllMocks();
          pair.client.close();
          pair.server.close();
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds replayed datagrams answered by one ACK and by several",
      () => {
        // Assert: 上限以内（1 つの ACK）と上限超え（複数の ACK）の両方が起きた
        expect(coverage.oneAck).toBeGreaterThan(0);
        expect(coverage.severalAcks).toBeGreaterThan(0);
      },
    );
  },
);
