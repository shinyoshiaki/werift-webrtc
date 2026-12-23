import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import {
  RTCPeerConnection,
  RTCRtpHeaderExtensionParameters,
} from "../../../src";
import { fitHeaderExtensionsToSession } from "../../../src/negotiation/headerExtensionIds";
import {
  type ConfigDraw,
  drawConfig,
  drawConfigured,
  drawOfferHeaderExtensions,
  drawSession,
  KINDS,
  type Kind,
  mustReject,
  replaceExtmapIds,
  toParameters,
} from "./generator";

/**
 * RTP header extension IDs (RFC 8285 §5, §6; RFC 8843 §9.1), for any
 * configuration sequence and session a seed draws.
 *
 * - Configuration (`assignHeaderExtensionIds` through the constructor,
 *   `setConfiguration` and `getConfiguration`): an input is rejected with a
 *   `TypeError` exactly when an explicit ID is not an integer in 1-255 or two
 *   URIs share one, and then neither the configuration nor the input changes.
 *   Otherwise every ID is in 1-255, an explicit ID is kept, one ID names one
 *   URI across both kinds, a URI kept without `id` keeps the ID it had in its
 *   kind (else in the other kind), a new URI takes no ID the previous
 *   configuration used and gets one ID in both kinds, the input objects are
 *   not modified, a kind the input leaves out is cleared, and
 *   `setConfiguration(getConfiguration())` changes nothing.
 * - New m-line (`fitHeaderExtensionsToSession`): every ID is in 1-255 (a
 *   session's 0 / 256 / 4096 is neither reused nor reserved), no ID names
 *   two URIs of the session, a URI an m-line of the same kind uses keeps that
 *   ID, an extension is left out only when 1-255 are all taken, and the
 *   configured list is not modified (returned as is when nothing changes).
 * - Answer extmap: every `a=extmap` of the answer exists in the offer with
 *   the same ID and URI (an invalid offer ID is not negotiated and never
 *   filled from the configuration), including when codec preferences are
 *   changed after applying the offer and when all offer extensions are
 *   invalid.
 *
 * CI runs `WERIFT_HEADER_EXTENSION_IDS_SEEDS` (default 150) seeds from
 * `WERIFT_HEADER_EXTENSION_IDS_SEED` (default 1), each with
 * `WERIFT_HEADER_EXTENSION_IDS_STEPS` (default 8) configuration steps.
 * Deterministic, so no retry.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_HEADER_EXTENSION_IDS",
  { seeds: 150, steps: 8 },
);

type Snapshot = Partial<Record<Kind, { id: number; uri: string }[]>>;

const snapshot = (pc: RTCPeerConnection): Snapshot => {
  const { headerExtensions } = pc.getConfiguration();
  return Object.fromEntries(
    KINDS.filter((kind) => headerExtensions[kind]).map((kind) => [
      kind,
      headerExtensions[kind]!.map(({ id, uri }) => ({ id, uri })),
    ]),
  );
};

const isRtpId = (id: number) => Number.isInteger(id) && id >= 1 && id <= 255;

const exercised = {
  rejected: 0,
  accepted: 0,
  keptPreviousId: 0,
  keptOtherKindId: 0,
  newUri: 0,
  omittedKind: 0,
  roundTrip: 0,
  fitReused: 0,
  fitMoved: 0,
  fitDropped: 0,
  fitIgnoredOutOfRange: 0,
  invalidOfferId: 0,
  allOfferExtensionsInvalid: 0,
  answerExtension: 0,
  emptyAnswerExtensions: 0,
};

/**
 * Assert what an accepted `input` must give, from the configuration before
 * (`previous`) and after (`next`).
 */
