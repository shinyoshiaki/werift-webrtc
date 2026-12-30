import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { RtpHeader } from "../../../src/rtp/rtp";
import { nodeSrtpAes } from "../../../src/srtp/cipher/nodeAes";
import {
  ProtectionProfileAeadAes128Gcm,
  ProtectionProfileAes128CmHmacSha1_80,
} from "../../../src/srtp/const";
import type { SrtpSsrcState } from "../../../src/srtp/context/context";
import { SrtpContext } from "../../../src/srtp/context/srtp";
import { SrtpAuthenticationError } from "../../../src/srtp/error";
import { SRTP_REPLAY_WINDOW_SIZE } from "../../../src/srtp/replay";
import { srtpTestKeys } from "../../utils";
import { nearestIndex, randomArrivals, randomSubmissions } from "./generator";

/**
 * SRTP packet index property (RFC 3711 §3.3.1). A stream loses any run of
 * packets that 16-bit numbers can still tell: up to half a cycle, and in the
 * first cycle any number of them. Judged by the indexes the packets were
 * really protected with, over wraps and late packets:
 * - the receiver accepts every packet, and refuses each one the second time;
 * - forged packets in between change nothing;
 * - its ROC and sequence number are always those of the highest index;
 * - a sender whose own numbers jump the same way protects each packet with
 *   that index too, so it never uses an index (an IV) twice.
 *
 * Second property: a sender is given numbers in any order and any packet is
 * lost. Each side takes the index nearest to its own highest one, so a packet
 * is received exactly when both sides mean the same index (and it is new and
 * within the replay window). Compared with the rule before the fix
 * (`PreviousContext`), nothing is lost unless the sender itself went more than
 * half a cycle ahead in the first cycle. That difference is on purpose, and the
 * fixed scenes below list it: libsrtp counts the same way, and the previous
 * rule used SRTP indexes (IVs) twice.
 *
 * CI runs `WERIFT_RTP_ROLLOVER_SEEDS` (default 80) seeds of
 * `WERIFT_RTP_ROLLOVER_STEPS` (default 60) packets from
 * `WERIFT_RTP_ROLLOVER_SEED` (default 1).
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_RTP_ROLLOVER",
  { seeds: 80, steps: 60 },
);

const SSRC = 0x1234;
const HALF = 0x8000;

/** The rule before the fix: a step of more than half a cycle does not advance. */
class PreviousContext extends SrtpContext {
  override commitPacketIndex(
    sequenceNumber: number,
    rolloverCounter: number,
    s: SrtpSsrcState,
  ) {
    const step =
      rolloverCounter * 0x10000 +
      sequenceNumber -
      (s.rolloverCounter * 0x10000 + s.lastSequenceNumber);
    if (s.rolloverHasProcessed && step > HALF) return;
    super.commitPacketIndex(sequenceNumber, rolloverCounter, s);
  }
}

const createContext = (
  Implementation: typeof SrtpContext,
  profile: keyof typeof srtpTestKeys = ProtectionProfileAes128CmHmacSha1_80,
) => {
  const { masterKey, masterSalt } = srtpTestKeys[profile];
  return new Implementation(masterKey, masterSalt, profile, nodeSrtpAes);
};
const protectNumber = (context: SrtpContext, sequenceNumber: number) =>
  context.encryptRtp(
    Buffer.from(`number ${sequenceNumber}`),
    new RtpHeader({ ssrc: SSRC, payloadType: 96, sequenceNumber }),
  );
const accepts = (context: SrtpContext, wire: Buffer) => {
  try {
    context.decryptRtp(wire);
    return true;
  } catch (error) {
    if (!(error instanceof SrtpAuthenticationError)) throw error;
    return false;
  }
};

const seenInAnyOrder = {
  received: 0,
  "rejected after the sender went far ahead": 0,
  "received only with the fix": 0,
  "received only with the previous rule": 0,
  "a packet far ahead lost": 0,
  "a packet far ahead received": 0,
};
const seen = { jump: 0, "long jump": 0, late: 0, "wrap after a long jump": 0 };

