import { X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { DtlsVersion } from "../../../src/version";
import {
  certificateOptions,
  createDtlsPair,
  observeDtlsPair,
  waitUntil,
} from "../../utils";
import { drawHandshakeScenario, impairPath } from "./generator";

/**
 * DTLS 1.2 handshake under random targeted drops, loss, duplication, reordering and delay
 * (RFC 6347 §4.2.4 retransmission, §4.1 record numbering): for a random
 * certificate type (RSA / ECDSA), extended master secret, `certificateRequest`
 * and client (DTLS 1.2-only or dual-stack [1.3, 1.2] falling back to a 1.2
 * server), with verifiers on both sides and the impairment active for the
 * first 2 s (in about a third of the seeds the first datagram of the server's
 * multi-datagram Flight4 is lost on its first send),
 * - both sides connect without any error, `onConnect` fires once per side and
 *   each verifier is called exactly once;
 * - the client stays at flight 7 for 1.5 s after connecting (a late handler
 *   never rebuilds Flight5);
 * - application data sent each way after connecting arrives once, in order.
 *
 * CI runs `WERIFT_DTLS_HANDSHAKE_SEEDS` (default 8) seeds from
 * `WERIFT_DTLS_HANDSHAKE_SEED` (default 1); real time, so it keeps the
 * package retry. A failing title prints the replay environment.
 */
describe("DTLS 1.2 handshake under random impairment (property)", () => {
  const { cases, title, seedSelected } = propertySeeds(
    "WERIFT_DTLS_HANDSHAKE",
    { seeds: 8 },
  );
  const coverage = { lost: 0, duplicated: 0, reordered: 0, rsa: 0, ec: 0 };
  const IMPAIRMENT_MS = 2_000;

  test.each(cases)(
    title("connects once on both sides, stays connected and delivers data"),
    async ({ seed }) => {
      // Arrange: 乱数で選んだ構成のペアと、最初の 2 秒だけ損失・複製・順序入れ替え・遅延を起こす経路
      const random = seededRandom(seed);
      const scenario = drawHandshakeScenario(random);
      const certs = certificateOptions(scenario.certificate);
      const expected = new X509Certificate(certs.cert).raw;
      const verified = { client: 0, server: 0 };
      const verifier = (side: "client" | "server") => (cert: Buffer) => {
        verified[side]++;
        return cert.equals(expected);
      };
      const common = {
        ...certs,
        extendedMasterSecret: scenario.extendedMasterSecret,
      };
      const pair = createDtlsPair({
        client: {
          ...common,
          verifyRemoteCertificate: verifier("client"),
          protocolVersions: scenario.dualStackClient
            ? [DtlsVersion.V1_3, DtlsVersion.V1_2]
            : [DtlsVersion.V1_2],
        },
        server: {
          ...common,
          protocolVersions: [DtlsVersion.V1_2],
          certificateRequest: scenario.certificateRequest,
          verifyRemoteCertificate: scenario.certificateRequest
            ? verifier("server")
            : undefined,
        },
      });
      const started = Date.now();
      const active = () => Date.now() - started < IMPAIRMENT_MS;
      const counts = [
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
      const connects = { client: 0, server: 0 };
      pair.client.onConnect.subscribe(() => connects.client++);
      pair.server.onConnect.subscribe(() => connects.server++);

      try {
        // Act: ハンドシェイクを始め、両側の接続（またはエラー）を待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            seen.clientErrors.length + seen.serverErrors.length > 0,
          15_000,
        );
        // Assert: エラーなく両側が接続する
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(seen.clientConnected && seen.serverConnected).toBe(true);

        // Act: 接続後 1.5 秒待ち、遅れて届く datagram や待機中のハンドラーを処理させる
        await new Promise((r) => setTimeout(r, 1_500));
        // Assert: client は flight 7 のまま、onConnect と verifier は各側 1 回だけ
        expect((pair.client as any).dtls.flight).toBe(7);
        expect(connects).toEqual({ client: 1, server: 1 });
        expect(verified).toEqual({
          client: 1,
          server: scenario.certificateRequest ? 1 : 0,
        });

        // Act: 経路の乱れが終わってから、双方向に 3 件ずつ送る
        //（DTLS 1.2 の受信側には anti-replay window がないため、複製された記録は届きうる）
        await waitUntil(() => !active(), IMPAIRMENT_MS);
        for (const i of [1, 2, 3]) {
          await pair.client.send(Buffer.from(`c${i}`));
          await pair.server.send(Buffer.from(`s${i}`));
        }
        // Assert: 各方向のデータが 1 回ずつ、順に届く
        await waitUntil(
          () => seen.serverData.length >= 3 && seen.clientData.length >= 3,
          3_000,
        );
        await new Promise((r) => setTimeout(r, 400));
        expect(seen.serverData.map(String)).toEqual(["c1", "c2", "c3"]);
        expect(seen.clientData.map(String)).toEqual(["s1", "s2", "s3"]);
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
      } finally {
        for (const c of counts) {
          coverage.lost += c.lost;
          coverage.duplicated += c.duplicated;
          coverage.reordered += c.reordered;
        }
        coverage[scenario.certificate]++;
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    30_000,
  );

  test.skipIf(seedSelected)(
    "the seeds lost, duplicated and reordered datagrams with both certificate types",
    () => {
      // Assert: 乱択が損失・複製・順序入れ替えと両方の証明書の種類を実際に通った
      for (const key of [
        "lost",
        "duplicated",
        "reordered",
        "rsa",
        "ec",
      ] as const) {
        expect(coverage[key], key).toBeGreaterThan(0);
      }
    },
  );
});
