import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP_STATE } from "../../../src";
import {
  type Chunk,
  CookieEchoChunk,
  DataChunk,
  ForwardTsnChunk,
  parsePacket,
  ReconfigChunk,
  SackChunk,
} from "../../../src/chunk";
import {
  buildSack,
  createMockSctp,
  disposeMockSctp,
  type MockSctpTransport,
  receiveCookieAck,
  receiveSack,
  settle,
} from "../../utils";

/**
 * SCTP send-accounting property: random ESTABLISHED and COOKIE-ECHOED
 * states, with SACKs, T1 / T3 expiry, near-MTU DATA, FORWARD-TSN and
 * RE-CONFIG requests, never account a DATA chunk as sent (`sentCount` /
 * in-flight flightSize) without putting it into exactly one transmitted
 * packet of that action, and keep flightSize equal to the in-flight bookSize
 * sum. Every packet stays within the MTU and is non-empty. While DATA is in
 * flight, T3-rtx is running, also across T3 expiry and T1 retransmission in
 * COOKIE-ECHOED and the COOKIE ACK that moves the association to ESTABLISHED.
 *
 * CI runs `WERIFT_SCTP_SEND_ACCOUNTING_SEEDS` (default 30) seeds from
 * `WERIFT_SCTP_SEND_ACCOUNTING_SEED` (default 1),
 * `WERIFT_SCTP_SEND_ACCOUNTING_STEPS` (default 12) actions each. A failing
 * title prints the replay environment.
 */

type DataState = {
  sentCount: number;
  inFlight: boolean;
  bookSize: number;
  reneged: boolean;
};

const dataChunksOf = (sctp: any): DataChunk[] =>
  [
    ...(sctp.outboundQueue as Iterable<DataChunk>),
    ...(sctp.sentQueue as Iterable<DataChunk>),
  ].filter((chunk): chunk is DataChunk => chunk instanceof DataChunk);

function snapshot(sctp: any) {
  const state = new Map<number, DataState>();
  for (const chunk of dataChunksOf(sctp)) {
    state.set(chunk.tsn, {
      sentCount: chunk.sentCount,
      inFlight: chunk.inFlight,
      bookSize: chunk.bookSize,
      reneged: chunk.reneged,
    });
  }
  return state;
}

function expectAccounting(
  sctp: any,
  transport: MockSctpTransport,
  before: Map<number, DataState>,
  sentBefore: number,
  at: string,
) {
  const packets = transport.send.mock.calls
    .slice(sentBefore)
    .map(([packet]) => packet as Buffer);
  // Assert: 送信した各パケットは空でなく MTU 以内
  for (const packet of packets) {
    expect(packet.length, `${at} mtu`).toBeLessThanOrEqual(sctp.mtu);
    const chunks = parsePacket(packet)[3];
    expect(chunks.length, `${at} empty packet`).toBeGreaterThan(0);
  }
  const chunks: Chunk[] = packets.flatMap((packet) => parsePacket(packet)[3]);
  const sentData = chunks.filter(
    (chunk): chunk is DataChunk => chunk instanceof DataChunk,
  );
  // Assert: 1 回の操作で同じ DATA チャンクを 2 回送らない
  const occurrences = new Map<number, number>();
  for (const chunk of sentData) {
    occurrences.set(chunk.tsn, (occurrences.get(chunk.tsn) ?? 0) + 1);
  }
  expect(
    [...occurrences.values()].every((count) => count === 1),
    `${at} duplicate DATA in packets`,
  ).toBe(true);

  const after = snapshot(sctp);
  // Assert: 送信した各 DATA の sentCount はちょうど 1 増える（操作中に
  // 新規に積んだ DATA はスナップショットに無く sentCount 0 から始まる）
  for (const chunk of sentData) {
    const previous = before.get(chunk.tsn);
    const current = after.get(chunk.tsn);
    expect(current, `${at} unknown sent DATA ${chunk.tsn}`).toBeDefined();
    expect(current?.sentCount, `${at} sentCount ${chunk.tsn}`).toBe(
      (previous?.sentCount ?? 0) + 1,
    );
    expect(current?.inFlight, `${at} inFlight ${chunk.tsn}`).toBe(true);
  }
  // Assert: sentCount または inFlight が増えた DATA は必ずパケットに現れる
  for (const [tsn, previous] of before) {
    const current = after.get(tsn);
    if (!current) continue;
    if (current.sentCount !== previous.sentCount) {
      expect(current.sentCount, `${at} sentCount delta ${tsn}`).toBe(
        previous.sentCount + 1,
      );
      expect(occurrences.get(tsn), `${at} accounted but not sent ${tsn}`).toBe(
        1,
      );
    }
    if (!previous.inFlight && current.inFlight) {
      if (current.sentCount === previous.sentCount) {
        // A gap-acked chunk the peer reneged is outstanding again without
        // being transmitted by this action.
        expect(current.reneged, `${at} inFlight without send ${tsn}`).toBe(
          true,
        );
      } else {
        expect(occurrences.get(tsn), `${at} inFlight but not sent ${tsn}`).toBe(
          1,
        );
      }
    }
  }
  // Assert: flightSize は inFlight なチャンクの bookSize 合計と一致する
  const sentQueue = [...(sctp.sentQueue as Iterable<DataChunk>)];
  const inFlightBytes = sentQueue
    .filter((chunk) => chunk.inFlight)
    .reduce((sum, chunk) => sum + chunk.bookSize, 0);
  expect(sctp.flightSize, `${at} flightSize`).toBe(inFlightBytes);
  expect(sctp.flightSize, `${at} flightSize negative`).toBeGreaterThanOrEqual(
    0,
  );
  return { packets, chunks, sentData, after };
}

