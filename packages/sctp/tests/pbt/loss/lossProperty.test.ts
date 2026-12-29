import { describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  createLossyPrSctpPair,
  findFlightSizeViolation,
  flushImmediates,
  internalsOf,
  outboundQueueOf,
  recordedData,
  recordedForwardTsns,
} from "../../utils";

/**
 * PR-SCTP property: with DATA, SACK and FORWARD-TSN lost at random (20 %),
 * messages of several streams, sizes, lifetimes and retransmission limits
 * (`maxRetransmits` 0–2 on part of the messages without a lifetime) keep
 * delivery (no duplicate, order per ordered stream, every message without a
 * lifetime or limit), lifetimes (`send()` settles by its expiry), limits (no
 * DATA of a message with `maxRetransmits: n` goes on the wire more than
 * n + 1 times) and flightSize consistent, and the sender drains completely.
 * Coverage checks make sure the seeds exercise abandonment by lifetime and by
 * retransmission count, and FORWARD-TSN.
 *
 * CI runs `WERIFT_SCTP_LOSS_SEEDS` (default 100) seeds from
 * `WERIFT_SCTP_LOSS_SEED` (default 1). A failing title prints the replay
 * environment.
 */
describe(
  "PR-SCTP under seeded random loss of DATA / SACK / FORWARD-TSN",
  propertyOptions(),
  () => {
    // Fixed seeds keep failures replayable; seeds 6, 37, 38 and 78 reproduced
    // reassembly / flightSize bugs before they were fixed.
    const { seeds, cases, seedSelected, replay, title } = propertySeeds(
      "WERIFT_SCTP_LOSS",
      {
        seeds: 100,
      },
    );
    const LOSS_RATE = 0.2;
    const STREAMS = 3;
    const SIZES = [16, 1_500, 4_000];
    /**
     * How often the seeds exercised each abandonment; a property that never
     * abandons by lifetime (or by count) proves nothing about it. The two
     * counters are independent: a message has a lifetime or a limit, never both.
     */
    const coverage = {
      /** Messages with a lifetime that were abandoned (never delivered). */
      lifetimeAbandonedMessages: 0,
      /** Messages with a `maxRetransmits` limit that were abandoned (never delivered). */
      countAbandonedMessages: 0,
      forwardTsns: 0,
    };
    /** DATA chunk B / E bits (RFC 9260 §3.3.1): first and last fragment of a message. */
    const FIRST_FRAG = 0x02;
    const LAST_FRAG = 0x01;

    test.each(cases)(
      title("keeps delivery, lifetimes and flightSize consistent"),
      async ({ seed }) => {
        // Arrange: シード付き乱数で両方向のパケットを落とすペアと、複数ストリーム・断片化・寿命有無を混ぜたメッセージ
        const pair = await createLossyPrSctpPair();
        try {
          const random = seededRandom(seed).next;
          // 再送上限は別の乱数列から引く (各シードで生成するメッセージのサイズ・ストリーム・順序・寿命を変えない)
          const limitRandom = seededRandom(seed + 0x9e3779b9).next;
          pair.recorder.dropIf = () => random() < LOSS_RATE;
          pair.serverRecorder.dropIf = () => random() < LOSS_RATE;
          const messages = Array.from({ length: 12 }, (_, id) => {
            const data = Buffer.alloc(
              SIZES[Math.floor(random() * SIZES.length)],
              id,
            );
            data.writeUInt32BE(id, 0);
            // random() の引き順は size → streamId → ordered → lifetime のまま
            const streamId = Math.floor(random() * STREAMS);
            const ordered = random() < 0.8;
            const lifetime =
              random() < 0.5 ? 50 + Math.floor(random() * 2_000) : undefined;
            return {
              id,
              streamId,
              ordered,
              lifetime,
              maxRetransmits:
                lifetime === undefined && limitRandom() < 0.5
                  ? Math.floor(limitRandom() * 3)
                  : undefined,
              data,
              expiry: undefined as number | undefined,
              resolvedAt: undefined as number | undefined,
            };
          });
          // Assert (前提): 寿命と再送上限は排他的に生成される (破棄の原因を 1 つに決め、カバレッジを分けて数えるため)
          expect(
            messages.filter(
              (m) => m.lifetime !== undefined && m.maxRetransmits !== undefined,
            ),
          ).toEqual([]);
          const delivered: { streamId: number; data: Buffer }[] = [];
          pair.server.onReceive.subscribe((streamId, _ppId, data) => {
            delivered.push({ streamId, data });
          });
          const violations: string[] = [];
          const check = () => {
            const v = findFlightSizeViolation(pair.client);
            if (v) violations.push(v);
          };

          // Act: 損失ありで送信と時間経過を乱数で織り交ぜる
          for (const m of messages) {
            m.expiry =
              m.lifetime === undefined ? undefined : Date.now() + m.lifetime;
            void pair.client
              .send(m.streamId, 53, m.data, {
                ordered: m.ordered,
                expiry: m.expiry,
                maxRetransmits: m.maxRetransmits,
              })
              .then(() => {
                m.resolvedAt = Date.now();
              });
            await flushImmediates(3);
            check();
            await vi.advanceTimersByTimeAsync(Math.floor(random() * 800));
            await flushImmediates(3);
            check();
          }
          // Act: 損失を止め、送信側の全キューと FORWARD-TSN が片付くまで時間を進める
          pair.recorder.dropIf = undefined;
          pair.serverRecorder.dropIf = undefined;
          const client = internalsOf(pair.client);
          for (
            let i = 0;
            i < 60 &&
            (outboundQueueOf(client).length > 0 ||
              client.sentQueue.length > 0 ||
              client.forwardTsnChunk);
            i++
          ) {
            await vi.advanceTimersByTimeAsync(3_100);
            await flushImmediates();
            check();
          }

          // Assert: 送信側が停止せず全て片付き、flightSize の勘定が常に一致している
          expect(violations).toEqual([]);
          expect(messages.filter((m) => m.resolvedAt === undefined)).toEqual(
            [],
          );
          expect(outboundQueueOf(client).length).toBe(0);
          expect(client.sentQueue.length).toBe(0);
          expect(client.forwardTsnChunk).toBeUndefined();
          expect(client.flightSize).toBe(0);
          // Assert: 寿命付きメッセージの send() は、ほかのイベントを待たずに遅くとも寿命の時刻までに解決する
          const lateSends = messages
            .filter((m) => m.expiry !== undefined && m.resolvedAt! > m.expiry)
            .map((m) => ({
              id: m.id,
              expiry: m.expiry,
              resolvedAt: m.resolvedAt,
            }));
          expect(lateSends).toEqual([]);
          // Assert: 受信側に取り残された断片がなく、受信ウィンドウが初期値に戻る
          const server = internalsOf(pair.server);
          for (const stream of server.inboundStreams.values()) {
            expect(stream.reassembly).toEqual([]);
          }
          expect(server.advertisedRwnd).toBe(1024 * 1024);
          // Assert: 二重配送も内容破損もなく、寿命なしのメッセージは必ず届く
          const ids = delivered.map((d) => d.data.readUInt32BE(0));
          expect(new Set(ids).size).toBe(ids.length);
          for (const d of delivered) {
            const m = messages[d.data.readUInt32BE(0)];
            expect(d.streamId).toBe(m.streamId);
            expect(d.data.equals(m.data)).toBe(true);
          }
          for (const m of messages.filter(
            (m) => m.lifetime === undefined && m.maxRetransmits === undefined,
          )) {
            expect(ids).toContain(m.id);
          }
          // Assert: maxRetransmits: n のメッセージの各 TSN は、初回送信 + n 回を超えて送信されない
          // (送信 TSN はメッセージ単位で連続するので、先頭断片の id から最後の断片まで対応付ける)
          const sendsByTsn = new Map<number, number>();
          const messageOfTsn = new Map<number, number>();
          const dataChunks = recordedData(pair.recorder);
          for (const c of dataChunks) {
            sendsByTsn.set(c.tsn, (sendsByTsn.get(c.tsn) ?? 0) + 1);
          }
          const firstSends = [
            ...new Map(dataChunks.map((c) => [c.tsn, c])).values(),
          ].sort(
            // TSN は 2^32 で一周しうるので、最初に送った TSN からの距離で並べる
            (a, b) =>
              ((a.tsn - dataChunks[0].tsn + 0x100000000) % 0x100000000) -
              ((b.tsn - dataChunks[0].tsn + 0x100000000) % 0x100000000),
          );
          let current: number | undefined;
          for (const c of firstSends) {
            if (c.flags & FIRST_FRAG) current = c.userData.readUInt32BE(0);
            if (current !== undefined) messageOfTsn.set(c.tsn, current);
            if (c.flags & LAST_FRAG) current = undefined;
          }
          const overSent = [...sendsByTsn]
            .map(([tsn, sends]) => ({
              tsn,
              sends,
              message: messages[messageOfTsn.get(tsn) ?? -1],
            }))
            .filter(
              ({ sends, message }) =>
                message?.maxRetransmits !== undefined &&
                sends > message.maxRetransmits + 1,
            )
            .map(({ tsn, sends, message }) => ({
              tsn,
              sends,
              id: message.id,
              maxRetransmits: message.maxRetransmits,
            }));
          expect(overSent).toEqual([]);
          // Assert: 各ストリームの順序付きメッセージは送信順に届く
          for (let streamId = 0; streamId < STREAMS; streamId++) {
            const orderedIds = ids.filter((id) => {
              const m = messages[id];
              return m.streamId === streamId && m.ordered;
            });
            expect(orderedIds).toEqual([...orderedIds].sort((a, b) => a - b));
          }
          coverage.lifetimeAbandonedMessages += messages.filter(
            (m) => m.lifetime !== undefined && !ids.includes(m.id),
          ).length;
          coverage.countAbandonedMessages += messages.filter(
            (m) => m.maxRetransmits !== undefined && !ids.includes(m.id),
          ).length;
          coverage.forwardTsns += recordedForwardTsns(pair.recorder).length;
        } finally {
          await pair.stop();
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds above exercise lifetime and retransmission-count abandonment and FORWARD-TSN",
      () => {
        // Assert: 寿命破棄の経路が一度も通らない (寿命が効かない) と、上のプロパティは空振りでも成功してしまう
        expect(coverage.lifetimeAbandonedMessages).toBeGreaterThan(0);
        // Assert: 再送回数による破棄も一度は通る (通らないと再送上限の検査が空振りになる)
        expect(coverage.countAbandonedMessages).toBeGreaterThan(0);
        expect(coverage.forwardTsns).toBeGreaterThan(0);
      },
    );
  },
);
