import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import type { CandidatePair } from "../../../../ice/src";
import type { IceDatagramContext } from "../../../../ice/src/internal/datagram";
import { isMedia } from "../../../src/imports/rtp";
import {
  admitIceMedia,
  type MediaAdmission,
  type MediaAdmissionState,
} from "../../../src/transport/dtls-media-admission";

/**
 * Property of `admitIceMedia`, the receive decision of
 * `RTCDtlsTransport.onIceDatagram` (issue 927, RFC 8445 section 9), over
 * random sequences of ICE datagrams (media / DTLS / SCTP-in-DTLS / STUN,
 * authenticated or not, from the previous selected pair or not, of the live
 * generation or not, matching the selected pair or not), new associations
 * (`beginNewAssociation`) and ICE restarts. Each decision and the replaced-pair
 * flag must equal the reference model below, which keeps the order of develop
 * (the flag is cleared by every authenticated datagram before the media check).
 *
 * CI runs `WERIFT_MEDIA_ADMISSION_SEEDS` (default 100) seeds from
 * `WERIFT_MEDIA_ADMISSION_SEED` (default 1), `WERIFT_MEDIA_ADMISSION_STEPS`
 * (default 60) operations each. A failing title prints the replay environment.
 */

/** develop の `onIceDatagram` の判定順をそのまま写した参照モデル。 */
function developReference(
  ctx: IceDatagramContext,
  state: MediaAdmissionState,
): MediaAdmission {
  let flag = state.previousPairOfReplacedAssociation;
  if (ctx.authenticated) flag = false;
  const result = (admitted: boolean) => ({
    previousPairOfReplacedAssociation: flag,
    admitted,
  });
  if (ctx.generation !== state.liveIceGeneration) return result(false);
  if (ctx.fromPreviousSelectedPair) {
    if (flag) return result(false);
  } else {
    if (!ctx.authenticated || !ctx.pair) return result(false);
    if (ctx.protocol !== ctx.pair.protocol) return result(false);
    const remote = ctx.pair.remoteAddr;
    if (ctx.source[0] !== remote[0] || ctx.source[1] !== remote[1]) {
      return result(false);
    }
  }
  if (!isMedia(ctx.bytes)) return result(false);
  return result(true);
}

const kinds = ["rtp", "rtcp", "dtls", "stun", "other"] as const;
type Kind = (typeof kinds)[number];

function bytesOf(random: SeededRandom, kind: Kind) {
  const bytes = Buffer.alloc(random.int(12, 40));
  switch (kind) {
    case "rtp":
      bytes[0] = 0x80;
      bytes[1] = random.pick([0, 96, 111, 127]);
      break;
    case "rtcp":
      bytes[0] = 0x80;
      bytes[1] = random.int(192, 224);
      break;
    case "dtls":
      // DTLS (SCTP DATA も DTLS application_data で運ばれる)
      bytes[0] = random.int(20, 64);
      break;
    case "stun":
      bytes[0] = random.int(0, 4);
      break;
    case "other":
      bytes[0] = random.pick([4, 19, 64, 79, 128 + 64, 255]);
      break;
  }
  return bytes;
}

const protocolA = { name: "a" };
const protocolB = { name: "b" };
const selectedPair = {
  protocol: protocolA,
  remoteAddr: ["192.0.2.1", 5000],
} as unknown as CandidatePair;

function datagramOf(
  random: SeededRandom,
  kind: Kind,
  liveIceGeneration: number,
): IceDatagramContext {
  const fromPreviousSelectedPair = random.chance(0.3);
  return {
    bytes: bytesOf(random, kind),
    source: random.chance(0.8)
      ? ["192.0.2.1", 5000]
      : random.pick([
          ["192.0.2.1", 5001],
          ["192.0.2.2", 5000],
        ] as [string, number][]),
    protocol: random.chance(0.85) ? protocolA : protocolB,
    pair: random.chance(0.85) ? selectedPair : undefined,
    generation: random.chance(0.8)
      ? liveIceGeneration
      : liveIceGeneration - random.int(1, 3),
    authenticated: fromPreviousSelectedPair
      ? random.chance(0.2)
      : random.chance(0.75),
    fromPreviousSelectedPair: fromPreviousSelectedPair || undefined,
  } as unknown as IceDatagramContext;
}

