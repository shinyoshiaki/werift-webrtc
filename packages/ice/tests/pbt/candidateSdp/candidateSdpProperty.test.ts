import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { Candidate } from "../../../src/candidate";
import {
  CANDIDATE_TYPES,
  drawCandidateCase,
  drawMalformedCase,
  OPTIONAL_FIELDS,
  TCP_TYPES,
  TRANSPORTS,
} from "./generator";

/**
 * `Candidate` SDP round trip and attribute parsing.
 *
 * - RT1: for any generated candidate (`type`, `transport`, `tcptype`,
 *   `raddr` / `rport` present or absent, `generation`, `ufrag`),
 *   `Candidate.fromSdp(candidate.toSdp())` keeps every field except `id`.
 * - PA1: a line with duplicate, absent, unknown or invalid numeric attributes
 *   never throws in `fromSdp`; each known attribute takes its last value.
 *
 * CI runs `WERIFT_ICE_CANDIDATE_SDP_SEEDS` (default 20) seeds of
 * `WERIFT_ICE_CANDIDATE_SDP_STEPS` (default 200) draws from
 * `WERIFT_ICE_CANDIDATE_SDP_SEED` (default 1). A failing title prints the
 * replay environment.
 */
const PREFIX = "WERIFT_ICE_CANDIDATE_SDP";

const fieldsOf = (candidate: Candidate) => ({
  foundation: candidate.foundation,
  component: candidate.component,
  transport: candidate.transport,
  priority: candidate.priority,
  host: candidate.host,
  port: candidate.port,
  type: candidate.type,
  relatedAddress: candidate.relatedAddress,
  relatedPort: candidate.relatedPort,
  tcptype: candidate.tcptype,
  generation: candidate.generation,
  ufrag: candidate.ufrag,
});

describe("candidate SDP", propertyOptions(), () => {
  const { cases, steps, replay, title, seedSelected } = propertySeeds(PREFIX, {
    seeds: 20,
    steps: 200,
  });
  const seen = {
    present: Object.fromEntries(
      OPTIONAL_FIELDS.map((field) => [field, new Set<boolean>()]),
    ) as Record<(typeof OPTIONAL_FIELDS)[number], Set<boolean>>,
    transports: new Set<string>(),
    types: new Set<string>(),
    tcptypes: new Set<string>(),
    tags: new Set<string>(),
  };

  test.each(cases)(
    title("Candidate.fromSdp(toSdp(c)) keeps all fields except id"),
    ({ seed }) => {
      // Arrange: 任意の候補を生成し、SDP 属性へ書き出す
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        const { candidate, present, tcptype } = drawCandidateCase(random);
        const sdp = candidate.toSdp();
        seen.transports.add(candidate.transport);
        seen.types.add(candidate.type);
        if (tcptype) seen.tcptypes.add(tcptype);
        for (const field of OPTIONAL_FIELDS) {
          seen.present[field].add(present[field]);
        }

        // Act: SDP 属性を読み直す
        const parsed = Candidate.fromSdp(sdp);

        // Assert: id 以外の全フィールドが元の候補と一致する
        expect(fieldsOf(parsed), `${replay(seed)} ${sdp}`).toEqual(
          fieldsOf(candidate),
        );
      }
    },
  );

  test.each(cases)(
    title(
      "fromSdp accepts duplicate, unknown and invalid attributes and keeps the last value",
    ),
    ({ seed }) => {
      // Arrange: 重複・未知・欠落・不正な数値を混ぜた属性行を生成する
      const random = seededRandom(seed ^ 0x5a5a5a5a);
      for (let step = 0; step < steps; step++) {
        const { sdp, expected, tags } = drawMalformedCase(random);
        for (const tag of tags) seen.tags.add(tag);

        // Act: SDP 属性を読み直す
        const parsed = Candidate.fromSdp(sdp);

        // Assert: 例外にならず、各属性について最後に出た値を採る
        expect(fieldsOf(parsed), `${replay(seed)} ${sdp}`).toEqual(
          fieldsOf(expected),
        );
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercised every optional attribute, transport, type and malformed attribute shape",
    () => {
      // Assert: すべての任意属性に有無があり、輸送方式・種別・TCP 種別を網羅し、不正・未知・重複・値なし属性が出ている
      for (const field of OPTIONAL_FIELDS) {
        expect([...seen.present[field]].sort(), `${field} presence`).toEqual([
          false,
          true,
        ]);
      }
      expect([...seen.transports].sort()).toEqual([...TRANSPORTS].sort());
      expect([...seen.types].sort()).toEqual([...CANDIDATE_TYPES].sort());
      expect([...seen.tcptypes].sort()).toEqual([...TCP_TYPES].sort());
      expect(seen.tags.has("duplicate")).toBe(true);
      expect(seen.tags.has("unknownKey")).toBe(true);
      expect(seen.tags.has("missingValue")).toBe(true);
      expect(seen.tags.has("invalidNumber")).toBe(true);
    },
  );
});