const sizeFor = (random: SeededRandom, sctp: any) => {
  const max = sctp.maxPayloadSize as number;
  return random.chance(0.25)
    ? Math.max(1, max - random.int(0, 24))
    : random.int(1, 220);
};

const optionsFor = (random: SeededRandom) => ({
  ordered: !random.chance(0.3),
  maxRetransmits: random.pick([undefined, undefined, 0, 1] as const),
});

function prepareSack(random: SeededRandom, internal: any) {
  const base = random.int(100, 200);
  const gapCount = random.int(0, 3);
  const gaps: Set<number> = new Set();
  for (let i = 0; i < gapCount; i++) {
    const start = random.int(1, 8);
    for (let j = 0; j < random.int(1, 3); j++) gaps.add(base + start + j);
  }
  internal.lastReceivedTsn = base;
  internal.sackMisOrdered = gaps;
  internal.sackDuplicates = Array.from({ length: random.int(0, 2) }, () =>
    random.int(0, 0x100000000),
  );
  internal.sackNeeded = true;
  internal.sackImmediate = true;
  internal.sackPacketCount = 0;
}

function createEstablished(random: SeededRandom) {
  const { sctp, transport } = createMockSctp({ established: true });
  const internal = sctp as any;
  internal.lastReceivedTsn = 100;
  return { sctp, transport, internal, cookie: false };
}

function createCookieEchoed(random: SeededRandom) {
  const { sctp, transport } = createMockSctp();
  const internal = sctp as any;
  internal.associationState = SCTP_STATE.COOKIE_ECHOED;
  internal.remotePartialReliability = true;
  internal.remoteVerificationTag = 0x5678;
  internal.lastReceivedTsn = 100;
  const echo = new CookieEchoChunk();
  echo.body = Buffer.from("cookie-state");
  internal.timer1Chunk = echo;
  internal.timer1Failures = 0;
  internal.cookieEchoData = undefined;
  internal.cookieEchoPending = false;
  // Queue initial DATA before the first COOKIE ECHO send.
  const count = random.int(1, 3);
  for (let i = 0; i < count; i++) {
    const size = random.chance(0.3)
      ? Math.max(1, sctp.mtu - 12 - echo.byteLength - 16 - random.int(0, 40))
      : random.int(1, 180);
    void sctp.send(
      random.int(0, 3),
      51,
      Buffer.alloc(size, random.int(0, 256)),
      optionsFor(random),
    );
  }
  return { sctp, transport, internal, cookie: true };
}

