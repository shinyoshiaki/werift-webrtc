import { describe, expect, test } from "vitest";

import {
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import type { RTCDataChannel } from "../../../src";
import {
  injectDataLoss,
  sendStateOf,
} from "../../datachannel/dataChannelFlowUtils";
import {
  createLocalPeerConnection,
  exchangeIceCandidates,
  exchangeOfferAnswer,
  waitUntil,
} from "../../utils";
import {
  drawRejectedSend,
  drawSendMessage,
  SEND_MESSAGE_KINDS,
  type SendMessage,
} from "./generator";
import { internalsOf } from "../../../../sctp/tests/internals";

/**
 * DataChannel send property: for random sends (string, Buffer, Uint8Array,
 * ArrayBuffer, offset Uint8Array / DataView; empty and non-empty; connecting,
 * steady-state with an empty outbound queue, and burst while the queue holds
 * messages), every message arrives in order as the same text or bytes, the
 * sender's `bufferedAmount` is always a finite non-negative integer and ends
 * at 0, `bytesSent` / `messagesSent` match the sent byte lengths and counts,
 * and the receiver's statistics match what was received. Rejected sends
 * (unsupported values such as Blob / null / number / array, and messages over
 * the peer's max-message-size, drawn between the accepted ones) throw
 * synchronously and change no queue, bufferedAmount or statistics, and are
 * never delivered as an (empty) message; sizes at `limit - 1` / `limit` are
 * accepted.
 *
 * CI runs `WERIFT_DATACHANNEL_SEND_SEEDS` (default 6) seeds from
 * `WERIFT_DATACHANNEL_SEND_SEED` (default 1), `WERIFT_DATACHANNEL_SEND_STEPS`
 * (default 12) sends each. Real sockets and time: the package's retry applies
 * (the deep search runs `--retry=0` and replays a failure alone).
 */
const { cases, title, steps, replay, seedSelected } = propertySeeds(
  "WERIFT_DATACHANNEL_SEND",
  { seeds: 6, steps: 12 },
);

/** The peer's max-message-size set after connecting, small enough to draw. */
const LIMIT = 2048;

const coverage = {
  kinds: new Set<string>(),
  rejectedType: 0,
  rejectedSize: 0,
  boundary: 0,
  empty: 0,
  connecting: 0,
  steady: 0,
  burst: 0,
  queued: 0,
  retransmitted: 0,
  large: 0,
};

const checkBufferedAmount = (channel: RTCDataChannel, at: string) => {
  expect(Number.isFinite(channel.bufferedAmount), `${at} finite`).toBe(true);
  expect(Number.isInteger(channel.bufferedAmount), `${at} integer`).toBe(true);
  expect(channel.bufferedAmount, `${at} non-negative`).toBeGreaterThanOrEqual(
    0,
  );
};

describe("DataChannel send property: input kinds, timing and accounting", () => {
  test.each(cases)(
    title(
      "delivers every input kind and timing with finite bufferedAmount and matching send statistics",
    ),
    async ({ seed }) => {
      // Arrange: 乱数の送信入力とタイミング、接続前から送れる DataChannel ペア
      const random: SeededRandom = seededRandom(seed);
      const messages = Array.from({ length: steps }, () =>
        drawSendMessage(random),
      );
      const connectingCount = Math.min(random.int(1, 2), steps);
      const remaining = steps - connectingCount;
      const steadyCount =
        remaining > 0 ? Math.min(random.int(1, 2), remaining) : 0;
      // 再送時も受信順と一致を比べられるよう ordered のチャネルにする
      const options = { ordered: true };
      const pc1 = createLocalPeerConnection();
      const pc2 = createLocalPeerConnection();
      const local = pc1.createDataChannel("send", options);
      const received: (string | Buffer)[] = [];
      const remoteChannel = new Promise<RTCDataChannel>((resolve, reject) => {
        pc2.ondatachannel = ({ channel }) => {
          channel.onMessage.subscribe((data) => received.push(data));
          const markOpen = () => {
            channel.onopen = null;
            channel.onerror = null;
            resolve(channel);
          };
          if (channel.readyState === "open") markOpen();
          else {
            channel.onopen = markOpen;
            channel.onerror = ({ error }) => reject(error);
          }
        };
      });
      const sent: SendMessage[] = [];
      let totalBytes = 0;
      const sendState = () => sendStateOf(pc1, local);
      const maybeReject = (at: string, limit?: number) => {
        if (!random.chance(0.3)) return;
        const rejected = drawRejectedSend(random, { limit });
        const before = sendState();
        // Act: 受け付けない入力を送る
        let thrown: unknown;
        try {
          (local as any).send(rejected.value);
        } catch (error) {
          thrown = error;
        }
        // Assert: 同期的に例外になり、キュー・bufferedAmount・統計・TSN は変わらない
        const label = `${at} rejected ${rejected.label}`;
        if (rejected.reason === "type") {
          expect(thrown, label).toBeInstanceOf(TypeError);
          coverage.rejectedType++;
        } else {
          expect(thrown, label).toBeInstanceOf(Error);
          expect((thrown as Error).message, label).toMatch(
            /max-message-size exceeded/,
          );
          coverage.rejectedSize++;
        }
        expect(sendState(), label).toEqual(before);
      };
      const send = (message: SendMessage, at: string) => {
        // Act: 送った直後に呼び出し元の領域を書き換え、送信時点のスナップショットを検査する
        (local as any).send(message.value);
        message.overwrite((message.expectedBytes[0] ?? 0) ^ 0xff);
        sent.push(message);
        totalBytes += message.byteLength;
        coverage.kinds.add(message.kind);
        if (message.isEmpty) coverage.empty++;
        if (message.expectedBytes.length > 1100) coverage.large++;
        if (message.byteLength >= LIMIT - 2) coverage.boundary++;
        checkBufferedAmount(local, at);
        expect(local.messagesSent, `${at} messagesSent`).toBe(sent.length);
        expect(local.bytesSent, `${at} bytesSent`).toBe(totalBytes);
      };

      try {
        // Act: 接続中に最初のメッセージを送る
        for (let i = 0; i < connectingCount; i++) {
          const at = `${replay(seed)} connecting ${i}`;
          expect(local.readyState, `${at} state`).toBe("connecting");
          maybeReject(at);
          send(messages[i], at);
          coverage.connecting++;
        }

        const localOpen = new Promise<void>((resolve, reject) => {
          if (local.readyState === "open") return resolve();
          local.onopen = () => {
            local.onopen = null;
            local.onerror = null;
            resolve();
          };
          local.onerror = ({ error }) => reject(error);
        });
        exchangeIceCandidates(pc1, pc2);
        await exchangeOfferAnswer(pc1, pc2);
        await localOpen;
        const remote = await remoteChannel;
        // 接続後は相手の max-message-size を小さくし、上限の前後を引けるようにする
        pc1.sctpTransport!.setRemoteMaxMessageSize(LIMIT);
        for (let i = connectingCount; i < messages.length; i++) {
          messages[i] = drawSendMessage(random, { limit: LIMIT });
        }

        // Act: キューが空の steady state で 1 件ずつ送る
        let index = connectingCount;
        for (let i = 0; i < steadyCount; i++) {
          const at = `${replay(seed)} steady ${i}`;
          await waitUntil(
            () => received.length === sent.length && local.bufferedAmount === 0,
            `${at} previous drain`,
          );
          maybeReject(at, LIMIT);
          send(messages[index++], at);
          coverage.steady++;
        }
        await waitUntil(
          () => received.length === sent.length && local.bufferedAmount === 0,
          `${replay(seed)} drain before burst`,
        );
        const loss = random.chance(0.5)
          ? injectDataLoss(pc1, (dataIndex) => dataIndex === 0)
          : undefined;

        // Act: 待たずに連続送信し、キューに溜まる経路を通す
        for (; index < messages.length; index++) {
          const at = `${replay(seed)} burst ${index}`;
          if (local.bufferedAmount > 0) coverage.queued++;
          maybeReject(at, LIMIT);
          send(messages[index], at);
          coverage.burst++;
        }
        if (loss) {
          expect(loss.dropped, `${replay(seed)} dropped DATA`).toBeGreaterThan(
            0,
          );
          // Act: 落としたパケットを T3 で再送させる
          const sctp = internalsOf(pc1.sctpTransport!.sctp);
          sctp.timer3Cancel();
          sctp.timer3Expired();
          coverage.retransmitted++;
        }

        // Act: すべて届いて bufferedAmount が 0 になるまで待つ
        await waitUntil(
          () => received.length === sent.length && local.bufferedAmount === 0,
          `${replay(seed)} final drain`,
        );

        // Assert: 受信データは送信した種類・内容と順序どおり一致する
        expect(received).toHaveLength(sent.length);
        for (let i = 0; i < sent.length; i++) {
          const expected = sent[i];
          const actual = received[i];
          const at = `${replay(seed)} message ${i} ${expected.kind}`;
          if (expected.isString) {
            expect(typeof actual, at).toBe("string");
            expect(actual, at).toBe(expected.expectedText);
          } else {
            expect(Buffer.isBuffer(actual), at).toBe(true);
            expect(actual, at).toEqual(expected.expectedBytes);
          }
        }
        // Assert: bufferedAmount は 0、送受信統計は送った量と一致する
        expect(local.bufferedAmount).toBe(0);
        expect(Number.isFinite(local.bufferedAmount)).toBe(true);
        expect(Number.isInteger(local.bufferedAmount)).toBe(true);
        expect(local.messagesSent).toBe(sent.length);
        expect(local.bytesSent).toBe(totalBytes);
        expect(remote.messagesReceived).toBe(sent.length);
        expect(remote.bytesReceived).toBe(totalBytes);
      } finally {
        local.onopen = null;
        local.onerror = null;
        await Promise.allSettled([pc1.close(), pc2.close()]);
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercise all input kinds, empty messages, rejected inputs, limit-sized messages and connecting / steady / queued timings",
    () => {
      // Assert: 既定シードで全入力種別・空メッセージ・全タイミング経路が検査されている
      expect([...coverage.kinds].sort()).toEqual(
        [...SEND_MESSAGE_KINDS].sort(),
      );
      expect(coverage.rejectedType).toBeGreaterThan(0);
      expect(coverage.rejectedSize).toBeGreaterThan(0);
      expect(coverage.boundary).toBeGreaterThan(0);
      expect(coverage.empty).toBeGreaterThan(0);
      expect(coverage.connecting).toBeGreaterThan(0);
      expect(coverage.steady).toBeGreaterThan(0);
      expect(coverage.burst).toBeGreaterThan(0);
      expect(coverage.queued).toBeGreaterThan(0);
      expect(coverage.retransmitted).toBeGreaterThan(0);
      expect(coverage.large).toBeGreaterThan(0);
      expect(coverage.connecting + coverage.steady + coverage.burst).toBe(
        cases.length * steps,
      );
    },
  );
});
