import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RtcpRrPacket } from "../../../src/rtcp/rr";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
} from "../../../src/srtp/const";
import { SrtcpContext } from "../../../src/srtp/context/srtcp";
import { SrtpContext } from "../../../src/srtp/context/srtp";
import { SrtpAuthenticationError } from "../../../src/srtp/error";
import { SrtpReplayWindow } from "../../../src/srtp/replay";
import { srtpTestKeys } from "../../utils";
import {
  createDeliveries,
  nextSequenceNumber,
  randomRtp,
  randomStreamStart,
  SSRCS,
} from "./generator";
import * as oracle from "./oracle";

/**
 * SRTP / SRTCP property: the contexts built on separate plan / cipher / commit
 * steps behave as the implementation before that split (`oracle.ts`). For
 * random packets (CSRC, header extensions, padding, empty payloads) around the
 * sequence number wrap and the last ROC, delivered with loss, duplicates,
 * reordering and damage:
 * - every protected packet, decrypted packet, error (type and message) and the
 *   state after each call are the same;
 * - when the steps of several packets interleave, as in the native library, an
 *   index is accepted at most once and the state is that of the commits in
 *   their order;
 * - an SSRC whose SRTCP index is used up is refused and keeps its state (the
 *   previous implementation wrapped and reused the IVs);
 * - the replay window accepts and rejects the same indexes for any size.
 *
 * CI runs `WERIFT_RTP_SRTP_SEEDS` (default 24) seeds of `WERIFT_RTP_SRTP_STEPS`
 * (default 150) packets from `WERIFT_RTP_SRTP_SEED` (default 1).
 */
const { cases, steps, title, seedSelected } = propertySeeds("WERIFT_RTP_SRTP", {
  seeds: 24,
  steps: 150,
});

const profiles = [
  { name: "AES-CM", profile: ProtectionProfileAes128CmHmacSha1_80 },
  { name: "AES-GCM", profile: ProtectionProfileAeadAes128Gcm },
] as const;
const profileCases = cases.flatMap(({ seed }) =>
  profiles.map((p) => ({ seed, ...p })),
);

/** The result or the error of a call, in a form that compares both sides. */
function outcome<T>(call: () => T) {
  try {
    return { value: call() };
  } catch (error) {
    const { name, message } = error as Error;
    const isAuthenticationError = error instanceof SrtpAuthenticationError;
    return { error: { name, message, isAuthenticationError } };
  }
}

/** How often the seeds took each path: an oracle that never fires proves nothing. */
const seen = {
  accepted: 0,
  rejected: 0,
  replayed: 0,
  rolledOver: 0,
  exhausted: 0,
  srtcpExhausted: 0,
  raced: 0,
};

const count = (result: ReturnType<typeof outcome>) => {
  if (!("error" in result)) seen.accepted++;
  else if (result.error?.name === "SrtpReplayError") seen.replayed++;
  else if (result.error?.message.includes("rollover")) seen.exhausted++;
  else seen.rejected++;
};

/** Random packets of both SSRCs protected by `sender`, and the start states. */
function arrangeStream(
  rng: ReturnType<typeof seededRandom>,
  contexts: { srtpSSRCStates: SrtpContext["srtpSSRCStates"] }[],
) {
  const next = new Map<number, number>();
  for (const ssrc of SSRCS) {
    const start = randomStreamStart(rng, ssrc);
    next.set(ssrc, start.sequenceNumber);
    for (const context of start.state ? contexts : []) {
      context.srtpSSRCStates[ssrc] = { ...start.state! };
    }
  }
  return () => {
    const ssrc = rng.pick(SSRCS);
    const sequenceNumber = nextSequenceNumber(rng, next.get(ssrc)!);
    next.set(ssrc, sequenceNumber);
    return randomRtp(rng, ssrc, sequenceNumber);
  };
}

