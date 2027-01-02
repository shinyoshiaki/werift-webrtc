import { RtpHeader, RtpPacket } from "../../../rtp/src";
import {
  isMlDsa44Supported,
  RTCDtlsParameters,
  RTCDtlsTransport,
} from "../../src";
import { waitUntil } from "../utils";
import { sendRtpUntil } from "./dtlsHybridArrange";
import {
  addVideo,
  blockDtls,
  createPeerAuthenticationPeers,
  delayDtlsStart,
  holdDtlsStart,
  injectDatagram,
  negotiateRewriting,
} from "./dtlsPqAuthArrange";
import { transportStatsOf } from "./warpArrange";

/**
 * Experimental `PeerConfig.dtls.experimentalPeerAuthentication`: one-off sequences that
 * need a seam at one exact moment. Everything else is a property in
 * `tests/pbt/`: `peerAuthMatrix` (every pair of modes), `peerAuthConfiguration`
 * (constructor and `setConfiguration()`), `sdpHpkeTampering` (changed
 * descriptions), `sdpHpkeMedia` and `sdpHpkeRenegotiation`. The goals of the
 * feature are in `tests/peerAuthentication/acceptance.test.ts`.
 */
describe("PeerConfig.dtls.experimentalPeerAuthentication (experimental)", () => {
  test("the runtime of this suite supports ML-DSA-44", () => {
    // Assert: 持たない環境では接続テストが構築時エラーで失敗する (skip しない)
    expect(isMlDsa44Supported()).toBe(true);
  });

  test("ml-dsa-44: SRTP media does not flow while the DTLS handshake is blocked", async () => {
    // Arrange: 上のテストの対照。証明書方式では SRTP の鍵が DTLS から来る
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      "ml-dsa-44",
      "ml-dsa-44",
    );
    try {
      const at1 = addVideo(pc1);
      const at2 = addVideo(pc2);
      for (const pc of [pc1, pc2]) blockDtls(pc);

      // Act: DTLS を止めたまま交渉し、映像を送り続ける
      await negotiateRewriting(pc1, pc2);
      const sent = sendRtpUntil(at1.track, "x", at2.received, 2_000);

      // Assert: 届かない
      await expect(sent).rejects.toThrow(/was not received/);
    } finally {
      await close();
    }
  }, 30_000);

  test.each([
    ["drop", 0, 2],
    ["buffer", 2, 0],
  ] as const)(
    "sdp-hpke-preferred that fell back to a certificate follows warp.earlyMediaPolicy %s",
    async (earlyMediaPolicy, buffered, dropped) => {
      // Arrange: classic の相手と交渉し、DTLS の開始と完了を止める
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        undefined,
        { warp: { earlyMediaPolicy } },
      );
      try {
        addVideo(pc1);
        blockDtls(pc1);
        const { transport, release, requested } = holdDtlsStart(pc1);
        await negotiateRewriting(pc1, pc2);
        await waitUntil(requested, "ICE did not connect");
        const rtp = new RtpPacket(
          new RtpHeader({ sequenceNumber: 1 }),
          Buffer.alloc(32),
        ).serialize();

        // Act: 開始の前と、認証前の handshake 中に 1 つずつ届く
        injectDatagram(transport, rtp);
        release();
        await waitUntil(() => !!transport.dtls, "DTLS did not start");
        injectDatagram(transport, rtp);

        // Assert: 保持は HPKE の answer を待つ間だけで、以後は設定に従う
        expect(await transportStatsOf(pc1)).toMatchObject({
          dtlsState: "connecting",
          warpEarlyBufferedPackets: buffered,
          warpEarlyDroppedPackets: dropped,
        });
      } finally {
        await close();
      }
    },
    30_000,
  );

  test.each([
    ["the DTLS transport is stopped", "transport"],
    ["the RTCPeerConnection is closed", "connection"],
  ] as const)(
    "when %s in the handler of early SRTP, no DTLS socket is created and no more is delivered",
    async (_name, closes) => {
      // Arrange: answerer の開始を遅らせ、最初の RTP を受けた handler の中で停止する
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        let delivered = 0;
        let stopping: Promise<unknown> | undefined;
        const { transport, release, sendEarly } = await delayDtlsStart(
          pc1,
          pc2,
          () => {
            delivered++;
            stopping ??=
              closes === "transport" ? transport.stop() : pc2.close();
          },
        );
        await sendEarly(["first", "second", "third"]);

        // Act: 開始して、保持していた SRTP の配送中に停止させる
        release();
        await waitUntil(() => !!stopping, "the early SRTP was not delivered");
        await stopping;
        await new Promise((resolve) => setTimeout(resolve, 500));

        // Assert: 停止したままで、残りは配送されない
        expect(delivered).toBe(1);
        expect(transport.state).toBe("closed");
        // Assert: DTLS は始まらず、消去済みの PSK で相手を失敗させることもない
        expect(transport.dtls).toBeUndefined();
        expect(pc1.dtlsTransports[0].state).toBe("connecting");
      } finally {
        await close();
      }
    },
    30_000,
  );

  test("sdp-hpke-required: a transport without SDP HPKE keys refuses to start with a fingerprint", async () => {
    // Arrange: 交渉を経ずに、fingerprint だけを受け取った transport
    const { pc1, close } = createPeerAuthenticationPeers(
      "sdp-hpke-required",
      "sdp-hpke-required",
    );
    try {
      pc1.createDataChannel("dc");
      const [transport] = pc1.dtlsTransports;
      const certificate = await RTCDtlsTransport.generateCertificate();
      transport.setRemoteParams(
        new RTCDtlsParameters(certificate.getFingerprints(), "client"),
      );

      // Act / Assert: HPKE の鍵がなければ開始を拒否し、証明書では認証しない
      await expect(transport.start()).rejects.toThrow(/no SDP HPKE keys/);
      expect(transport.state).toBe("new");
    } finally {
      await close();
    }
  });
});