describe(
  "SRTP packet index over jumps and wraps (property)",
  propertyOptions(),
  () => {
    test.each(cases)(
      title("every packet keeps the index it was sent with"),
      ({ seed }) => {
        // Arrange: reference は、送った本当の index を状態に直接入れて暗号化する
        const rng = seededRandom(seed * 47);
        const profile = rng.pick([
          ProtectionProfileAes128CmHmacSha1_80,
          ProtectionProfileAeadAes128Gcm,
        ]);
        const { masterKey, masterSalt } = srtpTestKeys[profile];
        const create = () =>
          new SrtpContext(masterKey, masterSalt, profile, nodeSrtpAes);
        const reference = create();
        const sender = create();
        const receiver = create();
        const protect = (context: SrtpContext, index: number) =>
          context.encryptRtp(
            Buffer.from(`packet ${index}`),
            new RtpHeader({
              ssrc: SSRC,
              payloadType: 96,
              sequenceNumber: index % 0x10000,
            }),
          );
        let highest = -1;
        let longJump = false;

        for (const { index, kind } of randomArrivals(rng, steps)) {
          reference.srtpSSRCStates[SSRC] = {
            ssrc: SSRC,
            rolloverCounter: Math.floor(index / 0x10000),
            lastSequenceNumber: index % 0x10000,
            rolloverHasProcessed: true,
          };
          const wire = protect(reference, index);

          // Act / Assert: 番号が跳ぶ送信側も、本当の index で暗号化する
          expect(protect(sender, index).equals(wire), `send ${index}`).toBe(
            true,
          );

          // Act / Assert: 改ざんした packet は拒否し、状態は変わらない
          if (rng.chance(0.3)) {
            const forged = Buffer.from(wire);
            forged[forged.length - 1] ^= 1;
            const before = structuredClone(receiver.srtpSSRCStates);
            expect(() => receiver.decryptRtp(forged)).toThrow(
              SrtpAuthenticationError,
            );
            expect(receiver.srtpSSRCStates).toEqual(before);
          }

          // Act / Assert: 受信側は受理し、同じ packet の 2 回目は拒否する
          const [plain, header] = receiver.decryptRtp(wire);
          expect(plain.subarray(header.payloadOffset).toString()).toBe(
            `packet ${index}`,
          );
          expect(() => receiver.decryptRtp(wire)).toThrow(
            SrtpAuthenticationError,
          );

          // Assert: 状態は、受理した最大の index
          if (kind === "long jump") longJump = true;
          if (longJump && highest < 0x10000 && index >= 0x10000) {
            seen["wrap after a long jump"]++;
          }
          highest = Math.max(highest, index);
          for (const context of [sender, receiver]) {
            expect(context.srtpSSRCStates[SSRC]).toMatchObject({
              rolloverCounter: Math.floor(highest / 0x10000),
              lastSequenceNumber: highest % 0x10000,
            });
          }
          if (kind !== "next") seen[kind]++;
        }
      },
    );

    test.each(cases)(
      title("numbers in any order are received when both sides mean one index"),
      ({ seed }) => {
        // Arrange: 修正後と修正前の規則で、同じ番号を同じ欠落で送受信する
        const rng = seededRandom(seed * 53);
        const sender = createContext(SrtpContext);
        const receiver = createContext(SrtpContext);
        const previousSender = createContext(PreviousContext);
        const previousReceiver = createContext(PreviousContext);
        let sent: number | undefined;
        let received: number | undefined;
        const accepted = new Set<number>();
        let senderWentFar = false;

        randomSubmissions(rng, steps).forEach(({ sequenceNumber, lost }, i) => {
          const at = `packet ${i} number ${sequenceNumber}`;
          // Act: 送信する
          const wire = protectNumber(sender, sequenceNumber);
          const previousWire = protectNumber(previousSender, sequenceNumber);
          const index = nearestIndex(sent, sequenceNumber);
          const far = sent !== undefined && index - sent > HALF;
          if (far) {
            senderWentFar = true;
            if (lost) seenInAnyOrder["a packet far ahead lost"]++;
            else seenInAnyOrder["a packet far ahead received"]++;
          }
          sent = Math.max(sent ?? 0, index);
          // Assert: 送信側の位置は、最も近い index の最大
          expect(sender.srtpSSRCStates[SSRC], at).toMatchObject({
            rolloverCounter: Math.floor(sent / 0x10000),
            lastSequenceNumber: sent % 0x10000,
          });
          if (lost) return;

          // Act: 受信する
          const now = accepts(receiver, wire);
          const before = accepts(previousReceiver, previousWire);

          // Assert: 両側が同じ index とみなす、新しい packet だけを受理する
          const fresh =
            !accepted.has(index) &&
            (received === undefined ||
              index > received - SRTP_REPLAY_WINDOW_SIZE);
          expect(now, at).toBe(
            fresh && nearestIndex(received, sequenceNumber) === index,
          );
          if (now) {
            accepted.add(index);
            received = Math.max(received ?? 0, index);
            seenInAnyOrder.received++;
          } else if (senderWentFar && fresh) {
            seenInAnyOrder["rejected after the sender went far ahead"]++;
          }
          // Assert: 修正前だけが受理するのは、送信側が半周を超えて進んだ後だけ
          if (now && !before) seenInAnyOrder["received only with the fix"]++;
          if (before && !now) {
            expect(senderWentFar, at).toBe(true);
            seenInAnyOrder["received only with the previous rule"]++;
          }
        });
      },
    );

    test.each([
      { name: "65535 after a start at 0", start: 0, stray: 65535 },
      { name: "one number far ahead", start: 1000, stray: 40000 },
    ])(
      "$name: who receives the numbers that continue from the start",
      ({ start, stray }) => {
        // Arrange: stray が届く場合と失われる場合を、規則の組み合わせごとに送る
        const run = (
          Sender: typeof SrtpContext,
          Receiver: typeof SrtpContext,
          strayLost: boolean,
        ) => {
          const sender = createContext(Sender);
          const receiver = createContext(Receiver);
          accepts(receiver, protectNumber(sender, start));
          const strayWire = protectNumber(sender, stray);
          if (!strayLost) accepts(receiver, strayWire);
          const results = Array.from({ length: 20 }, (_, i) =>
            accepts(receiver, protectNumber(sender, start + 1 + i)),
          );
          expect(new Set(results).size).toBe(1);
          return results[0];
        };

        // Act
        const both = (S: typeof SrtpContext, R: typeof SrtpContext) => ({
          strayReceived: run(S, R, false),
          strayLost: run(S, R, true),
        });

        // Assert: 修正後の送信側は stray が届けば受信でき、失われると拒否される (libsrtp と同じ)
        expect(both(SrtpContext, SrtpContext)).toEqual({
          strayReceived: true,
          strayLost: false,
        });
        // Assert: 修正前の送信側は逆で、stray が届いた受信側は新旧とも拒否する
        for (const Receiver of [SrtpContext, PreviousContext]) {
          expect(both(PreviousContext, Receiver)).toEqual({
            strayReceived: false,
            strayLost: true,
          });
        }
        // Assert: 修正前の受信側は、修正後の送信側の続きを受信できない
        expect(both(SrtpContext, PreviousContext)).toEqual({
          strayReceived: false,
          strayLost: false,
        });
      },
    );

    test("a sender never uses an index twice after one number far ahead", () => {
      // Arrange: 0 の直後に 65535 を送ってから、1 周する
      const numbers = [
        0,
        65535,
        ...Array.from({ length: 65535 }, (_, i) => i + 1),
      ];
      const indexes = (Sender: typeof SrtpContext) => {
        const sender = createContext(Sender);
        return numbers.map(
          (n) => sender.planRtpProtection(SSRC, n) * 0x10000 + n,
        );
      };

      // Act / Assert: 修正後は重複がなく、修正前は 65535 の index (IV) を 2 回使う
      expect(new Set(indexes(SrtpContext)).size).toBe(numbers.length);
      expect(new Set(indexes(PreviousContext)).size).toBe(numbers.length - 1);
    });

    test.skipIf(seedSelected)("the seeds reach every case", () => {
      // Assert: 任意の順の送信でも、受理・拒否・新旧の差がすべて起きている
      for (const [name, times] of Object.entries(seenInAnyOrder)) {
        expect(times, name).toBeGreaterThan(3);
      }
      // Assert: 半周を超える跳びと、その後の折り返しも起きている
      for (const [name, times] of Object.entries(seen)) {
        expect(times, name).toBeGreaterThan(3);
      }
    });
  },
);
