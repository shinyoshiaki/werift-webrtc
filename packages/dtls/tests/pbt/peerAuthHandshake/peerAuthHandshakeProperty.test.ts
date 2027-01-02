import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { ClientHello } from "../../../src/handshake/message/client/hello";
import { CLIENT_HELLO, epoch0Messages, groupModes } from "../../hybrid13";
import {
  closePair,
  createPqAuthPair,
  mlDsaOptions,
  PSK,
  pskOptions,
} from "../../pqAuth13";
import { dtls13Engine, observeDtlsPair, waitUntil } from "../../utils";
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
 * - the client sends a second ClientHello exactly for an address cookie or a
 *   group HelloRetryRequest (the two share one), and every ClientHello offers
 *   only the mode: `signature_algorithms` with mldsa44 alone, or
 *   `pre_shared_key` as the last extension and no `signature_algorithms`;
 * - with a PSK no side has a peer certificate, the engines keep no copy of the
 *   PSK and the caller's PSK is unchanged;
 * - both sides export the same keying material;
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

const PRE_SHARED_KEY = 41;
const SIGNATURE_ALGORITHMS = 13;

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
      // group の HelloRetryRequest は、client が X25519 の share だけを送る場合に起きる
      const groupRetry = Math.floor((seed - 1) / 4) % 2 !== 0;
      const callerPsk = { ...PSK, key: Buffer.from(PSK.key) };
      const side = (extra: Parameters<typeof pskOptions>[0]) =>
        psk
          ? pskOptions(extra)
          : mlDsaOptions(extra, { unsigned: mode === "ml-dsa-44-unsigned" });
      const pair = createPqAuthPair({
        client: side({
          mtu: scenario.clientMtu,
          ...(groupRetry
            ? { namedGroups: [...groupModes.hybridPreferred] }
            : {}),
          ...(mode === "pskMismatch"
            ? { externalPsk: { ...PSK, key: Buffer.alloc(32, 9) } }
            : mode === "psk"
              ? { externalPsk: callerPsk }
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

        // Assert: 双方が同じ鍵素材を取り出せる
        expect(pair.client.exportKeyingMaterial("EXTRACTOR-test", 32)).toEqual(
          pair.server.exportKeyingMaterial("EXTRACTOR-test", 32),
        );
        // Assert: ClientHello は必要なときだけ 2 つで、方式の拡張だけを提示する
        const hellos = epoch0Messages(
          pair.clientTransport.sent,
          CLIENT_HELLO,
        ).map((body) => ClientHello.deSerialize(body));
        const retried =
          groupRetry || scenario.addressValidation === "dtls-cookie";
        expect(hellos).toHaveLength(retried ? 2 : 1);
        for (const { extensions } of hellos) {
          const schemes = extensions.find(
            (e) => e.type === SIGNATURE_ALGORITHMS,
          );
          expect(schemes?.data.toString("hex")).toBe(
            psk ? undefined : "00020904",
          );
          const offered = extensions.findIndex(
            (e) => e.type === PRE_SHARED_KEY,
          );
          expect(offered).toBe(psk ? extensions.length - 1 : -1);
        }
        if (psk) {
          // Assert: 相手の証明書も、engine 内の PSK の写しもなく、呼び出し側の PSK は元のまま
          for (const side of [pair.client, pair.server]) {
            expect(dtls13Engine(side).remoteCert).toBeUndefined();
            expect(dtls13Engine(side).externalPsk).toBeUndefined();
          }
          expect(callerPsk).toEqual(PSK);
        }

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
        if (groupRetry) count("group HelloRetryRequest");
        for (const c of impaired) count("lost", c.lost);
        await closePair(pair);
      }
    },
    40_000,
  );

  test.skipIf(seedSelected)(
    "the seeds covered every mode, both HelloRetryRequest reasons and loss",
    () => {
      // Assert: どの条件も 1 回以上通っている
      for (const key of [
        ...MODES,
        "dtls-cookie",
        "none",
        "lost",
        "group HelloRetryRequest",
      ]) {
        expect(coverage.get(key) ?? 0, key).toBeGreaterThan(0);
      }
    },
  );
});
