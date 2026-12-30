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
import { SrtpContext } from "../../../src/srtp/context/srtp";
import { SrtpAuthenticationError } from "../../../src/srtp/error";
import { srtpTestKeys } from "../../utils";
import { randomArrivals } from "./generator";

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
 * CI runs `WERIFT_RTP_ROLLOVER_SEEDS` (default 40) seeds of
 * `WERIFT_RTP_ROLLOVER_STEPS` (default 60) packets from
 * `WERIFT_RTP_ROLLOVER_SEED` (default 1).
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_RTP_ROLLOVER",
  { seeds: 40, steps: 60 },
);

const SSRC = 0x1234;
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

    test.skipIf(seedSelected)("the seeds reach every case", () => {
      // Assert: 半周を超える跳びと、その後の折り返しも起きている
      for (const [name, times] of Object.entries(seen)) {
        expect(times, name).toBeGreaterThan(3);
      }
    });
  },
);
