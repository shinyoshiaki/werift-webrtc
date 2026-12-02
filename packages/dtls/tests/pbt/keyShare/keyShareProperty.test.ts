import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { KeyShare } from "../../../src/handshake/extensions/keyShare";
import {
  drawKeyShareCase,
  type GeneratedEntry,
  type KeyShareCase,
} from "./generator";

/**
 * DTLS 1.3 key_share extension parser property (RFC 8446 §4.2.8, RFC 9147,
 * draft-ietf-tls-ecdhe-mlkem for X25519MLKEM768 = 0x11ec): for random
 * extension bodies — a ClientHello client_shares list of 0..4 entries, a
 * ServerHello server_share or a HelloRetryRequest selected_group — with each
 * entry's group drawn from X25519 (29), P-256 (23), X25519MLKEM768 and unknown
 * codepoints, its key_exchange of the exact, ±1, zero, the other direction's
 * (hybrid: 1216 client / 1120 server) or a random length, and the whole body
 * possibly truncated or followed by trailing bytes,
 * - `KeyShare.fromClientData` / `fromServerData` accept the body iff its
 *   encoding is valid: no truncation or trailing bytes (a server body cut to
 *   exactly 2 bytes is the HRR form), every known group's key_exchange has
 *   the length of its direction, P-256 points are uncompressed (0x04…);
 *   unknown groups are not length-checked;
 * - an accepted body parses to the generated entries and serializes back to
 *   the same bytes;
 * - a well-framed body rejected for a known group's length or P-256 point
 *   names illegal_parameter; a truncated / trailing body does not.
 * The expected validity comes from the generator's construction (spec
 * lengths), not from a second parser.
 *
 * CI runs `WERIFT_DTLS_KEY_SHARE_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_KEY_SHARE_SEED` (default 1), `WERIFT_DTLS_KEY_SHARE_STEPS`
 * (default 20) bodies each. A failing title prints the replay environment.
 */
