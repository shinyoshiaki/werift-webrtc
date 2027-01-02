import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  type DtlsPeerAuthentication,
  DtlsVersion,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../../src";
import type { SdpHpkeKeys } from "../../../src/transport/sdp-hpke";
import { roundTrip } from "../../integrate/dtlsHybridArrange";
import {
  addNumberedVideo,
  exchangeMedia,
  expectNeverConnected,
  fingerprintAdder,
  hasFingerprint,
  hpkeFormsOf,
  isErased,
  keyBytesOf,
  negotiateRewriting,
  peerAuthenticationConfig,
} from "../../integrate/dtlsPqAuthArrange";
import { transportStatsOf } from "../../integrate/warpArrange";
import {
  exchangeOfferAnswer,
  waitForConnectionState,
  waitUntil,
} from "../../utils";

/**
 * Every pair of `dtls.experimentalPeerAuthentication` modes (experimental) between two
 * PeerConnections on real sockets, plus the ML-DSA modes against a peer that
 * only has DTLS 1.2. {@link expectedOf} is the whole compatibility rule:
 * - both use SDP HPKE: connected with the PSK; the first offer has
 *   `a=hpke:pk` (and a fingerprint only when `preferred`), its answer
 *   `a=hpke:enc`, every later description `a=hpke:existing`, none of these a
 *   fingerprint;
 * - only one uses it and is `required`: the description without `a=hpke` is
 *   rejected although it has a fingerprint, and nothing starts;
 * - otherwise the certificates decide (`preferred` has an ECDSA one): equal
 *   kinds connect with that kind and without `a=hpke` in any local
 *   description, different kinds never connect.
 *
 * A connection carries a DataChannel and media both ways, also when media
 * follows in a later offer of either side, when an answered offer was rolled
 * back first (the keys of that answer are erased by `close()`), when the mode
 * was configured after a `createOffer()`, and with SPED for the modes that
 * allow it.
 *
 * The seed picks the pair, so `PAIRS.length` consecutive seeds cover all. CI
 * runs `WERIFT_PEER_AUTH_MATRIX_SEEDS` (default: one per pair) seeds from
 * `WERIFT_PEER_AUTH_MATRIX_SEED` (default 1). Real sockets and time: the
 * package's retry applies.
 */
const MODES = [
  "classic",
  "ml-dsa-44",
  "ml-dsa-44-unsigned",
  "sdp-hpke-preferred",
  "sdp-hpke-required",
] as const satisfies readonly DtlsPeerAuthentication[];
type Side = DtlsPeerAuthentication | "DTLS 1.2";

const PAIRS: readonly (readonly [Side, Side])[] = [
  ...MODES.flatMap((a) => MODES.map((b) => [a, b] as const)),
  ["ml-dsa-44", "DTLS 1.2"],
  ["DTLS 1.2", "ml-dsa-44-unsigned"],
];

const usesHpke = (side: Side) => side.startsWith("sdp-hpke");
const certificateOf = (side: Side) =>
  side.startsWith("ml-dsa-44") ? "mldsa44" : "ecdsa_secp256r1_sha256";

const expectedOf = (offerer: Side, answerer: Side) => {
  if (usesHpke(offerer) && usesHpke(answerer)) return "psk";
  if (answerer === "sdp-hpke-required") return "offer rejected";
  if (offerer === "sdp-hpke-required") return "answer rejected";
  return certificateOf(offerer) === certificateOf(answerer)
    ? certificateOf(offerer)
    : "never connects";
};

const configOf = (side: Side, extra: RTCPeerConnectionConfig = {}) =>
  side === "DTLS 1.2"
    ? peerAuthenticationConfig(undefined, {
        dtls: { protocolVersions: [DtlsVersion.V1_2], keyExchange: "classic" },
      })
    : peerAuthenticationConfig(side, extra);

const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_PEER_AUTH_MATRIX",
  { seeds: PAIRS.length },
);

/** What the seeds exercised: the property is vacuous without them. */
const coverage: Record<string, number> = {
  psk: 0,
  mldsa44: 0,
  ecdsa_secp256r1_sha256: 0,
  "offer rejected": 0,
  "answer rejected": 0,
  "never connects": 0,
  sped: 0,
  "media later": 0,
  "rolled back with keys": 0,
  "mode changed": 0,
};

