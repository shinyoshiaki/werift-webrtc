import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { HandshakeType } from "../../../src/handshake/const";
import { UDP_MAX_PAYLOAD } from "../../../src/record/builder";
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { parsePacket } from "../../../src/record/receive";
import { drawFlight, FAKE_AEAD_OVERHEAD, sendDrawnFlight } from "./generator";

/** Handshake types that are never fragmented (the cookie exchange). */
const UNFRAGMENTED: ReadonlySet<number> = new Set([
  HandshakeType.client_hello_1,
  HandshakeType.hello_verify_request_3,
]);

/**
 * DTLS 1.2 record packing property (RFC 6347 §4.1 / §4.1.1.1, RFC 5246
 * §6.2.1): for a random `mtu` and a random flight sent through `Flight.send`
 * (and resent once), every datagram fits `mtu` (except a lone, never
 * fragmented ClientHello / HelloVerifyRequest), no record's plaintext exceeds
 * 2^14 bytes, the records keep their order and reassemble into the original
 * messages, a ChangeCipherSpec shares its datagram with the Finished after it
 * whenever both fit, and every record of an epoch gets the next sequence
 * number from 0 on (also across the resend).
 *
 * CI runs `WERIFT_DTLS_RECORD_PACKING_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_RECORD_PACKING_SEED` (default 1). A failing title prints the
 * replay environment.
 */
describe(
  "DTLS 1.2 flight records packed into datagrams (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, title } = propertySeeds(
      "WERIFT_DTLS_RECORD_PACKING",
      { seeds: 200 },
    );
    const coverage = {
      ccsAtBoundary: 0,
      cappedPlaintext: 0,
      lone: 0,
      fragmented: 0,
    };

    test.each(cases)(
      title(
        "datagrams fit the mtu, ClientHello / HelloVerifyRequest stay whole, records keep order and reassemble, the CCS travels with the Finished, sequence numbers count from 0 per epoch",
      ),
      async ({ seed }) => {
        // Arrange: 乱数の mtu とフライト
        const random = seededRandom(seed);
        const flight = drawFlight(random);
        const maxSize = Math.min(flight.mtu, UDP_MAX_PAYLOAD);

        // Act: Flight.send でフライトを送り、再送としてもう一度送る
        const wire = await sendDrawnFlight(flight, 2);

        // Assert: 単独の ClientHello / HelloVerifyRequest 以外の datagram は mtu 以内
        const datagrams = wire.map((d) => ({
          size: d.length,
          records: parsePacket(d),
        }));
        for (const { size, records } of datagrams) {
          const lone =
            records.length === 1 && UNFRAGMENTED.has(records[0].fragment[0]);
          if (lone) coverage.lone++;
          if (!lone) expect(size).toBeLessThanOrEqual(maxSize);
        }
        const records = datagrams.flatMap((d) => d.records);
        // Assert: どの record も平文は 2^14 byte 以下
        for (const r of records) {
          const plain =
            r.recordLayerHeader.epoch > 0
              ? r.fragment.length - FAKE_AEAD_OVERHEAD
              : r.fragment.length;
          expect(plain).toBeLessThanOrEqual(2 ** 14);
          if (plain === 2 ** 14) coverage.cappedPlaintext++;
        }
        // Assert: 2 回の送信はどちらも元のメッセージの順に並び、message_seq ごとに組み立てると元の本文になる
        const half = records.length / 2;
        for (const sent of [records.slice(0, half), records.slice(half)]) {
          const messages = new Map<number, FragmentedHandshake[]>();
          const order: number[] = [];
          for (const r of sent) {
            if (r.recordLayerHeader.contentType !== ContentType.handshake) {
              order.push(-1);
              continue;
            }
            const body =
              r.recordLayerHeader.epoch > 0
                ? r.fragment.subarray(0, r.fragment.length - FAKE_AEAD_OVERHEAD)
                : r.fragment;
            const f = FragmentedHandshake.deSerialize(body);
            if (order.at(-1) !== f.message_seq) order.push(f.message_seq);
            messages.set(f.message_seq, [
              ...(messages.get(f.message_seq) ?? []),
              f,
            ]);
          }
          const expected = [
            ...flight.handshakes,
            ...(flight.finished ? [flight.finished] : []),
          ];
          expect(order.filter((s) => s >= 0)).toEqual(
            expected.map((h) => h.messageSeq),
          );
          for (const h of expected) {
            const parts = messages.get(h.messageSeq!)!;
            if (parts.length > 1) coverage.fragmented++;
            // ClientHello / HelloVerifyRequest は分割しない
            if (UNFRAGMENTED.has(h.msgType)) {
              expect(parts).toHaveLength(1);
            }
            const rebuilt = Buffer.concat(
              [...parts]
                .sort((a, b) => a.fragment_offset - b.fragment_offset)
                .map((p) => p.fragment),
            );
            expect(rebuilt.equals(h.body)).toBe(true);
          }
        }
        // Assert: CCS と直後の Finished は、両方が収まるかぎり同じ datagram に入る
        for (const { records: inDatagram } of datagrams) {
          const ccs = inDatagram.findIndex(
            (r) =>
              r.recordLayerHeader.contentType === ContentType.changeCipherSpec,
          );
          if (ccs < 0) continue;
          const finishedSize = 13 + 12 + 12 + FAKE_AEAD_OVERHEAD;
          if (14 + finishedSize <= maxSize) {
            expect(inDatagram[ccs + 1]?.recordLayerHeader.epoch).toBe(1);
            if (maxSize - (14 + finishedSize) < 20) coverage.ccsAtBoundary++;
          }
        }
        // Assert: epoch ごとの sequence number は 0 から 1 ずつ増える（再送も続きの番号）
        for (const epoch of [0, 1]) {
          const numbers = records
            .filter((r) => r.recordLayerHeader.epoch === epoch)
            .map((r) => r.recordLayerHeader.sequenceNumber);
          expect(numbers).toEqual(numbers.map((_, i) => i));
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds exercised fragmentation, the 2^14 cap, lone ClientHello / HelloVerifyRequest datagrams and a CCS + Finished at the mtu boundary",
      () => {
        // Assert: 各オラクルが少なくとも 1 回は働いた
        expect(coverage.fragmented).toBeGreaterThan(0);
        expect(coverage.cappedPlaintext).toBeGreaterThan(0);
        expect(coverage.lone).toBeGreaterThan(0);
        expect(coverage.ccsAtBoundary).toBeGreaterThan(0);
      },
    );
  },
);