function assertAccepted(input: ConfigDraw, previous: Snapshot, next: Snapshot) {
  const explicitOf = new Map<string, number>();
  const explicit: { uri: string; id: number }[] = [];
  for (const kind of KINDS) {
    for (const { uri, id } of input[kind] ?? []) {
      if (id === undefined) continue;
      if (!explicitOf.has(uri)) explicitOf.set(uri, id);
      explicit.push({ uri, id });
    }
  }
  const explicitIds = new Set(explicit.map((e) => e.id));
  const previousIds = new Set(
    KINDS.flatMap((kind) => (previous[kind] ?? []).map((e) => e.id)),
  );
  const uriOf = new Map<number, string>();
  const newIdOf = new Map<string, number>();
  for (const kind of KINDS) {
    const given = input[kind];
    if (!given) {
      // Assert: 入力が省いた kind は消える (headerExtensions はまとめて置き換わる)
      expect(next[kind]).toBeUndefined();
      exercised.omittedKind++;
      continue;
    }
    const out = next[kind]!;
    expect(out.map((e) => e.uri)).toEqual(given.map((e) => e.uri));
    given.forEach(({ uri, id }, i) => {
      const assigned = out[i].id;
      // Assert: ID は 1〜255 で、1 つの ID は両 kind を通じて 1 つの URI だけを指す
      expect(isRtpId(assigned)).toBe(true);
      expect(uriOf.get(assigned) ?? uri).toBe(uri);
      uriOf.set(assigned, uri);
      // Assert: 明示 ID はそのまま
      if (id !== undefined) {
        expect(assigned).toBe(id);
        return;
      }
      if (explicitOf.has(uri)) return;
      const other = kind === "audio" ? "video" : "audio";
      const free = (p: number | undefined) =>
        p !== undefined && !explicit.some((e) => e.id === p && e.uri !== uri);
      const sameKind = previous[kind]?.find((e) => e.uri === uri)?.id;
      const otherKind = previous[other]?.find((e) => e.uri === uri)?.id;
      if (free(sameKind)) {
        // Assert: 残した URI は同じ kind で持っていた ID のまま
        expect(assigned).toBe(sameKind);
        exercised.keptPreviousId++;
      } else if (sameKind === undefined && free(otherKind)) {
        // Assert: 同じ kind になければ、他方の kind で持っていた ID
        expect(assigned).toBe(otherKind);
        exercised.keptOtherKindId++;
      } else if (sameKind === undefined && otherKind === undefined) {
        // Assert: 新しい URI は前の構成が使った ID も、明示 ID も使わず、両 kind で同じ ID
        expect(previousIds.has(assigned)).toBe(false);
        expect(explicitIds.has(assigned)).toBe(false);
        expect(newIdOf.get(uri) ?? assigned).toBe(assigned);
        newIdOf.set(uri, assigned);
        exercised.newUri++;
      }
    });
  }
}

function runConfigurationStep(rng: SeededRandom, pc: RTCPeerConnection): void {
  const previous = snapshot(pc);
  const roll = rng.next();
  if (roll < 0.1) {
    // Act: 同じ構成を返す
    pc.setConfiguration(pc.getConfiguration());
    // Assert: 何も変わらない
    expect(snapshot(pc)).toEqual(previous);
    exercised.roundTrip++;
    return;
  }
  if (roll < 0.15) {
    // Act / Assert: kind ごとの配列でない入力は拒否され、何も変わらない
    expect(() =>
      pc.setConfiguration({ headerExtensions: [] as never }),
    ).toThrow(TypeError);
    expect(snapshot(pc)).toEqual(previous);
    return;
  }
  const input = drawConfig(rng);
  const parameters = toParameters(input);
  const given = JSON.stringify(parameters);

  // Act
  let error: unknown;
  try {
    pc.setConfiguration({ headerExtensions: parameters });
  } catch (e) {
    error = e;
  }

  // Assert: 渡したオブジェクトは変わらない
  expect(JSON.stringify(parameters)).toBe(given);
  if (mustReject(input)) {
    // Assert: 拒否は TypeError で、構成は変わらない
    expect(error).toBeInstanceOf(TypeError);
    expect(snapshot(pc)).toEqual(previous);
    exercised.rejected++;
    return;
  }
  expect(error).toBeUndefined();
  exercised.accepted++;
  assertAccepted(input, previous, snapshot(pc));
}