describe(
  "the media admission of an ICE datagram (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_MEDIA_ADMISSION",
      { seeds: 100, steps: 60 },
    );
    const coverage = new Map<string, number>();
    const count = (key: string) =>
      coverage.set(key, (coverage.get(key) ?? 0) + 1);

    test.each(cases)(
      title(
        "the decision and the replaced-pair flag match the develop order for every datagram sequence",
      ),
      ({ seed }) => {
        const random = seededRandom(seed);
        // Arrange: transport の状態 (ICE 世代と置き換えた association の旗)
        const state: MediaAdmissionState = {
          liveIceGeneration: 1,
          previousPairOfReplacedAssociation: random.chance(0.5),
        };
        const history: string[] = [];
        for (let step = 0; step < steps; step++) {
          const operation = random.pick([
            "datagram",
            "datagram",
            "datagram",
            "datagram",
            "beginNewAssociation",
            "restart",
          ] as const);
          if (operation === "beginNewAssociation") {
            // Act: handover で新しい association を始める
            state.previousPairOfReplacedAssociation = true;
            history.push(operation);
            continue;
          }
          if (operation === "restart") {
            // Act: ICE restart で世代を進める
            state.liveIceGeneration++;
            history.push(operation);
            continue;
          }
          const kind = random.pick(kinds);
          const ctx = datagramOf(random, kind, state.liveIceGeneration);

          // Act: datagram を判定する
          const actual = admitIceMedia(ctx, state);
          const expected = developReference(ctx, state);

          // Assert: 判定 (計上・配送へ進むか) と旗の更新が develop の順序と一致する
          history.push(
            JSON.stringify({
              kind,
              authenticated: ctx.authenticated,
              fromPreviousSelectedPair: !!ctx.fromPreviousSelectedPair,
              generation: ctx.generation,
              state,
            }),
          );
          expect(actual, history.slice(-8).join("\n")).toEqual(expected);
          if (
            state.previousPairOfReplacedAssociation &&
            !actual.previousPairOfReplacedAssociation
          ) {
            count(`cleared by ${kind}`);
          }
          count(`${kind}:${actual.admitted}`);
          if (ctx.fromPreviousSelectedPair && isMedia(ctx.bytes)) {
            count(
              `previous pair media:${state.previousPairOfReplacedAssociation}:${actual.admitted}`,
            );
          }
          state.previousPairOfReplacedAssociation =
            actual.previousPairOfReplacedAssociation;
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered admitted media, rejected datagrams and a flag cleared by DTLS",
      () => {
        // Assert: media の受理・各種 datagram の拒否・DTLS による旗の解除が出た
        for (const key of [
          "rtp:true",
          "rtcp:true",
          "rtp:false",
          "dtls:false",
          "stun:false",
          "cleared by dtls",
          "cleared by rtp",
          "previous pair media:true:false",
          "previous pair media:false:true",
        ]) {
          expect(coverage.get(key), key).toBeGreaterThan(0);
        }
        for (const kind of ["dtls", "stun", "other"]) {
          expect(coverage.get(`${kind}:true`), kind).toBeUndefined();
        }
      },
    );
  },
);

describe("the media admission of an ICE datagram (scenes)", () => {
  test("after a handover, DTLS from the authenticated selected pair lets the new peer's media in on the previous selected pair", () => {
    // Arrange: handover 直後 (旗が立っている) で ICE 世代 2
    const state: MediaAdmissionState = {
      liveIceGeneration: 2,
      previousPairOfReplacedAssociation: true,
    };
    const dtls = {
      bytes: Buffer.from([23, 0xfe, 0xfd]),
      source: ["192.0.2.1", 5000],
      protocol: protocolA,
      pair: selectedPair,
      generation: 2,
      authenticated: true,
    } as unknown as IceDatagramContext;
    const rtp = {
      bytes: Buffer.from([0x80, 111, 0, 1, 0, 0, 0, 0, 0, 0, 9, 39]),
      source: ["192.0.2.1", 5000],
      protocol: protocolA,
      generation: 2,
      authenticated: false,
      fromPreviousSelectedPair: true,
    } as unknown as IceDatagramContext;

    // Act: 新しい相手の DTLS が現 pair で届き、続けて直前の selected pair で RTP が届く
    const afterDtls = admitIceMedia(dtls, state);
    const afterRtp = admitIceMedia(rtp, {
      ...state,
      previousPairOfReplacedAssociation:
        afterDtls.previousPairOfReplacedAssociation,
    });

    // Assert: DTLS は media として受理されないが旗を下ろし、RTP は受理される
    expect(afterDtls).toEqual({
      previousPairOfReplacedAssociation: false,
      admitted: false,
    });
    expect(afterRtp).toEqual({
      previousPairOfReplacedAssociation: false,
      admitted: true,
    });
  });

  test("without a datagram on a current pair, media on the previous selected pair stays dropped after a handover", () => {
    // Arrange: handover 直後 (旗が立っている)
    const state: MediaAdmissionState = {
      liveIceGeneration: 1,
      previousPairOfReplacedAssociation: true,
    };
    const rtp = {
      bytes: Buffer.from([0x80, 111, 0, 1, 0, 0, 0, 0, 0, 0, 9, 39]),
      source: ["192.0.2.1", 5000],
      protocol: protocolA,
      generation: 1,
      authenticated: false,
      fromPreviousSelectedPair: true,
    } as unknown as IceDatagramContext;

    // Act: 旧相手の RTP が直前の selected pair で届く
    const decision = admitIceMedia(rtp, state);

    // Assert: 受理されず、旗も立ったまま
    expect(decision).toEqual({
      previousPairOfReplacedAssociation: true,
      admitted: false,
    });
  });
});
