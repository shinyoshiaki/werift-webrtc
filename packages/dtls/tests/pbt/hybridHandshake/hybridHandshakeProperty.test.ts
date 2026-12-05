import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  CLIENT_HELLO,
  dtls13Options,
  epoch0FragmentCount,
  epoch0Messages,
  SERVER_HELLO,
  serverHelloKeyShare,
} from "../../hybrid13";
import { createDtlsPair, observeDtlsPair, waitUntil } from "../../utils";
import {
  drawHybridHandshakeScenario,
  epoch0RecordNumberReuses,
  GROUP_VARIANTS,
  HYBRID_MTUS,
  impairPath,
  oversizedDatagrams,
} from "./generator";

/**
 * DTLS 1.3 hybrid key exchange (X25519MLKEM768, 0x11ec) handshake under
 * random loss, duplication, reordering and re-fragmentation (RFC 9147 §5.8
 * retransmission, §4.2.1 record numbers): for a random `namedGroups` variant
 * (both hybrid-preferred, which needs a HelloRetryRequest for the hybrid
 * group; the same with `keyShareGroups` [X25519MLKEM768, X25519], which does
 * not; hybrid-preferred client × classic server; hybrid-required client ×
 * hybrid server; X25519-first client × hybrid-only server, which needs a
 * HelloRetryRequest), server `addressValidation`
 * ("dtls-cookie" stateless HRR or "none") and per-side `mtu` (200 / 290 / 400 / 1340 /
 * 1200, so the ~1.5 KB hybrid ClientHello and ~1.2 KB ServerHello span
 * several datagrams), with each direction impaired for the first 2 s (at most
 * 1..4 datagrams lost per direction, so retransmission recovers; epoch-0
 * handshake records re-cut into 40..400-byte fragments; half of the paths
 * repeat their first partial epoch-0 fragment 65..200 times, past the
 * reassembler's 64-range limit; the variant, the address validation and
 * both `mtu` values are chosen by the seed, so 8 consecutive seeds cover
 * every variant, both address validations and every client / server `mtu`,
 * and 25 consecutive seeds every (variant, mtu) and (client mtu, server mtu)
 * pair; see `drawHybridHandshakeScenario`),
 * - both sides connect without any error, once each, with the variant's
 *   group as `negotiatedGroup` on both sides, through a HelloRetryRequest
 *   for the group exactly when the variant needs one;
 * - application data sent each way after the impairment arrives once, in
 *   order;
 * - every datagram a side sends fits its own `mtu` (the hybrid ServerHello
 *   included);
 * - neither side sends one epoch-0 record number with two different
 *   contents (an unchanged retransmitted record may repeat).
 *
 * CI runs `WERIFT_DTLS_HYBRID_HANDSHAKE_SEEDS` (default 8) seeds from
 * `WERIFT_DTLS_HYBRID_HANDSHAKE_SEED` (default 1); real time, so it keeps the
 * package retry. A failing title prints the replay environment.
 */
/** HelloRetryRequests (selected_group set) among the epoch-0 ServerHellos the server sent. */
const groupRetries = (datagrams: readonly Buffer[]) =>
  epoch0Messages(datagrams, SERVER_HELLO).filter(
    (body) => serverHelloKeyShare(body)?.selectedGroup !== undefined,
  ).length;

