import { afterEach, describe, expect, test, vi } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SCTP_STATE } from "../../../../sctp/src";
import {
  type RTCDataChannel,
  RTCDataChannelParameters,
  RTCSctpTransport,
} from "../../../src";
import { RTCDataChannel as DataChannel } from "../../../src/dataChannel";
import { createDtlsTransport } from "../../fixture";

/**
 * Property of the SACK notification of `RTCSctpTransport`: the early return
 * of `onSackReceived` (nothing queued, no channel waiting for a stream ID, no
 * close waiting for a flush) leaves the transport exactly as develop's
 * `onSackReceived` (an unconditional `dataChannelFlush()`) does, for random
 * DTLS roles, association states, channels (with and without IDs, queued
 * DCEP OPEN and user messages, closing channels waiting for a flush).
 * Each seed builds the same transport twice: one gets the SACK notification,
 * the other develop's flush, and the queue, stream ID reservations, channel
 * IDs / states / bufferedAmount, stream resets and the messages handed to
 * SCTP must match.
 *
 * CI runs `WERIFT_SACK_FLUSH_SEEDS` (default 200) seeds from
 * `WERIFT_SACK_FLUSH_SEED` (default 1). A failing title prints the replay
 * environment.
 */

interface Built {
  transport: RTCSctpTransport;
  channels: RTCDataChannel[];
  calls: string[];
  /** onSackReceived が early return する条件 (どの待ちもない)。 */
  idle: boolean;
}

type TransportInternals = {
  dataChannelQueue: Iterable<[RTCDataChannel, number, Buffer, number?]> & {
    length: number;
    filter(
      keep: (item: [RTCDataChannel, number, Buffer, number?]) => boolean,
    ): TransportInternals["dataChannelQueue"];
  };
  unannounced: Set<RTCDataChannel>;
  closeAfterFlush: Set<RTCDataChannel>;
  awaitingDcepAck: Set<RTCDataChannel>;
  dataChannels: Record<number, RTCDataChannel>;
  dataChannelFlush(): void;
};
const internals = (transport: RTCSctpTransport) =>
  transport as unknown as TransportInternals;

/** seed から同じ transport を組み立てる (2 回呼ぶと同じ状態になる)。 */
function build(seed: number): Built {
  const random: SeededRandom = seededRandom(seed);
  const dtls = createDtlsTransport();
  dtls.role = random.pick(["client", "server", "auto"] as const);
  const transport = new RTCSctpTransport();
  transport.setDtlsTransport(dtls);
  const sctp = transport.sctp;
  const streams = random.pick([8, 16]);
  sctp._inboundStreamsCount = streams;
  sctp._outboundStreamsCount = streams;
  const calls: string[] = [];
  vi.spyOn(sctp, "send").mockImplementation(
    async (streamId, ppId, data, options) => {
      calls.push(
        `send ${streamId} ${ppId} ${data.toString("hex")} ${JSON.stringify(options)}`,
      );
      return undefined as never;
    },
  );
  vi.spyOn(sctp, "sendWithCallback").mockImplementation(
    (streamId, ppId, data, expiry, maxRetransmits, ordered) => {
      calls.push(
        `sendWithCallback ${streamId} ${ppId} ${data.toString("hex")} ${expiry} ${maxRetransmits} ${ordered}`,
      );
    },
  );
  vi.spyOn(sctp, "transmitReconfigRequest").mockImplementation(async () => {
    calls.push(`reconfig ${sctp.reconfigQueue.join(",")}`);
  });

  // 確立前に channel とメッセージを積む (確立後は直接送られて積まれない)。
  sctp.associationState = SCTP_STATE.COOKIE_WAIT;
  const channels: RTCDataChannel[] = [];
  const count = random.int(0, 4);
  for (let i = 0; i < count; i++) {
    // negotiated channel は ID を持ち、in-band channel は DTLS role から採番を待つ。
    const negotiated = random.chance(0.4);
    const channel = new DataChannel(
      transport,
      new RTCDataChannelParameters({
        label: `c${i}`,
        negotiated,
        id: negotiated ? 100 + i : (undefined as never),
        ordered: random.chance(0.7),
      }),
    );
    channels.push(channel);
    for (let m = random.int(0, 3); m > 0; m--) {
      transport.datachannelSend(
        channel,
        random.chance(0.5) ? `m${i}-${m}` : Buffer.from([i, m]),
      );
    }
  }
  const t = internals(transport);
  // 待ちを無作為に取り除き、何も待っていない状態も作る。
  if (random.chance(0.4)) {
    t.dataChannelQueue = t.dataChannelQueue.filter(() => false);
  }
  if (random.chance(0.4)) t.unannounced.clear();
  for (const channel of channels) {
    if (random.chance(0.25)) {
      if (channel.id == undefined) channel.setId(200 + random.int(0, 4));
      if (random.chance(0.8)) {
        channel.setReadyState("closing", { notifyClosing: false });
      }
      t.closeAfterFlush.add(channel);
    }
  }
  // INIT / INIT ACK で相手の stream 数が小さいと分かった場合: 上限を超える
  // ID は SACK 時の flush で取り直す (取れなければ channel は失敗する)。
  if (random.chance(0.4)) {
    const limit = random.pick([1, 2, 4]);
    sctp._inboundStreamsCount = limit;
    sctp._outboundStreamsCount = limit;
  }
  sctp.associationState = random.chance(0.8)
    ? SCTP_STATE.ESTABLISHED
    : SCTP_STATE.COOKIE_ECHOED;
  calls.length = 0;
  const idle =
    t.dataChannelQueue.length === 0 &&
    t.unannounced.size === 0 &&
    t.closeAfterFlush.size === 0;
  return { transport, channels, calls, idle };
}