describe("DTLS 1.3 key_share parser (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_DTLS_KEY_SHARE",
    { seeds: 200, steps: 20 },
  );
  const coverage = new Map<string, number>();
  const count = (key: string) =>
    coverage.set(key, (coverage.get(key) ?? 0) + 1);

  /** Expected outcome of one body, from how the generator built it. */
  const expectation = (
    c: KeyShareCase,
  ):
    | { accept: "client"; entries: GeneratedEntry[] }
    | { accept: "server"; entry: GeneratedEntry }
    | { accept: "hrr"; selectedGroup: number }
    | { reject: "illegal_parameter" | "framing" } => {
    if (c.direction === "hrr") {
      return { accept: "hrr", selectedGroup: c.selectedGroup };
    }
    if (c.mutation !== "none") {
      // server_share を 2 バイトまで切ると HRR の selected_group と同じ形になる
      if (c.direction === "server" && c.data.length === 2) {
        return { accept: "hrr", selectedGroup: c.entry.group };
      }
      return { reject: "framing" };
    }
    if (c.direction === "server") {
      return c.entry.valid
        ? { accept: "server", entry: c.entry }
        : { reject: "illegal_parameter" };
    }
    return c.entries.every((e) => e.valid)
      ? { accept: "client", entries: c.entries }
      : { reject: "illegal_parameter" };
  };

  const recordCoverage = (c: KeyShareCase, outcome: string) => {
    count(`${c.direction}:${outcome}`);
    count(`mutation:${c.mutation}`);
    if (c.direction === "client") {
      count(`client entries:${Math.min(c.entries.length, 2)}`);
      // 複数 entry のうち 1 つだけが不正な list
      if (
        c.entries.filter((e) => !e.valid).length === 1 &&
        c.entries.length > 1
      )
        count("client:one invalid among several");
    }
    const entries =
      c.direction === "client"
        ? c.entries
        : c.direction === "server"
          ? [c.entry]
          : [];
    for (const e of entries) {
      count(`${c.direction}:${e.kind}:${e.lengthClass}:${e.valid}`);
      if (e.badPointPrefix) count("p256:bad point prefix");
    }
  };

  test.each(cases)(
    title(
      "accepts exactly the valid encodings, round-trips them and names illegal_parameter for wrong key_exchange lengths",
    ),
    ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 乱数で key_share の本体（client list / server share / HRR）を組み立てる
        const c = drawKeyShareCase(random);
        const expected = expectation(c);
        const context = `${c.direction} ${c.mutation} ${c.data.toString("hex").slice(0, 64)}`;

        // Act: 方向に応じたパーサーで解析する
        let parsed: KeyShare | undefined;
        let error: unknown;
        try {
          parsed =
            c.direction === "client"
              ? KeyShare.fromClientData(c.data)
              : KeyShare.fromServerData(c.data);
        } catch (e) {
          error = e;
        }

        if ("reject" in expected) {
          recordCoverage(c, `reject ${expected.reject}`);
          // Assert: 不正な符号化は例外になる
          expect(parsed, context).toBeUndefined();
          expect(error, context).toBeInstanceOf(Error);
          const message = (error as Error).message;
          // Assert: 既知グループの長さ・点形式の誤りだけが illegal_parameter を名乗る
          if (expected.reject === "illegal_parameter") {
            expect(message, context).toContain("illegal_parameter");
          } else {
            expect(message, context).not.toContain("illegal_parameter");
          }
          continue;
        }

        recordCoverage(c, "accept");
        if (c.direction === "server" && expected.accept === "hrr")
          count("server truncated to hrr");
        // Assert: 正しい符号化は例外なく受理される
        expect(error, context).toBeUndefined();
        const result = parsed!;
        if (expected.accept === "hrr") {
          // Assert: HRR 形は selected_group だけを持ち、同じ 2 バイトに戻る
          expect(result.selectedGroup, context).toBe(expected.selectedGroup);
          expect(result.serverShare, context).toBeUndefined();
          expect(result.clientShares, context).toBeUndefined();
          expect(result.serializeServerData().equals(c.data), context).toBe(
            true,
          );
        } else if (expected.accept === "server") {
          // Assert: server_share は生成した entry と同じで、同じバイト列に戻る
          expect(result.serverShare?.group, context).toBe(expected.entry.group);
          expect(
            result.serverShare?.keyExchange.equals(expected.entry.keyExchange),
            context,
          ).toBe(true);
          expect(result.selectedGroup, context).toBeUndefined();
          expect(result.serializeServerData().equals(c.data), context).toBe(
            true,
          );
        } else {
          // Assert: client_shares は生成した entry と同じ順・内容で、同じバイト列に戻る
          expect(
            (result.clientShares ?? []).map((s) => ({
              group: s.group,
              keyExchange: s.keyExchange.toString("hex"),
            })),
            context,
          ).toEqual(
            expected.entries.map((e) => ({
              group: e.group,
              keyExchange: e.keyExchange.toString("hex"),
            })),
          );
          expect(result.serializeClientData().equals(c.data), context).toBe(
            true,
          );
        }
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds exercised every group, length class, mutation and outcome in both directions",
    () => {
      const keys = [
        // 方向 × 結果（受理・illegal_parameter・枠の誤り）
        "client:accept",
        "client:reject illegal_parameter",
        "client:reject framing",
        "server:accept",
        "server:reject illegal_parameter",
        "server:reject framing",
        "hrr:accept",
        // server_share を 2 バイトに切った結果の HRR 形
        "server truncated to hrr",
        "mutation:none",
        "mutation:truncate",
        "mutation:trailing",
        "client entries:0",
        "client entries:1",
        "client entries:2",
        "client:one invalid among several",
        "p256:bad point prefix",
        // hybrid の各長さクラス（他方向の長さは不正）
        ...(["client", "server"] as const).flatMap((d) => [
          `${d}:hybrid:exact:true`,
          `${d}:hybrid:minus1:false`,
          `${d}:hybrid:plus1:false`,
          `${d}:hybrid:zero:false`,
          `${d}:hybrid:otherDirection:false`,
          `${d}:hybrid:random:false`,
          `${d}:x25519:exact:true`,
          `${d}:x25519:minus1:false`,
          `${d}:x25519:plus1:false`,
          `${d}:x25519:zero:false`,
          // X25519 / P-256 は両方向で同じ長さ
          `${d}:x25519:otherDirection:true`,
          `${d}:p256:exact:true`,
          `${d}:p256:exact:false`,
          `${d}:p256:plus1:false`,
          `${d}:p256:zero:false`,
          `${d}:unknown:exact:true`,
          `${d}:unknown:random:true`,
          `${d}:unknown:zero:true`,
        ]),
      ];
      // Assert: 各クラスが少なくとも 1 回は生成・判定された
      for (const key of keys) {
        expect(coverage.get(key) ?? 0, key).toBeGreaterThan(0);
      }
    },
  );
});