describe("DTLS 1.3 hybrid key exchange handshake under random impairment (property)", () => {
  const { cases, title, seedSelected } = propertySeeds(
    "WERIFT_DTLS_HYBRID_HANDSHAKE",
    { seeds: 8 },
  );
  const coverage = new Map<string, number>();
  const count = (key: string, n = 1) =>
    coverage.set(key, (coverage.get(key) ?? 0) + n);
  const IMPAIRMENT_MS = 2_000;

  test.each(cases)(
    title(
      "connects with the expected group on both sides, delivers data, keeps datagrams within mtu and never reuses an epoch-0 record number",
    ),
    async ({ seed }) => {
      // Arrange: 乱数で選んだ namedGroups・address validation・mtu のペアと、最初の 2 秒だけ乱れる経路
      const random = seededRandom(seed);
      const scenario = drawHybridHandshakeScenario(random, seed);
      const variant = GROUP_VARIANTS[scenario.variant];
      const pair = createDtlsPair({
        client: dtls13Options(variant.client, {
          mtu: scenario.clientMtu,
          ...("keyShareGroups" in variant
            ? { keyShareGroups: variant.keyShareGroups }
            : {}),
        }),
        server: dtls13Options(variant.server, {
          mtu: scenario.serverMtu,
          addressValidation: scenario.addressValidation,
        }),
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
          20_000,
        );
        // Assert: エラーなく両側が接続し、両側が同じ想定どおりのグループを使う
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
        expect(seen.clientConnected && seen.serverConnected).toBe(true);
        expect(pair.client.negotiatedGroup).toBe(variant.expected);
        expect(pair.server.negotiatedGroup).toBe(variant.expected);
        // Assert: グループの HelloRetryRequest はバリアントが必要とするときだけ送られる
        expect(groupRetries(pair.serverTransport.sent) > 0).toBe(
          variant.groupRetry,
        );

        // Act: 経路の乱れが終わってから、遅れて届く datagram を処理させ、双方向に 3 件ずつ送る
        await waitUntil(() => !active(), IMPAIRMENT_MS);
        await new Promise((r) => setTimeout(r, 200));
        for (const i of [1, 2, 3]) {
          await pair.client.send(Buffer.from(`c${i}`));
          await pair.server.send(Buffer.from(`s${i}`));
        }
        // Assert: 各方向のデータが 1 回ずつ、順に届き、接続は各側 1 回だけ
        await waitUntil(
          () => seen.serverData.length >= 3 && seen.clientData.length >= 3,
          3_000,
        );
        await new Promise((r) => setTimeout(r, 200));
        expect(seen.serverData.map(String)).toEqual(["c1", "c2", "c3"]);
        expect(seen.clientData.map(String)).toEqual(["s1", "s2", "s3"]);
        expect(connects).toEqual({ client: 1, server: 1 });
        expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);

        // Assert: どちらの側も自分の mtu を超える datagram を送らない（hybrid の ServerHello を含む）
        expect(
          oversizedDatagrams(pair.clientTransport.sent, scenario.clientMtu),
        ).toEqual([]);
        expect(
          oversizedDatagrams(pair.serverTransport.sent, scenario.serverMtu),
        ).toEqual([]);

        // Assert: どちらの側も epoch-0 の record 番号を別の内容に使い回さない
        expect(epoch0RecordNumberReuses(pair.clientTransport.sent)).toEqual([]);
        expect(epoch0RecordNumberReuses(pair.serverTransport.sent)).toEqual([]);
      } finally {
        for (const c of counts) {
          count("lost", c.lost);
          count("duplicated", c.duplicated);
          count("reordered", c.reordered);
          count("refragmented", c.refragmented);
          count("duplicate burst", c.burst);
        }
        count(`variant ${scenario.variant}`);
        count(`addressValidation ${scenario.addressValidation}`);
        count(`client mtu ${scenario.clientMtu}`);
        count(`server mtu ${scenario.serverMtu}`);
        if (epoch0FragmentCount(pair.clientTransport.sent, CLIENT_HELLO) > 1) {
          count("fragmented ClientHello");
        }
        if (groupRetries(pair.serverTransport.sent) > 0) {
          count("HelloRetryRequest");
        }
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    40_000,
  );

  test.skipIf(seedSelected)(
    "the seeds lost, duplicated, burst-duplicated, reordered and re-fragmented datagrams across every variant and mtu",
    () => {
      const keys = [
        "lost",
        "duplicated",
        "reordered",
        "refragmented",
        "duplicate burst",
        "fragmented ClientHello",
        "HelloRetryRequest",
        ...Object.keys(GROUP_VARIANTS).map((v) => `variant ${v}`),
        "addressValidation dtls-cookie",
        "addressValidation none",
        ...HYBRID_MTUS.flatMap((mtu) => [
          `client mtu ${mtu}`,
          `server mtu ${mtu}`,
        ]),
      ];
      // Assert: 乱択が各種の乱れ・各 namedGroups の組み合わせ・HRR・断片化された ClientHello を実際に通った
      for (const key of keys) {
        expect(coverage.get(key) ?? 0, key).toBeGreaterThan(0);
      }
    },
  );
});