describe("SCTP send accounting invariant (property)", propertyOptions(), () => {
  const { cases, replay, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SCTP_SEND_ACCOUNTING",
    { seeds: 30, steps: 12 },
  );
  const coverage = {
    established: 0,
    cookieEchoed: 0,
    cookieEchoData: 0,
    t1Retransmit: 0,
    t1Abandon: 0,
    t3: 0,
    sackWithData: 0,
    forwardTsn: 0,
    reconfig: 0,
    nearMtu: 0,
    t3CookieEchoed: 0,
    cookieAck: 0,
    flightAfterCookieAck: 0,
  };

  test.each(cases)(
    title(
      "accounts every transmitted DATA once and keeps flightSize consistent",
    ),
    async ({ seed }) => {
      // Arrange: 乱数で ESTABLISHED か COOKIE-ECHOED の SCTP を作る
      const random = seededRandom(seed);
      const cookie = random.chance(0.5);
      const { sctp, transport, internal } = cookie
        ? createCookieEchoed(random)
        : createEstablished(random);
      // COOKIE-ECHOED until a COOKIE ACK arrives, then ESTABLISHED operations.
      let echoed = cookie;
      if (cookie) coverage.cookieEchoed++;
      else coverage.established++;

      const act = async (
        label: string,
        run: () => Promise<void> | void,
        extra?: (before: Map<number, DataState>) => void,
      ) => {
        const before = snapshot(internal);
        const sentBefore = transport.send.mock.calls.length;
        if (extra) extra(before);
        await run();
        await settle();
        const result = expectAccounting(
          internal,
          transport,
          before,
          sentBefore,
          `${replay(seed)} ${label}`,
        );
        // Assert: DATA が飛行中なら T3 が論理的に動いている
        if (internal.flightSize > 0) {
          expect(
            internal.timer3Handle,
            `${replay(seed)} ${label} T3 while ${internal.flightSize} bytes in flight (${internal.associationState})`,
          ).toBeDefined();
        }
        if (
          result.chunks.some((chunk) => chunk instanceof SackChunk) &&
          result.sentData.length > 0
        ) {
          coverage.sackWithData++;
        }
        if (result.chunks.some((chunk) => chunk instanceof ForwardTsnChunk)) {
          coverage.forwardTsn++;
        }
        if (result.chunks.some((chunk) => chunk instanceof ReconfigChunk)) {
          coverage.reconfig++;
        }
        if (
          result.sentData.some(
            (chunk) => chunk.userData.length >= internal.maxPayloadSize * 0.7,
          )
        ) {
          coverage.nearMtu++;
        }
        return result;
      };

      try {
        if (cookie) {
          // Act: 最初の COOKIE ECHO に DATA を同梱する
          const first = await act("cookie-echo initial", async () => {
            internal.cookieEchoPending = true;
            await internal.transmit();
          });
          if (first.sentData.length > 0) coverage.cookieEchoData++;
        }

        for (let step = 0; step < steps; step++) {
          const op = echoed
            ? random.pick([
                "send",
                "send",
                "t1",
                "t1",
                "sackT1",
                "t3",
                "cookieAck",
              ] as const)
            : random.pick([
                "send",
                "send",
                "sack",
                "sackSend",
                "t3",
                "reconfig",
              ] as const);

          if (op === "send") {
            // Act: 新しい DATA を送る
            const messages = Array.from({ length: random.int(1, 3) }, () => ({
              size: sizeFor(random, internal),
              options: optionsFor(random),
              stream: random.int(0, 3),
            }));
            if (!echoed && random.chance(0.25)) prepareSack(random, internal);
            await act("send", async () => {
              for (const m of messages) {
                void sctp.send(
                  m.stream,
                  51,
                  Buffer.alloc(m.size, random.int(0, 256)),
                  m.options,
                );
              }
              await settle();
            });
          } else if (op === "sackT1" || op === "sack") {
            // Act: ピアの SACK を処理する / SACK 要求を持ったまま T1 再送する
            const packet = buildSack(
              (internal.localTsn - random.int(0, 3) + 0x100000000) %
                0x100000000,
              random.chance(0.5) ? [[1, 1]] : [],
            );
            await act(op, async () => {
              if (op === "sackT1") prepareSack(random, internal);
              await receiveSack(sctp, packet);
            });
          } else if (op === "sackSend") {
            // Act: SACK を要求した状態で DATA を送り、SACK を同梱させる
            await act("sack+send", async () => {
              prepareSack(random, internal);
              void sctp.send(
                random.int(0, 3),
                51,
                Buffer.alloc(sizeFor(random, internal), 7),
                optionsFor(random),
              );
              await settle();
            });
          } else if (op === "t1") {
            // Act: T1 が満了して COOKIE ECHO + 最初の DATA を再送する
            const before = snapshot(internal);
            const hadEchoData = (internal.cookieEchoData ?? []).length > 0;
            if (random.chance(0.3)) prepareSack(random, internal);
            const result = await act("t1", async () => {
              internal.cookieEchoPending = true;
              await internal.transmit();
            });
            if (result.sentData.length > 0) {
              coverage.t1Retransmit++;
            } else if (hadEchoData && before.size > 0) {
              coverage.t1Abandon++;
            }
          } else if (op === "cookieAck") {
            // Act: COOKIE ACK を受けて ESTABLISHED になる
            await act("cookie-ack", async () => {
              await receiveCookieAck(sctp);
            });
            expect(
              internal.associationState,
              `${replay(seed)} cookie-ack`,
            ).toBe(SCTP_STATE.ESTABLISHED);
            coverage.cookieAck++;
            if (internal.flightSize > 0) coverage.flightAfterCookieAck++;
            echoed = false;
          } else if (op === "t3") {
            // Act: T3 が満了する
            if (echoed) coverage.t3CookieEchoed++;
            const beforeCalls = transport.send.mock.calls.length;
            const result = await act("t3", async () => {
              internal.timer3Cancel();
              internal.timer3Expired();
              await settle();
            });
            if (transport.send.mock.calls.length > beforeCalls) {
              coverage.t3++;
            }
            if (result.sentData.length > 0) coverage.t3++;
          } else {
            // Act: 新規の RE-CONFIG 要求を出す
            internal.reconfigQueue.push(random.int(1, 5));
            await act("reconfig", async () => {
              await sctp.transmitReconfigRequest();
            });
          }
        }
      } finally {
        internal.timerReconfigCancel?.();
        internal.timer1Cancel?.();
        internal.timer3Cancel();
        await disposeMockSctp(sctp);
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercise both modes, T1 retransmit/abandon, T3 (also in COOKIE-ECHOED), COOKIE ACK with DATA in flight, SACK, FORWARD-TSN, RE-CONFIG and near-MTU DATA",
    () => {
      // Assert: 既定シードで各会計経路が少なくとも 1 回検査されている
      expect(coverage.established).toBeGreaterThan(0);
      expect(coverage.cookieEchoed).toBeGreaterThan(0);
      expect(coverage.cookieEchoData).toBeGreaterThan(0);
      expect(coverage.t1Retransmit).toBeGreaterThan(0);
      expect(coverage.t1Abandon).toBeGreaterThan(0);
      expect(coverage.t3).toBeGreaterThan(0);
      expect(coverage.sackWithData).toBeGreaterThan(0);
      expect(coverage.forwardTsn).toBeGreaterThan(0);
      expect(coverage.reconfig).toBeGreaterThan(0);
      expect(coverage.nearMtu).toBeGreaterThan(0);
      expect(coverage.t3CookieEchoed).toBeGreaterThan(0);
      expect(coverage.cookieAck).toBeGreaterThan(0);
      expect(coverage.flightAfterCookieAck).toBeGreaterThan(0);
    },
  );
});