describe("header extension IDs property", propertyOptions(), () => {
  test.each(cases)(
    title(
      "構成の extension ID は 1〜255 で明示 ID と使用中の ID を保ち、拒否は仕様どおりで何も変えない",
    ),
    async ({ seed }) => {
      // Arrange: 最初の構成をコンストラクタに渡す
      const rng = seededRandom(seed);
      const initial = drawConfig(rng);
      let pc: RTCPeerConnection;
      if (mustReject(initial)) {
        // Act / Assert: コンストラクタも同じ条件で拒否する
        expect(
          () =>
            new RTCPeerConnection({ headerExtensions: toParameters(initial) }),
        ).toThrow(TypeError);
        pc = new RTCPeerConnection();
      } else {
        pc = new RTCPeerConnection({ headerExtensions: toParameters(initial) });
      }

      // Act / Assert: setConfiguration の列
      for (let step = 0; step < steps; step++) {
        runConfigurationStep(rng, pc);
      }
      await pc.close();
    },
  );

  test.each(cases)(
    title(
      "新しい m-line の extension ID は 1〜255 に収まり、session の別 URI と重ならない",
    ),
    ({ seed }) => {
      // Arrange: session の m-line (範囲外 ID や 1〜255 が満杯の場合を含む) と構成済みの一覧
      const rng = seededRandom(seed);
      const session = drawSession(rng, rng.chance(0.15));
      const kind = rng.pick(KINDS);
      const configured = drawConfigured(rng);
      const before = configured.map(({ id, uri }) => ({ id, uri }));

      // Act
      const out = fitHeaderExtensionsToSession(kind, configured, session);

      // Assert: 構成済みの一覧は変わらず、変化がなければ同じ配列を返す
      expect(configured.map(({ id, uri }) => ({ id, uri }))).toEqual(before);
      if (
        out.every(({ id }, i) => configured[i]?.id === id) &&
        out.length === configured.length
      ) {
        expect(out).toBe(configured);
      }
      const owner = new Map<number, string>();
      const sameKindIdOf = new Map<string, number>();
      for (const line of session) {
        for (const { id, uri } of line.headerExtensions) {
          if (line.kind === kind && !sameKindIdOf.has(uri)) {
            sameKindIdOf.set(uri, id);
          }
          if (isRtpId(id) && !owner.has(id)) owner.set(id, uri);
        }
      }
      // Assert: 構成の順を保った部分列で、ID は 1〜255、session の別 URI とも互いとも重ならない
      const outUris = out.map((e) => e.uri);
      expect(outUris).toEqual(
        configured.map((e) => e.uri).filter((u) => outUris.includes(u)),
      );
      const used = new Map(owner);
      for (const { id, uri } of out) {
        expect(isRtpId(id)).toBe(true);
        expect(used.get(id) ?? uri).toBe(uri);
        used.set(id, uri);
      }
      for (const { uri, id } of configured) {
        const fitted = out.find((e) => e.uri === uri);
        const sessionId = sameKindIdOf.get(uri);
        if (!fitted) {
          // Assert: 外すのは 1〜255 がすべて別の URI に使われているときだけ
          for (let free = 1; free <= 255; free++) {
            expect(used.get(free) ?? uri).not.toBe(uri);
          }
          exercised.fitDropped++;
          continue;
        }
        if (sessionId !== undefined && isRtpId(sessionId)) {
          // Assert: 同じ kind の m-line が使う ID を引き継ぐ
          expect(fitted.id).toBe(sessionId);
          exercised.fitReused++;
        } else if (sessionId !== undefined) {
          exercised.fitIgnoredOutOfRange++;
        }
        if (fitted.id !== id) exercised.fitMoved++;
      }
    },
  );

  test.each(cases)(
    title(
      "answer の extmap は offer に同じ ID と URI で存在し、除外結果が空でも構成済み extension を足さない",
    ),
    async ({ seed }) => {
      // Arrange: 1 本の m-line の offer (一部または全部の ID を 1〜255 の外にした) と answerer の構成
      const rng = seededRandom(seed);
      const kind = rng.pick(KINDS);
      const offerExtensions = drawOfferHeaderExtensions(rng);
      const offerer = new RTCPeerConnection({
        headerExtensions: {
          [kind]: offerExtensions.map(
            ({ uri }, i) =>
              new RTCRtpHeaderExtensionParameters({ uri, id: i + 1 }),
          ),
        },
      });
      let answerer: RTCPeerConnection | undefined;
      try {
        offerer.addTransceiver(kind);
        const created = (await offerer.createOffer()).sdp;
        const offer = replaceExtmapIds(
          created,
          new Map(offerExtensions.map(({ uri, id }) => [uri, id])),
        );
        answerer = new RTCPeerConnection({
          headerExtensions: { [kind]: drawConfigured(rng) },
        });
        await answerer.setRemoteDescription({ type: "offer", sdp: offer });
        const transceiver = answerer.getTransceivers()[0]!;

        // Act: codec preference を変えて answer を作る
        if (transceiver.codecs.length > 0) {
          transceiver.setCodecPreferences(
            rng.chance(0.5)
              ? [transceiver.codecs[0]]
              : [...transceiver.codecs].reverse(),
          );
        }
        const answer = await answerer.createAnswer();

        // Assert: answer の extmap は 1〜255 の ID で offer の同じ ID・URI の組にだけ存在する
        const offered = new Set(
          offerExtensions.map(({ id, uri }) => `${id} ${uri}`),
        );
        const answered = [
          ...answer.sdp.matchAll(/^a=extmap:(\d+) ([^\r\n]+)$/gm),
        ].map(([, id, uri]) => ({ id: Number(id), uri: uri.trim() }));
        for (const { id, uri } of answered) {
          expect(isRtpId(id)).toBe(true);
          expect(offered.has(`${id} ${uri}`)).toBe(true);
        }
        // Assert: 交渉結果も answer と同じで、空の結果に構成済み extension を足さない
        expect(
          transceiver.headerExtensions.map(({ id, uri }) => ({ id, uri })),
        ).toEqual(answered);
        // Assert: 分岐の到達を数える
        if (offerExtensions.some(({ id }) => !isRtpId(id))) {
          exercised.invalidOfferId++;
        }
        if (
          offerExtensions.length > 0 &&
          offerExtensions.every(({ id }) => !isRtpId(id))
        ) {
          exercised.allOfferExtensionsInvalid++;
        }
        if (answered.length > 0) exercised.answerExtension++;
        else exercised.emptyAnswerExtensions++;
      } finally {
        await Promise.all([offerer.close(), answerer?.close()]);
      }
    },
  );

  test.skipIf(seedSelected)("各性質の分岐を seed が通っている", () => {
    // Assert: 拒否・受理・ID の引き継ぎ・新しい URI・省いた kind・往復、m-line の引き継ぎ・移動・除外・範囲外 ID、answer の範囲外 offer・全件除外・extension あり・なしを通っている
    for (const [name, count] of Object.entries(exercised)) {
      expect({ name, count: count > 0 }).toEqual({ name, count: true });
    }
  });
});
