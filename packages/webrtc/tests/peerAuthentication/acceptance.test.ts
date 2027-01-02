import { describe, expect, test } from "vitest";

import { roundTrip } from "../integrate/dtlsHybridArrange";
import {
  addNumberedVideo,
  blockDtls,
  createPeerAuthenticationPeers,
  exchangeMedia,
  expectNeverConnected,
  hasFingerprint,
  hpkeFormsOf,
  negotiateRewriting,
} from "../integrate/dtlsPqAuthArrange";
import { transportStatsOf } from "../integrate/warpArrange";
import { createDataChannelPair, waitUntil } from "../utils";

/**
 * Acceptance test of ticket fe858420: the DTLS peer could only be
 * authenticated with ECDSA / RSA certificates; now an explicit
 * `dtls.experimentalPeerAuthentication` authenticates it with ML-DSA-44 or with a PSK from
 * SDP HPKE, never falls back silently, and omitting it changes nothing.
 * Two PeerConnections on real sockets.
 */
const options = { timeout: 20_000 };
describe("acceptance: post-quantum peer authentication", options, () => {
  test.each([
    {
      mode: undefined,
      authentication: "ecdsa_secp256r1_sha256",
      offer: { hpke: [], fingerprint: true },
    },
    {
      mode: "ml-dsa-44",
      authentication: "mldsa44",
      offer: { hpke: [], fingerprint: true },
    },
    {
      mode: "ml-dsa-44-unsigned",
      authentication: "mldsa44",
      offer: { hpke: [], fingerprint: true },
    },
    {
      mode: "sdp-hpke-required",
      authentication: "psk",
      offer: { hpke: ["pk", "srtp"], fingerprint: false },
    },
  ] as const)(
    "($mode) 6章: 指定した方式 ($authentication) で相手を認証し、メディアと DataChannel が双方向に届く",
    async ({ mode, authentication, offer }) => {
      const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
      const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;

      try {
        // Act: 双方に同じ方式を指定して接続する。
        const [dc1, dc2] = await createDataChannelPair(undefined, pc1, pc2);

        // Assert: 両側とも、指定どおりの方式で相手を認証している (省略時は従来の ECDSA)。
        for (const pc of [pc1, pc2]) {
          const stats = await transportStatsOf(pc);
          expect(stats.warpPeerAuthentication).toBe(authentication);
        }

        // Assert: SDP が変わるのは SDP HPKE を指定したときだけ。
        const { sdp } = pc1.localDescription!;
        expect({
          hpke: hpkeFormsOf(sdp),
          fingerprint: hasFingerprint(sdp),
        }).toEqual(offer);

        // Assert: SRTP のメディアと DataChannel のデータが双方向に届く。
        await exchangeMedia(...media, "media");
        expect(await roundTrip(dc1, dc2, "ping")).toBe("ping");
        expect(await roundTrip(dc2, dc1, "pong")).toBe("pong");
      } finally {
        await close();
      }
    },
  );

  test.each(["ml-dsa-44", "ml-dsa-44-unsigned"] as const)(
    "(%s) 6章: 相手が ECDSA しか持たなければ、ECDSA に切り替わらず失敗する",
    async (mode) => {
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        mode,
        undefined,
      );

      try {
        // Act: 従来方式の相手と交渉し、DTLS を始める。
        pc1.createDataChannel("dc");
        await negotiateRewriting(pc1, pc2);

        // Assert: どちらも接続せず、相手を認証済みとも報告しない。
        await expectNeverConnected(pc1, pc2);
      } finally {
        await close();
      }
    },
  );

  test("(sdp-hpke-required) 6章: offer に a=hpke がなければ、有効な fingerprint があっても受理しない", async () => {
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      undefined,
      "sdp-hpke-required",
    );

    try {
      // Act: 従来方式の相手の offer を受け取る。
      pc1.createDataChannel("dc");
      const negotiation = negotiateRewriting(pc1, pc2);

      // Assert: 従来の DTLS-SRTP に切り替わらず、交渉の時点で拒否する。
      await expect(negotiation).rejects.toThrow(/sdp-hpke-required/);
      expect(hasFingerprint(pc1.localDescription!.sdp)).toBe(true);
      expect(pc2.signalingState).toBe("stable");
    } finally {
      await close();
    }
  });

  test("(sdp-hpke-required) 6章: メディアは DTLS の完了を待たずに双方向へ流れ、DataChannel は DTLS の完了後に開く", async () => {
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      "sdp-hpke-required",
      "sdp-hpke-required",
    );

    try {
      // Act: 双方の DTLS を止めたまま交渉する。
      const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;
      const dc = pc1.createDataChannel("dc");
      const blocks = [blockDtls(pc1), blockDtls(pc2)];
      await negotiateRewriting(pc1, pc2);

      // Assert: DTLS が未完了でも、メディアが双方向に届く。
      await exchangeMedia(...media, "before DTLS");
      for (const pc of [pc1, pc2]) {
        expect(pc.dtlsTransports[0].state).toBe("connecting");
      }
      expect(dc.readyState).toBe("connecting");

      // Act: DTLS を通す。
      for (const { release } of blocks) release();

      // Assert: DTLS が完了し、DataChannel が開く。
      await waitUntil(() => dc.readyState === "open", "dc did not open");
    } finally {
      await close();
    }
  });
});
