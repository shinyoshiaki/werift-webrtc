import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  closePair,
  createPqAuthPair,
  mlDsaOptions,
  PSK,
  pskOptions,
} from "../../pqAuth13";
import { observeDtlsPair, waitUntil } from "../../utils";
import {
  drawHybridHandshakeScenario,
  epoch0RecordNumberReuses,
  impairPath,
  oversizedDatagrams,
} from "../hybridHandshake/generator";

/**
 * DTLS 1.3 with the experimental peer authentication (ML-DSA-44 self-signed /
 * RFC 9925 unsigned certificates with mutual authentication, external PSK)
 * and the hybrid key exchange, under the loss, duplication, reordering and
 * re-fragmentation of the hybridHandshake property (first 2 s):
 * - both sides connect without an error and report the peer authentication of
 *   the mode; data arrives once each way;
 * - every datagram fits its side's `mtu`, and no epoch-0 record number is used
 *   for two contents;
 * - with different PSKs (`pskMismatch`) the server reports an error and
 *   neither side ever connects.
 *
 * CI runs `WERIFT_DTLS_PEER_AUTH_SEEDS` (default 8) seeds from
 * `WERIFT_DTLS_PEER_AUTH_SEED` (default 1); real time, so it keeps the
 * package retry.
 */
const MODES = [
  "ml-dsa-44",
  "ml-dsa-44-unsigned",
  "psk",
  "pskMismatch",
] as const;

describe("DTLS 1.3 experimental peer authentication under random impairment (property)", () => {
  const { cases, title, seedSelected } = propertySeeds(
    "WERIFT_DTLS_PEER_AUTH",
    {
      seeds: 8,
    },
  );
  const coverage = new Map<string, number>();
  const count = (key: string, n = 1) =>
    coverage.set(key, (coverage.get(key) ?? 0) + n);
  const IMPAIRMENT_MS = 2_000;

  test.each(cases)(
    title(
      "connects with the expected authentication, or never with another PSK",
    ),
    async ({ seed }) => {
      // Arrange: seed で方式、乱数で経路の乱れ・mtu・address validation を選ぶ
      const random = seededRandom(seed);
      const scenario = drawHybridHandshakeScenario(random, seed);
      const mode = MODES[(((seed - 1) % 4) + 4) % 4];
      const psk = mode === "psk" || mode === "pskMismatch";
      const side = (extra: Parameters<typeof pskOptions>[0]) =>
        psk
          ? pskOptions(extra)
          : mlDsaOptions(extra, { unsigned: mode === "ml-dsa-44-unsigned" });
      const pair = createPqAuthPair({
        client: side({
          mtu: scenario.clientMtu,
          ...(mode === "pskMismatch"
            ? { externalPsk: { ...PSK, key: Buffer.alloc(32, 9) } }
            : {}),
        }),
        server: side({
          mtu: scenario.serverMtu,
          addressValidation: scenario.addressValidation,
          ...(psk ? {} : { certificateRequest: true }),
        }),
      });
      const started = Date.now();
      const active = () => Date.now() - started < IMPAIRMENT_MS;
      const impaired = [
        impairPath(
          pair.clientTransport,
          scenario.clientToServer,
          random,
          active,
        ),
        impairPath(
          pair.serverTransport,
          scenario.serverToClient,
          random,
          active,
        ),
      ];
      const seen = observeDtlsPair(pair);
      try {
        // Act: 接続（またはエラー）を待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.clientErrors.length + seen.serverErrors.length > 0,
          20_000,
        );

        if (mode === "pskMismatch") {
          // Assert: server が拒否し、どちらも接続しない
          await waitUntil(() => !active(), IMPAIRMENT_MS);
          expect(seen.serverErrors.length).toBeGreaterThan(0);
          expect(seen.clientConnected || seen.serverConnected).toBe(false);
          return;
        }
        // Assert: エラーなく、方式どおりの認証で接続する
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        const expected = psk
          ? { type: "external-psk" }
          : { type: "certificate", signatureScheme: 0x0904 };
        expect(pair.client.peerAuthentication).toEqual(expected);
        expect(pair.server.peerAuthentication).toEqual(expected);

        // Act: 乱れが終わってから双方向に送る
        await waitUntil(() => !active(), IMPAIRMENT_MS);
        await new Promise((r) => setTimeout(r, 200));
        await pair.client.send(Buffer.from("c"));
        await pair.server.send(Buffer.from("s"));
        await waitUntil(
          () => seen.serverData.length > 0 && seen.clientData.length > 0,
          3_000,
        );

        // Assert: 1 回ずつ届き、mtu と epoch-0 の record 番号の規則を守る
        expect(seen.serverData.map(String)).toEqual(["c"]);
        expect(seen.clientData.map(String)).toEqual(["s"]);
        for (const [transport, mtu] of [
          [pair.clientTransport, scenario.clientMtu],
          [pair.serverTransport, scenario.serverMtu],
        ] as const) {
          expect(oversizedDatagrams(transport.sent, mtu)).toEqual([]);
          expect(epoch0RecordNumberReuses(transport.sent)).toEqual([]);
        }
      } finally {
        count(mode);
        count(scenario.addressValidation);
        for (const c of impaired) count("lost", c.lost);
        await closePair(pair);
      }
    },
    40_000,
  );

  test.skipIf(seedSelected)(
    "the seeds covered every mode, both address validations and loss",
    () => {
      // Assert: どの条件も 1 回以上通っている
      for (const key of [...MODES, "dtls-cookie", "none", "lost"]) {
        expect(coverage.get(key) ?? 0, key).toBeGreaterThan(0);
      }
    },
  );
});