describe(
  "SRTP contexts against the previous implementation (property)",
  propertyOptions(),
  () => {
    test.each(profileCases)(
      title("SRTP $name gives the same packets, errors and state"),
      ({ seed, profile }) => {
        // Arrange: 送信側と受信側を、新旧それぞれ同じ状態から始める
        const rng = seededRandom(seed * 31 + profile);
        const { masterKey, masterSalt } = srtpTestKeys[profile];
        const args = [masterKey, masterSalt, profile, nodeSrtpAes] as const;
        const now = {
          sender: new SrtpContext(...args),
          receiver: new SrtpContext(...args),
        };
        const before = {
          sender: new oracle.SrtpContext(...args),
          receiver: new oracle.SrtpContext(...args),
        };
        const nextPacket = arrangeStream(rng, [
          now.sender,
          now.receiver,
          before.sender,
          before.receiver,
        ]);

        // Act / Assert: 送信のバイト列・error・状態が一致する
        const packets: Buffer[] = [];
        for (let i = 0; i < steps; i++) {
          const { createHeader, payload } = nextPacket();
          const actual = outcome(() =>
            now.sender.encryptRtp(payload, createHeader()),
          );
          expect(actual).toEqual(
            outcome(() => before.sender.encryptRtp(payload, createHeader())),
          );
          expect(now.sender.srtpSSRCStates).toEqual(
            before.sender.srtpSSRCStates,
          );
          if (actual.value) packets.push(actual.value);
          else count(actual);
        }

        // Act / Assert: 受信の本文・ヘッダ・error・状態が、1 件ごとに一致する
        for (const packet of createDeliveries(rng, packets)) {
          const actual = outcome(() => now.receiver.decryptRtp(packet));
          expect(actual).toEqual(
            outcome(() => before.receiver.decryptRtp(packet)),
          );
          expect(now.receiver.srtpSSRCStates).toEqual(
            before.receiver.srtpSSRCStates,
          );
          expect(Object.keys(now.receiver.rtpReplayWindows)).toEqual(
            Object.keys(before.receiver.rtpReplayWindows),
          );
          count(actual);
        }
        seen.rolledOver += Object.values(now.receiver.srtpSSRCStates).filter(
          (s) => s.rolloverCounter === 1,
        ).length;
      },
    );

    test.each(profileCases)(
      title("SRTCP $name gives the same packets, errors and state"),
      ({ seed, profile }) => {
        // Arrange: index を使い切る手前からも始める
        const rng = seededRandom(seed * 37 + profile);
        const { masterKey, masterSalt } = srtpTestKeys[profile];
        const args = [masterKey, masterSalt, profile, nodeSrtpAes] as const;
        const now = new SrtcpContext(...args);
        const before = new oracle.SrtcpContext(...args);
        const receiver = new SrtcpContext(...args);
        const receiverBefore = new oracle.SrtcpContext(...args);
        for (const ssrc of SSRCS) {
          const srtcpIndex = rng.pick([0, 0xffff, 0x7ffffff0]);
          now.srtcpSSRCStates[ssrc] = { ssrc, srtcpIndex };
          before.srtcpSSRCStates[ssrc] = { ssrc, srtcpIndex };
        }

        // Act / Assert: 送信
        const packets: Buffer[] = [];
        const used = new Set<string>();
        for (let i = 0; i < steps; i++) {
          const report = new RtcpRrPacket({
            ssrc: rng.pick(SSRCS),
            reports: [],
          });
          const body = Buffer.alloc(rng.pick([0, 4, 40]), i);
          const packet = Buffer.concat([report.serialize(), body]);
          const input = rng.chance(0.05)
            ? packet.subarray(0, rng.int(0, 8))
            : packet;
          const ssrc = input.length < 8 ? undefined : input.readUInt32BE(4);
          const exhausted =
            ssrc !== undefined && now.index(ssrc) === 0x7fffffff;
          const actual = outcome(() => now.encryptRTCP(input));
          if (exhausted) {
            // 旧実装は 0 に戻るので比べない。拒否し、状態は進まない
            expect(actual.error?.name).toBe("SrtcpIndexOverflowError");
            expect(now.srtcpSSRCStates).toEqual(before.srtcpSSRCStates);
            seen.srtcpExhausted++;
            continue;
          }
          expect(actual).toEqual(outcome(() => before.encryptRTCP(input)));
          expect(now.srtcpSSRCStates).toEqual(before.srtcpSSRCStates);
          if (actual.value && ssrc !== undefined) {
            packets.push(actual.value);
            // IV を決める SSRC と index の組は、2 度使われない
            const key = `${ssrc}:${now.index(ssrc)}`;
            expect(used.has(key)).toBe(false);
            used.add(key);
          }
        }

        // Act / Assert: 受信
        for (const packet of createDeliveries(rng, packets)) {
          const actual = outcome(() => receiver.decryptRTCP(packet));
          expect(actual).toEqual(
            outcome(() => receiverBefore.decryptRTCP(packet)),
          );
          expect(Object.keys(receiver.rtcpReplayWindows)).toEqual(
            Object.keys(receiverBefore.rtcpReplayWindows),
          );
          count(actual);
        }
      },
    );

    test.each(cases)(
      title("interleaved plans accept each index at most once"),
      ({ seed }) => {
        // Arrange: 正しい packet を、重複と順序の入れ替わりを混ぜて受信する
        const rng = seededRandom(seed * 41);
        const profile = rng.pick(profiles).profile;
        const { masterKey, masterSalt } = srtpTestKeys[profile];
        const args = [masterKey, masterSalt, profile, nodeSrtpAes] as const;
        const sender = new SrtpContext(...args);
        const receiver = new SrtpContext(...args);
        const sequential = new oracle.SrtpContext(...args);
        const nextPacket = arrangeStream(rng, [sender, receiver, sequential]);
        const packets = Array.from({ length: steps }, () => {
          const { createHeader, payload } = nextPacket();
          const result = outcome(() =>
            sender.encryptRtp(payload, createHeader()),
          );
          return result.value ?? Buffer.alloc(0);
        }).filter((packet) => packet.length > 0);
        type Planned = ReturnType<SrtpContext["planRtpUnprotection"]> & {
          packet: Buffer;
        };
        const pending: Planned[] = [];
        const accepted = new Set<string>();
        const commitOne = () => {
          const [plan] = pending.splice(rng.int(0, pending.length), 1);
          if (!plan) return;
          const { ssrc } = plan.header;
          const key = `${ssrc}:${plan.index}`;
          // Act: 計画と確定の間に、ほかの packet の計画と確定が入る
          const result = outcome(() =>
            receiver.commitRtpUnprotection(ssrc, plan.index),
          );
          // Assert: 同じ index は 1 回しか受理されない
          if ("error" in result) {
            expect(result.error?.name).toBe("SrtpReplayError");
            seen.raced++;
            return;
          }
          expect(accepted.has(key)).toBe(false);
          accepted.add(key);
          // 同じ順で 1 件ずつ処理した旧実装の window と ROC に、同じ index を入れる
          const s = sequential.getSrtpSsrcState(ssrc);
          sequential.commitPacketIndex(
            plan.index % 0x10000,
            Math.floor(plan.index / 0x10000),
            s,
          );
        };
        for (const packet of createDeliveries(rng, packets)) {
          const plan = outcome(() => receiver.planRtpUnprotection(packet));
          if (plan.value) pending.push({ ...plan.value, packet });
          while (pending.length > 0 && rng.chance(0.6)) commitOne();
        }
        while (pending.length > 0) commitOne();
        // Assert: 状態は、確定した順だけで決まる
        expect(receiver.srtpSSRCStates).toEqual(sequential.srtpSSRCStates);
      },
    );

    test.each(cases)(
      title("the replay window agrees for any size"),
      ({ seed }) => {
        // Arrange
        const rng = seededRandom(seed * 43);
        const size = rng.pick([1, 31, 32, 33, 64, 100, 1024]);
        const now = new SrtpReplayWindow(size);
        const before = new oracle.SrtpReplayWindow(size);
        let highest = rng.pick([0, 5, 65530, 2 ** 48 - 5000]);
        const compare = (at: number) => {
          if (at >= 0 && now.check(at) !== before.check(at)) {
            expect.fail(`index ${at} differs (size ${size})`);
          }
        };
        for (let i = 0; i < steps; i++) {
          const index = Math.max(
            0,
            highest + rng.pick([1, rng.int(-size - 3, 40), size, 3 * size + 7]),
          );
          // Act: check の結果によらず受理させ、範囲外の accept も比べる
          now.accept(index);
          before.accept(index);
          highest = Math.max(highest, index);
          // Assert: window の端と、ランダムな位置で一致する
          const edges = [-1, 0, 1, size - 1, size, size + 1];
          const random = Array.from({ length: 20 }, () =>
            rng.int(0, size + 40),
          );
          for (const back of [...edges, ...random]) compare(highest - back);
        }
        // Assert: 最後に、window の内外のすべての index で一致する
        for (let back = -1; back <= size + 40; back++) compare(highest - back);
        expect(now.size).toBe(size);
      },
    );

    test.skipIf(seedSelected)("the seeds reach every outcome", () => {
      // Assert: 受理・認証失敗・再送・ROC の繰り上がりと枯渇・競合が、すべて起きている
      for (const [name, times] of Object.entries(seen)) {
        expect(times, name).toBeGreaterThan(10);
      }
    });
  },
);
