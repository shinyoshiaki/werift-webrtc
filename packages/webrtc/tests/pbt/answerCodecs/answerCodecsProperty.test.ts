import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { isCodecCompatible } from "../../../src/media/codecCompatibility";
import type { RTCRtpCodecParameters } from "../../../src/media/parameters";
import { resolveAnswerCodecs } from "../../../src/negotiation/answerCodecs";
import { drawAnswerCodecsInput } from "./generator";

/**
 * `resolveAnswerCodecs()` for any configuration, offer, track source,
 * direction and remote answer a seed draws (video or audio, directions,
 * same-MIME H264 formats with different profile / packetization mode, RTX,
 * RED, FEC, payload types reassigned in the answer):
 * - send codecs are a subset of the answer in the answer's order;
 * - the send media primaries are exactly the answer's media primaries that
 *   have a sendable configured codec compatible with them (and with the
 *   track source, when one is fixed), in the answer's order;
 * - the first non-RTX send codec is the first such primary, or a permitted
 *   RED before it; send RTX points at a send primary, send RED references
 *   send primaries and a configured RED for the same primaries, and FEC is
 *   never sent;
 * - receive media primaries are compatible with an offered format;
 * - an answer is rejected exactly per the TSDoc acceptance rules (no common
 *   MIME, nothing to send with a fixed source and a sending direction,
 *   nothing to send and nothing to receive).
 *
 * CI runs `WERIFT_ANSWER_CODECS_SEEDS` (default 30) seeds from
 * `WERIFT_ANSWER_CODECS_SEED` (default 1), `WERIFT_ANSWER_CODECS_STEPS`
 * (default 30) scenarios each. Pure, so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_ANSWER_CODECS",
  { seeds: 30, steps: 30 },
);

const AUXILIARY = new Set(["rtx", "red"]);
const FEC = new Set(["ulpfec", "flexfec", "flexfec-03"]);

const codecName = (codec: RTCRtpCodecParameters) => codec.name.toLowerCase();
const isFec = (codec: RTCRtpCodecParameters) => FEC.has(codecName(codec));
const isAuxiliary = (codec: RTCRtpCodecParameters) =>
  AUXILIARY.has(codecName(codec));
const isMediaPrimary = (codec: RTCRtpCodecParameters) =>
  !isAuxiliary(codec) && !isFec(codec);
const isRtx = (codec: RTCRtpCodecParameters) => codecName(codec) === "rtx";
const isRed = (codec: RTCRtpCodecParameters) => codecName(codec) === "red";
const mimeType = (codec: RTCRtpCodecParameters) => codec.mimeType.toLowerCase();
const canSend = (codec: RTCRtpCodecParameters) =>
  codec.direction !== "recvonly" && codec.direction !== "inactive";

const aptOf = (codec: RTCRtpCodecParameters) => {
  const match = /(?:^|;)\s*apt=(\d+)/.exec(codec.parameters ?? "");
  return match ? Number(match[1]) : undefined;
};

const redReferences = (codec: RTCRtpCodecParameters) =>
  (codec.parameters ?? "")
    .split("/")
    .map((value) => value.trim())
    .filter((value) => value !== "")
    .map(Number)
    .filter((value) => !Number.isNaN(value));

const exercised = {
  rejectedNoMime: 0,
  rejectedSource: 0,
  rejectedEmpty: 0,
  accepted: 0,
  acceptedEmptySend: 0,
  acceptedEmptyReceive: 0,
  recvonlyFirst: 0,
  multipleCompatibleFormats: 0,
  withRed: 0,
  withRtx: 0,
  withFec: 0,
  sentRed: 0,
  sentRtx: 0,
  sentFec: 0,
};

describe("answer codecs property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "送信は answer の送信可能な primary と補助 codec を answer 順に選び、受信は offer の互換形式に留まり、受け入れ判定は規則どおり",
    ),
    ({ seed }) => {
      const rng = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange
        const input = drawAnswerCodecsInput(rng);
        const localPrimaries = [...input.configured, ...input.offered].filter(
          isMediaPrimary,
        );
        const localMimeTypes = new Set(localPrimaries.map(mimeType));
        const answerPrimaries = input.remoteCodecs.filter(isMediaPrimary);
        const commonMime = answerPrimaries.some((codec) =>
          localMimeTypes.has(mimeType(codec)),
        );
        const sendableConfigured = input.configured.filter(canSend);
        const expectedSendPrimaries = input.remoteCodecs.filter((remote) => {
          if (!isMediaPrimary(remote)) return false;
          return sendableConfigured.some((configured) => {
            if (!isCodecCompatible(remote, configured)) return false;
            if (input.source == undefined) return true;
            return (
              input.source.some((source) =>
                isCodecCompatible(source, configured),
              ) &&
              input.source.some((source) => isCodecCompatible(source, remote))
            );
          });
        });
        const offeredPrimaries = input.offered.filter(isMediaPrimary);
        const hasReceivePrimary =
          offeredPrimaries.length > 0 &&
          answerPrimaries.some((remote) =>
            offeredPrimaries.some((offered) =>
              isCodecCompatible(remote, offered),
            ),
          );
        const directionSends =
          input.direction === "sendrecv" || input.direction === "sendonly";
        const expectedError = !commonMime
          ? "no-mime"
          : expectedSendPrimaries.length === 0 &&
              input.source != undefined &&
              directionSends
            ? "source"
            : expectedSendPrimaries.length === 0 && !hasReceivePrimary
              ? "empty"
              : "accepted";

        // Act
        let result: ReturnType<typeof resolveAnswerCodecs> | undefined;
        let error: { name: string; message: string } | undefined;
        try {
          result = resolveAnswerCodecs({
            kind: input.kind,
            offered: input.offered,
            configured: input.configured,
            source: input.source,
            remoteCodecs: input.remoteCodecs,
            direction: input.direction,
          });
        } catch (caught) {
          error = caught as { name: string; message: string };
        }

        // Assert: 拒否は TSDoc の受け入れ規則 1〜3 の順に、そのエラーになる
        if (expectedError === "no-mime") {
          exercised.rejectedNoMime++;
          expect(error?.name).toBe("InvalidAccessError");
          expect(error?.message).toBe(
            `No supported ${input.kind} codec in answer`,
          );
          continue;
        }
        if (expectedError === "source") {
          exercised.rejectedSource++;
          expect(error?.name).toBe("NotSupportedError");
          expect(error?.message).toBe(
            `No ${input.kind} codec of the answer can be sent from the track source.`,
          );
          continue;
        }
        if (expectedError === "empty") {
          exercised.rejectedEmpty++;
          expect(error?.name).toBe("InvalidAccessError");
          expect(error?.message).toBe("No supported codec in answer");
          continue;
        }
        expect(error).toBeUndefined();
        if (!result) throw new Error("resolveAnswerCodecs returned nothing");
        exercised.accepted++;
        if (result.send.length === 0) exercised.acceptedEmptySend++;
        if (result.receive.length === 0) exercised.acceptedEmptyReceive++;

        const answerIndex = new Map(
          input.remoteCodecs.map((codec, index) => [codec.payloadType, index]),
        );
        const answerByPt = new Map(
          input.remoteCodecs.map((codec) => [codec.payloadType, codec]),
        );
        const answerIndexes = (codecs: RTCRtpCodecParameters[]) => {
          for (const codec of codecs) {
            const index = answerIndex.get(codec.payloadType);
            expect(
              index,
              `PT ${codec.payloadType} is not in the answer`,
            ).toBeDefined();
            const answerCodec = answerByPt.get(codec.payloadType)!;
            expect(mimeType(codec)).toBe(mimeType(answerCodec));
            expect(codec.clockRate).toBe(answerCodec.clockRate);
            expect(codec.parameters).toBe(answerCodec.parameters);
          }
          const indexes = codecs.map(
            (codec) => answerIndex.get(codec.payloadType)!,
          );
          expect(new Set(indexes).size).toBe(indexes.length);
          expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
          return indexes;
        };

        // Assert (a): 送信集合は answer の部分集合で、answer の順に並ぶ
        const sendIndexes = answerIndexes(result.send);
        if (result.send.length === 0) {
          expect(sendIndexes).toEqual([]);
        }

        // Assert (b): 送信 media primary は、送信可能な構成 codec と互換で、
        // source があれば source とも互換な、answer の media primary とちょうど一致する
        const sendPrimaries = result.send.filter(isMediaPrimary);
        expect(sendPrimaries.map((codec) => codec.payloadType)).toEqual(
          expectedSendPrimaries.map((codec) => codec.payloadType),
        );
        const sendPrimaryPayloadTypes = new Set(
          sendPrimaries.map((codec) => codec.payloadType),
        );
        for (const codec of sendPrimaries) {
          const compatibleConfigured = sendableConfigured.filter((configured) =>
            isCodecCompatible(codec, configured),
          );
          expect(
            compatibleConfigured.length,
            `${input.kind} ${codec.mimeType} (${codec.parameters ?? ""}) has no sendable configured format`,
          ).toBeGreaterThan(0);
          if (input.source != undefined) {
            expect(
              input.source.some((source) => isCodecCompatible(source, codec)),
            ).toBe(true);
            expect(
              compatibleConfigured.some((configured) =>
                input.source!.some((source) =>
                  isCodecCompatible(source, configured),
                ),
              ),
            ).toBe(true);
          }
        }

        // Assert (c): 送信集合の先頭の非 RTX は、送信可能な answer の最初の primary、
        // またはそれより前にある許可済み RED である
        if (expectedSendPrimaries.length > 0) {
          const firstNonRtx = result.send.find((codec) => !isRtx(codec));
          expect(firstNonRtx).toBeDefined();
          if (firstNonRtx && isMediaPrimary(firstNonRtx)) {
            expect(firstNonRtx.payloadType).toBe(
              expectedSendPrimaries[0].payloadType,
            );
          } else if (firstNonRtx) {
            expect(isRed(firstNonRtx)).toBe(true);
            const firstPrimaryIndex = answerIndex.get(
              expectedSendPrimaries[0].payloadType,
            )!;
            const redIndex = answerIndex.get(firstNonRtx.payloadType)!;
            expect(redIndex).toBeLessThan(firstPrimaryIndex);
          }
        }

        // Assert (d): 送信 RTX の apt は送信 primary を指し、送信 RED の参照は
        // 送信 primary で、同じ参照関係の RED が構成にある
        for (const codec of result.send) {
          if (isRtx(codec)) {
            const apt = aptOf(codec);
            expect(
              apt != undefined && sendPrimaryPayloadTypes.has(apt),
              `send RTX apt ${apt} is not a send primary`,
            ).toBe(true);
          }
          if (isRed(codec)) {
            const references = redReferences(codec);
            expect(references.length).toBeGreaterThan(0);
            expect(
              references.every((payloadType) =>
                sendPrimaryPayloadTypes.has(payloadType),
              ),
            ).toBe(true);
            const configuredHasRelationship = input.configured.some(
              (configuredRed) => {
                if (!isRed(configuredRed) || !canSend(configuredRed)) {
                  return false;
                }
                const configuredReferences = redReferences(configuredRed);
                if (configuredReferences.length !== references.length) {
                  return false;
                }
                return references.every((payloadType, index) => {
                  const remotePrimary = sendPrimaries.find(
                    (primary) => primary.payloadType === payloadType,
                  );
                  if (!remotePrimary) return false;
                  const configuredPrimary = input.configured.find(
                    (candidate) =>
                      isMediaPrimary(candidate) &&
                      candidate.payloadType === configuredReferences[index],
                  );
                  if (!configuredPrimary || !canSend(configuredPrimary)) {
                    return false;
                  }
                  if (!isCodecCompatible(remotePrimary, configuredPrimary)) {
                    return false;
                  }
                  if (input.source == undefined) return true;
                  return (
                    input.source.some((source) =>
                      isCodecCompatible(source, configuredPrimary),
                    ) &&
                    input.source.some((source) =>
                      isCodecCompatible(source, remotePrimary),
                    )
                  );
                });
              },
            );
            expect(configuredHasRelationship).toBe(true);
          }
        }

        // Assert (e): FEC は送信集合に入らない
        expect(result.send.some(isFec)).toBe(false);

        // Assert (f): 受信集合は answer の部分集合で、media primary は offer の
        // 形式と互換である。offer と互換な primary がなければ受信集合は空
        answerIndexes(result.receive);
        if (!hasReceivePrimary) {
          expect(result.receive).toEqual([]);
        }
        for (const codec of result.receive.filter(isMediaPrimary)) {
          expect(
            offeredPrimaries.some((offered) =>
              isCodecCompatible(codec, offered),
            ),
            `received ${codec.mimeType} (${codec.parameters ?? ""}) is not compatible with the offer`,
          ).toBe(true);
        }

        // Coverage: 生成した次元と処理した枝を数える
        const answer = input.remoteCodecs;
        if (
          answer[0] &&
          isMediaPrimary(answer[0]) &&
          input.configured.some(
            (codec) =>
              codec.direction === "recvonly" &&
              isCompatibleForCoverage(answer[0], codec),
          )
        ) {
          exercised.recvonlyFirst++;
        }
        if (
          configuredCodecsHaveMultipleCompatibleFormats(input, answerPrimaries)
        ) {
          exercised.multipleCompatibleFormats++;
        }
        if ([...input.configured, ...answer].some(isRed)) exercised.withRed++;
        if ([...input.configured, ...answer].some(isRtx)) exercised.withRtx++;
        if ([...input.configured, ...answer].some(isFec)) exercised.withFec++;
        if (result.send.some(isRed)) exercised.sentRed++;
        if (result.send.some(isRtx)) exercised.sentRtx++;
        if (result.send.some(isFec)) exercised.sentFec++;
      }
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised every dimension, auxiliary codec and rejection rule",
    () => {
      // Assert: recvonly codec が answer の先頭にあるケース、互換 format が複数ある
      // ケース、RED / RTX / FEC、各エラーのケースが生成された
      expect(exercised.recvonlyFirst).toBeGreaterThan(0);
      expect(exercised.multipleCompatibleFormats).toBeGreaterThan(0);
      expect(exercised.withRed).toBeGreaterThan(0);
      expect(exercised.withRtx).toBeGreaterThan(0);
      expect(exercised.withFec).toBeGreaterThan(0);
      expect(exercised.sentRed).toBeGreaterThan(0);
      expect(exercised.sentRtx).toBeGreaterThan(0);
      expect(exercised.sentFec).toBe(0);
      expect(exercised.accepted).toBeGreaterThan(0);
      expect(exercised.acceptedEmptySend).toBeGreaterThan(0);
      expect(exercised.acceptedEmptyReceive).toBeGreaterThan(0);
      expect(exercised.rejectedNoMime).toBeGreaterThan(0);
      expect(exercised.rejectedSource).toBeGreaterThan(0);
      expect(exercised.rejectedEmpty).toBeGreaterThan(0);
    },
  );
});

const isCompatibleForCoverage = (
  answerCodec: RTCRtpCodecParameters,
  configured: RTCRtpCodecParameters,
) => isCodecCompatible(answerCodec, configured);

const configuredCodecsHaveMultipleCompatibleFormats = (
  input: ReturnType<typeof drawAnswerCodecsInput>,
  answerPrimaries: RTCRtpCodecParameters[],
) =>
  input.configured.some(
    (configured) =>
      isMediaPrimary(configured) &&
      answerPrimaries.filter((answer) => isCodecCompatible(answer, configured))
        .length >= 2,
  );