function snapshot({ transport, channels, calls }: Built) {
  const t = internals(transport);
  return {
    queue: [...t.dataChannelQueue].map(([channel, ppId, data, size]) => [
      channel.label,
      ppId,
      data.toString("hex"),
      size,
    ]),
    unannounced: [...t.unannounced].map((c) => c.label),
    closeAfterFlush: [...t.closeAfterFlush].map((c) => c.label),
    awaitingDcepAck: [...t.awaitingDcepAck].map((c) => c.label),
    dataChannels: Object.entries(t.dataChannels).map(([id, c]) => [
      id,
      c.label,
    ]),
    channels: channels.map((c) => [
      c.label,
      c.id,
      c.readyState,
      c.bufferedAmount,
    ]),
    reconfigQueue: [...transport.sctp.reconfigQueue],
    calls: [...calls],
  };
}

describe(
  "the SACK notification of RTCSctpTransport (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, title } = propertySeeds("WERIFT_SACK_FLUSH", {
      seeds: 200,
      steps: 1,
    });
    const coverage = new Map<string, number>();
    const count = (key: string) =>
      coverage.set(key, (coverage.get(key) ?? 0) + 1);

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test.each(cases)(
      title(
        "a SACK leaves the queue, stream IDs, channels and sent messages as develop's unconditional flush does",
      ),
      ({ seed }) => {
        // Arrange: 同じ seed から同じ transport を 2 つ作る
        const actual = build(seed);
        const reference = build(seed);
        const before = snapshot(actual);

        // Act: 一方は SACK 通知、もう一方は develop の onSackReceived (無条件の flush)
        actual.transport.sctp.onSackReceived();
        internals(reference.transport).dataChannelFlush();

        // Assert: 結果の状態と SCTP に渡したものが一致する
        const after = snapshot(actual);
        expect(after).toEqual(snapshot(reference));
        const changed = JSON.stringify(after) !== JSON.stringify(before);
        count(`idle:${actual.idle}:changed:${changed}`);
        if (actual.idle) expect(changed).toBe(false);
        if (after.calls.some((call) => call.startsWith("reconfig"))) {
          count("reset");
        }
        if (
          before.queue.length === 0 &&
          before.unannounced.length === 0 &&
          before.closeAfterFlush.length > 0 &&
          changed
        ) {
          count("closeAfterFlush only");
        }
        if (
          before.queue.length === 0 &&
          before.closeAfterFlush.length === 0 &&
          before.unannounced.length > 0 &&
          changed
        ) {
          count("unannounced only");
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered idle transports and every kind of pending work a SACK flushes",
      () => {
        // Assert: early return の場合と、各種の待ちを flush した場合が出た
        for (const key of [
          "idle:true:changed:false",
          "idle:false:changed:true",
          "reset",
          "closeAfterFlush only",
          "unannounced only",
        ]) {
          expect(coverage.get(key), key).toBeGreaterThan(0);
        }
      },
    );
  },
);