describe("dtls.experimentalPeerAuthentication mode pairs (property)", () => {
  test.each(cases)(
    title("a pair connects with the expected authentication, or not at all"),
    async ({ seed }) => {
      // Arrange: seed で方式の組、乱数で SPED・方式の変更・rollback・メディアの時期を選ぶ
      const random = seededRandom(seed);
      const index = (((seed - 1) % PAIRS.length) + PAIRS.length) % PAIRS.length;
      const pair = PAIRS[index];
      const expected = expectedOf(...pair);
      const connects = ["psk", "mldsa44", "ecdsa_secp256r1_sha256"].includes(
        expected,
      );
      coverage[expected]++;
      const sped = !pair.some(usesHpke) && connects && random.chance(0.4);
      if (sped) coverage.sped++;
      const log = [`${pair.join(" × ")}${sped ? " with SPED" : ""}`];
      const pcs: RTCPeerConnection[] = [];
      for (const side of pair) {
        // 別の方式で createOffer まで進めてから、目的の方式に変えることがある
        const changes = side !== "DTLS 1.2" && !sped && random.chance(0.4);
        const first = changes ? random.pick(MODES) : side;
        const pc = new RTCPeerConnection(configOf(first, sped ? { sped } : {}));
        pcs.push(pc);
        if (!changes) continue;
        coverage["mode changed"]++;
        log.push(`${pcs.length - 1} was ${first}`);
        const offer = pc.createOffer();
        if (random.chance(0.5)) await offer;
        pc.setConfiguration({ dtls: { experimentalPeerAuthentication: side } });
        await offer;
      }
      let [offerer, answerer] = pcs;
      const erasedOnClose: Buffer[] = [];
      try {
        let dc = offerer.createDataChannel("dc");
        const mediaLater = connects && random.chance(0.4);
        if (mediaLater) coverage["media later"]++;
        let media = mediaLater
          ? undefined
          : ([addNumberedVideo(offerer), addNumberedVideo(answerer)] as const);

        if (connects && random.chance(0.4)) {
          // Act: answer まで作った offer を双方で rollback し、逆向きにやり直すことがある
          log.push("rollback");
          await offerer.setLocalDescription(await offerer.createOffer());
          await answerer.setRemoteDescription(offerer.localDescription!);
          await answerer.createAnswer();
          if (expected === "psk") {
            const { keys } = (
              answerer as unknown as {
                secureManager: {
                  hpke: { prepared: { keys: Required<SdpHpkeKeys> } };
                };
              }
            ).secureManager.hpke.prepared;
            erasedOnClose.push(...keyBytesOf(keys));
            expect(erasedOnClose.some(isErased)).toBe(false);
            coverage["rolled back with keys"]++;
          }
          await offerer.setLocalDescription({ type: "rollback" });
          await answerer.setRemoteDescription({ type: "rollback" } as never);
          if (random.chance(0.5)) {
            [offerer, answerer] = [answerer, offerer];
            dc = offerer.createDataChannel("dc");
            if (media) media = [media[1], media[0]];
          }
        }
        const offererSide = pair[pcs.indexOf(offerer)];
        const opened = new Promise<typeof dc>((resolve) => {
          answerer.onDataChannel.subscribe(resolve);
        });

        // Act: 交渉する。required の offer には、従来方式の相手が受理できる fingerprint を足す
        const negotiation = negotiateRewriting(
          offerer,
          answerer,
          expected === "answer rejected"
            ? { offer: await fingerprintAdder() }
            : {},
        );

        if (expected === "offer rejected" || expected === "answer rejected") {
          // Assert: fingerprint があっても受理せず、状態も transport も変わらない
          await expect(negotiation, log.join("\n")).rejects.toThrow(
            /sdp-hpke-required/,
          );
          expect(answerer.signalingState).toBe("stable");
          expect(offerer.signalingState).toBe("have-local-offer");
          expect(offerer.dtlsTransports[0].state).toBe("new");
          expect(hasFingerprint(offerer.localDescription!.sdp)).toBe(
            offererSide !== "sdp-hpke-required",
          );
          return;
        }
        const first = await negotiation;

        // Assert: a=hpke と fingerprint は、方式どおりの側にだけ載る
        expect(hpkeFormsOf(first.offer), log.join("\n")).toEqual(
          usesHpke(offererSide) ? ["pk", "srtp"] : [],
        );
        expect(hasFingerprint(first.offer)).toBe(
          offererSide !== "sdp-hpke-required",
        );
        expect(hpkeFormsOf(first.answer)).toEqual(
          expected === "psk" ? ["enc", "srtp"] : [],
        );
        expect(hasFingerprint(first.answer)).toBe(expected !== "psk");
        if (!usesHpke(pair[pcs.indexOf(answerer)])) {
          expect(hpkeFormsOf(answerer.remoteDescription!.sdp)).toEqual([]);
        }

        if (expected === "never connects") {
          // Assert: 弱い方式へ切り替わらず、接続しない
          await expectNeverConnected(...pcs);
          return;
        }

        // Act: 接続後に、どちらかの側から交渉し直す（映像を後から足すこともある）
        for (const pc of pcs) {
          await waitForConnectionState(pc, "connected", 15_000);
        }
        await waitUntil(
          () => dc.readyState === "open",
          "the DataChannel did not open",
        );
        media ??= [addNumberedVideo(offerer), addNumberedVideo(answerer)];
        const [next, other] = random.chance(0.5)
          ? [offerer, answerer]
          : [answerer, offerer];
        await exchangeOfferAnswer(next, other);

        // Assert: PSK の接続は既存の鍵を指し、それ以外は fingerprint のまま
        for (const pc of pcs) {
          const { sdp } = pc.localDescription!;
          expect(hpkeFormsOf(sdp), log.join("\n")).toEqual(
            expected === "psk" ? ["existing", "srtp"] : [],
          );
          expect(hasFingerprint(sdp)).toBe(expected !== "psk");
        }

        // Assert: メディアとデータが双方向に届く
        await exchangeMedia(...media, "media");
        const far = await opened;
        expect(await roundTrip(dc, far, "ping")).toBe("ping");
        expect(await roundTrip(far, dc, "pong")).toBe("pong");

        // Assert: stats が、期待した相手認証と DTLS 1.3 を示す
        for (const pc of pcs) {
          expect(await transportStatsOf(pc), log.join("\n")).toMatchObject({
            dtlsState: "connected",
            tlsVersion: "DTLS 1.3",
            warpTlsGroup: "X25519MLKEM768",
            warpPeerAuthentication: expected,
            srtpCipher: "AEAD_AES_128_GCM",
          });
        }
      } finally {
        await Promise.allSettled(pcs.map((pc) => pc.close()));
      }

      // Assert: 適用されなかった answer の鍵も、close() で 0 に上書きされている
      expect(erasedOnClose.every(isErased)).toBe(true);
    },
    45_000,
  );

  // Assert: どの結果と状況も実際に通った
  test.skipIf(seedSelected)("the seeds reach every outcome", () => {
    for (const [situation, count] of Object.entries(coverage)) {
      expect(count, situation).toBeGreaterThan(0);
    }
  });
});
