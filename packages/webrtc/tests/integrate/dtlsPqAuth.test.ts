import { RtpHeader, RtpPacket } from "../../../rtp/src";
import {
  type DtlsPeerAuthentication,
  DtlsVersion,
  isMlDsa44Supported,
  RTCDtlsParameters,
  RTCDtlsTransport,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../src";
import type { SdpHpkeKeys } from "../../src/transport/sdp-hpke";
import {
  createLocalPeerConnection,
  exchangeOfferAnswer,
  waitForConnectionState,
  waitUntil,
} from "../utils";
import {
  connectWithMediaAndDataChannel,
  roundTrip,
  sendRtpUntil,
} from "./dtlsHybridArrange";
import {
  addNumberedVideo,
  addUnsupportedMedia,
  addVideo,
  blockDtls,
  corruptHpkeKey,
  createPeerAuthenticationPeers,
  delayDtlsStart,
  exchangeMedia,
  hasFingerprint,
  holdDtlsStart,
  hpkeFormsOf,
  injectDatagram,
  negotiateRewriting,
  peerAuthenticationConfig,
  removeLines,
  trickleAfterDescription,
} from "./dtlsPqAuthArrange";
import { transportStatsOf } from "./warpArrange";

/**
 * Experimental `PeerConfig.dtls.peerAuthentication`: ML-DSA-44 certificates
 * and SDP HPKE + external PSK between werift PeerConnections, and that no
 * mode ever continues with ECDSA / DTLS-SRTP where it must fail.
 */
const PEER_AUTHENTICATION = {
  "ml-dsa-44": "mldsa44",
  "ml-dsa-44-unsigned": "mldsa44",
  "sdp-hpke-preferred": "psk",
  "sdp-hpke-required": "psk",
} as const;
const MODES = Object.keys(
  PEER_AUTHENTICATION,
) as (keyof typeof PEER_AUTHENTICATION)[];
const MODES_WITH_CLASSIC = ["classic", ...MODES] as const;

/**
 * The side that detects the mismatch fails. The other one may still be
 * retransmitting (DTLS ignores unauthenticated plaintext alerts), but neither
 * connects nor reports an authenticated peer.
 */
const expectNeverConnected = async (
  pc1: RTCPeerConnection,
  pc2: RTCPeerConnection,
) => {
  const peers = [pc1, pc2];
  await Promise.any(
    peers.map((pc) => waitForConnectionState(pc, "failed", 10_000)),
  );
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  for (const pc of peers) {
    expect(["failed", "connecting"]).toContain(pc.connectionState);
    expect(["failed", "connecting"]).toContain(pc.dtlsTransports[0].state);
    expect((await transportStatsOf(pc)).warpPeerAuthentication).toBeUndefined();
  }
};

describe("PeerConfig.dtls.peerAuthentication (experimental)", () => {
  test("the runtime of this suite supports ML-DSA-44", () => {
    // Assert: 持たない環境では接続テストが構築時エラーで失敗する (skip しない)
    expect(isMlDsa44Supported()).toBe(true);
  });

  test.each(MODES)(
    "%s: DataChannel and SRTP media connect",
    async (mode) => {
      // Arrange: 双方が同じ方式
      const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
      try {
        // Act: メディアと DataChannel を接続して双方向に送る
        const { dc1, dc2, track1, track2, receivedBy1, receivedBy2 } =
          await connectWithMediaAndDataChannel(pc1, pc2);
        const messages = [
          await roundTrip(dc1, dc2, "ping"),
          await roundTrip(dc2, dc1, "pong"),
        ];
        const rtp = [
          await sendRtpUntil(track1, "from-pc1", receivedBy2),
          await sendRtpUntil(track2, "from-pc2", receivedBy1),
        ];

        // Assert: 双方向に届き、stats が方式どおりの相手認証と DTLS 1.3 を示す
        expect(messages).toEqual(["ping", "pong"]);
        expect(rtp.map(String)).toEqual(["from-pc1", "from-pc2"]);
        for (const pc of [pc1, pc2]) {
          expect(await transportStatsOf(pc)).toMatchObject({
            dtlsState: "connected",
            tlsVersion: "DTLS 1.3",
            warpTlsGroup: "X25519MLKEM768",
            warpPeerAuthentication: PEER_AUTHENTICATION[mode],
            srtpCipher: "AEAD_AES_128_GCM",
          });
        }
      } finally {
        await close();
      }
    },
    30_000,
  );

  test("ml-dsa-44 with SPED: DataChannel and SRTP media connect", async () => {
    // Arrange: ML-DSA の証明書を ICE Binding (SPED) で運ぶ
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      "ml-dsa-44",
      "ml-dsa-44",
      { sped: true },
    );
    try {
      // Act: SPED で接続し、DataChannel で 1 往復送る
      const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
      const message = await roundTrip(dc1, dc2, "sped");

      // Assert: データが届き、SPED でも相手を ML-DSA で認証している
      expect(message).toBe("sped");
      expect((await transportStatsOf(pc1)).warpPeerAuthentication).toBe(
        "mldsa44",
      );
    } finally {
      await close();
    }
  }, 30_000);

  test("without the option the SDP has no a=hpke and an ECDSA peer is reported", async () => {
    // Arrange: 実験オプションなし（DTLS 1.3）
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      undefined,
      undefined,
    );
    try {
      // Act: DataChannel だけで交渉し、接続する
      pc1.createDataChannel("dc");
      const { offer, answer } = await negotiateRewriting(pc1, pc2);
      await waitForConnectionState(pc1, "connected", 10_000);

      // Assert: SDP は従来どおり fingerprint だけで、証明書は ECDSA
      for (const sdp of [offer, answer]) {
        expect(hpkeFormsOf(sdp)).toEqual([]);
        expect(hasFingerprint(sdp)).toBe(true);
      }
      expect((await transportStatsOf(pc1)).warpPeerAuthentication).toBe(
        "ecdsa_secp256r1_sha256",
      );
    } finally {
      await close();
    }
  }, 30_000);

  test("a classic peer ignores a=hpke lines and does not repeat them", async () => {
    // Arrange: preferred の offer を、オプションなしの peer が受ける
    const { pc1, pc2, close } = createPeerAuthenticationPeers(
      "sdp-hpke-preferred",
      undefined,
    );
    try {
      // Act: classic の peer を相手に交渉する
      pc1.createDataChannel("dc");
      const { offer } = await negotiateRewriting(pc1, pc2);

      // Assert: offer には pk と srtp があり、classic 側の description には現れない
      expect(hpkeFormsOf(offer)).toEqual(["pk", "srtp"]);
      expect(hpkeFormsOf(pc2.remoteDescription!.sdp)).toEqual([]);
      expect(hpkeFormsOf(pc2.localDescription!.sdp)).toEqual([]);
    } finally {
      await close();
    }
  });

  describe("failure instead of a switch to ECDSA / DTLS-SRTP", () => {
    test.each([
      ["ml-dsa-44", undefined],
      [undefined, "ml-dsa-44"],
      ["ml-dsa-44-unsigned", undefined],
      [undefined, "ml-dsa-44-unsigned"],
    ] as const)(
      "ML-DSA against an ECDSA peer (%s offerer × %s answerer) fails and never connects",
      async (a, b) => {
        // Arrange: 片側だけが ML-DSA-44
        const { pc1, pc2, close } = createPeerAuthenticationPeers(a, b);
        try {
          // Act: SDP を交渉し、DTLS を始めさせる
          pc1.createDataChannel("dc");
          await negotiateRewriting(pc1, pc2);

          // Assert: ECDSA で続行せず、接続しない
          await expectNeverConnected(pc1, pc2);
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("ML-DSA against a DTLS 1.2-only peer fails and never connects", async () => {
      // Arrange: 相手は DTLS 1.2 だけの既定構成
      const pc1 = new RTCPeerConnection(peerAuthenticationConfig("ml-dsa-44"));
      const pc2 = createLocalPeerConnection({
        dtls: { protocolVersions: [DtlsVersion.V1_2] },
      });
      try {
        // Act: SDP を交渉し、DTLS を始めさせる
        pc1.createDataChannel("dc");
        await negotiateRewriting(pc1, pc2);

        // Assert: DTLS 1.2 の ECDSA 認証へ下がらない
        await waitForConnectionState(pc1, "failed", 15_000);
        expect(pc1.dtlsTransports[0].state).toBe("failed");
        expect(pc2.connectionState).not.toBe("connected");
      } finally {
        await Promise.allSettled([pc1.close(), pc2.close()]);
      }
    }, 30_000);

    test.each([
      ["the public key in the offer", { offer: corruptHpkeKey("pk") }],
      [
        "the encapsulated secret in the answer",
        { answer: corruptHpkeKey("enc") },
      ],
      [
        "the SRTP profile list in the offer",
        {
          offer: (sdp: string) =>
            sdp.replace("SRTP_AEAD_AES_128_GCM SRTP_", "SRTP_"),
        },
      ],
    ])(
      "sdp-hpke with %s changed on the signaling path never delivers media or data",
      async (name, rewrite) => {
        // Arrange: 経路上の改変で両側の鍵が食い違う
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-preferred",
          "sdp-hpke-preferred",
        );
        try {
          const media = addVideo(pc1);
          const remote = addVideo(pc2);
          let received = 0;
          void media.received.then(() => received++);
          void remote.received.then(() => received++);
          pc1.createDataChannel("dc");

          // Act: 改変した SDP で交渉し、メディアを送り続ける
          await negotiateRewriting(pc1, pc2, rewrite);
          const flood = sendRtpUntil(
            media.track,
            "x",
            remote.received,
            2_000,
          ).catch(() => undefined);

          if (name.startsWith("the SRTP profile")) {
            // Assert: PSK は一致するため DTLS は成立するが、SRTP の鍵は食い違い、届かない
            await flood;
          } else {
            // Assert: PSK の binder が一致せず、DTLS-SRTP へも切り替わらない
            await expectNeverConnected(pc1, pc2);
            await flood;
          }
          expect(received).toBe(0);
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("sdp-hpke-required rejects an answer without a=hpke:enc and stays in have-local-offer", async () => {
      // Arrange: 相手は a=hpke を知らないが、offer の fingerprint は補ってやる
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        undefined,
      );
      try {
        pc1.createDataChannel("dc");
        const fingerprint = (
          await RTCDtlsTransport.generateCertificate()
        ).getFingerprints()[0];

        // Act: classic の answer を適用する
        const negotiation = negotiateRewriting(pc1, pc2, {
          offer: (sdp) =>
            sdp.replace(
              /^a=setup:/m,
              `a=fingerprint:${fingerprint.algorithm} ${fingerprint.value}\r\na=setup:`,
            ),
        });

        // Assert: fingerprint があっても受理せず、状態も transport も変わらない
        await expect(negotiation).rejects.toThrow(/sdp-hpke-required/);
        expect(pc1.signalingState).toBe("have-local-offer");
        expect(pc1.dtlsTransports[0].state).toBe("new");
        expect(hasFingerprint(pc1.localDescription!.sdp)).toBe(false);
      } finally {
        await close();
      }
    });

    test("sdp-hpke-required rejects an offer without a=hpke:pk", async () => {
      // Arrange: 相手は従来方式で、offer に a=hpke がない
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        undefined,
        "sdp-hpke-required",
      );
      try {
        pc1.createDataChannel("dc");

        // Act / Assert: 有効な fingerprint があっても受理しない
        await expect(negotiateRewriting(pc1, pc2)).rejects.toThrow(
          /sdp-hpke-required/,
        );
        expect(pc2.signalingState).toBe("stable");
      } finally {
        await close();
      }
    });

    test("an answer whose a=hpke lines were removed is rejected: it has no fingerprint to fall back to", async () => {
      // Arrange: preferred 同士。answerer は HPKE を選び、answer に fingerprint を載せない
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-preferred",
      );
      try {
        pc1.createDataChannel("dc");

        // Act: 経路上で answer の a=hpke を取り除く
        const negotiation = negotiateRewriting(pc1, pc2, {
          answer: removeLines(/^a=hpke:/),
        });

        // Assert: 相手を認証できない answer として拒否し、DTLS を始めない
        await expect(negotiation).rejects.toThrow(/cannot be authenticated/);
        expect(pc1.signalingState).toBe("have-local-offer");
        expect(pc1.dtlsTransports[0].state).toBe("new");
      } finally {
        await close();
      }
    });

    const malformed: [string, (sdp: string) => string, RegExp][] = [
      [
        "a repeated enc",
        (sdp) => sdp.replace(/^(a=hpke:enc .*)$/m, "$1\r\n$1"),
        /unexpected/,
      ],
      [
        "an unknown tag",
        (sdp) => sdp.replace("a=hpke:enc 1 ", "a=hpke:enc 2 "),
        /malformed/,
      ],
      [
        "another KDF",
        (sdp) => sdp.replace("HKDF-SHA256", "SHAKE256"),
        /malformed/,
      ],
      [
        "a truncated enc",
        (sdp) => sdp.replace(/^(a=hpke:enc .*).{4}$/m, "$1"),
        /malformed/,
      ],
      [
        "an unoffered SRTP profile",
        (sdp) =>
          sdp.replace(
            /^a=hpke:srtp .*$/m,
            "a=hpke:srtp SRTP_NULL_HMAC_SHA1_80",
          ),
        /not offered/,
      ],
      ["srtp without enc", removeLines(/^a=hpke:enc/), /without a=hpke:enc/],
      [
        "pk in the answer",
        (sdp) => sdp.replace("a=hpke:enc", "a=hpke:pk"),
        /unexpected/,
      ],
      [
        "an unknown form",
        (sdp) => sdp.replace("a=hpke:srtp", "a=hpke:other"),
        /invalid/,
      ],
    ];
    test.each(malformed)(
      "an answer with %s is rejected, and the correct answer still connects",
      async (_name, rewrite, message) => {
        // Arrange: 正しい answer まで用意する
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-preferred",
          "sdp-hpke-preferred",
        );
        try {
          pc1.createDataChannel("dc");

          // Act: 壊した answer を適用する
          const negotiation = negotiateRewriting(pc1, pc2, { answer: rewrite });

          // Assert: 拒否し、秘密鍵は使われていないので正しい answer で接続できる
          await expect(negotiation).rejects.toThrow(message);
          expect(pc1.signalingState).toBe("have-local-offer");
          await pc1.setRemoteDescription(pc2.localDescription!);
          await waitForConnectionState(pc1, "connected", 10_000);
        } finally {
          await close();
        }
      },
      30_000,
    );
  });

  describe("sdp-hpke negotiation", () => {
    test("the offer keeps its fingerprint only in preferred mode, the answer and later descriptions have none", async () => {
      // Arrange: offerer は preferred、answerer は required
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-required",
      );
      try {
        // Act: 初回と、2 回目（向きを逆にした）の offer / answer
        pc1.createDataChannel("dc");
        const first = await negotiateRewriting(pc1, pc2);
        await waitForConnectionState(pc1, "connected", 10_000);
        await exchangeOfferAnswer(pc2, pc1);

        // Assert: 初回は pk / enc、以後は existing だけで fingerprint はない
        expect(hpkeFormsOf(first.offer)).toEqual(["pk", "srtp"]);
        expect(hasFingerprint(first.offer)).toBe(true);
        expect(hpkeFormsOf(first.answer)).toEqual(["enc", "srtp"]);
        expect(hasFingerprint(first.answer)).toBe(false);
        for (const pc of [pc1, pc2]) {
          const { sdp } = pc.localDescription!;
          expect(hpkeFormsOf(sdp)).toEqual(["existing", "srtp"]);
          expect(hasFingerprint(sdp)).toBe(false);
        }
      } finally {
        await close();
      }
    }, 30_000);

    test.each([
      ["sdp-hpke-preferred", undefined],
      [undefined, "sdp-hpke-preferred"],
    ] as const)(
      "preferred with a peer that does not use a=hpke (%s × %s) stays on DTLS-SRTP, also in a later offer",
      async (a, b) => {
        // Arrange: 片側だけが preferred
        const { pc1, pc2, close } = createPeerAuthenticationPeers(a, b);
        try {
          // Act: 接続し、もう一度交渉する
          const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
          await exchangeOfferAnswer(pc1, pc2);
          const message = await roundTrip(dc1, dc2, "classic");

          // Assert: 明示した fallback だけが起き、以後 a=hpke は現れない
          expect(message).toBe("classic");
          for (const pc of [pc1, pc2]) {
            expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
              "ecdsa_secp256r1_sha256",
            );
            expect(hpkeFormsOf(pc.localDescription!.sdp)).toEqual([]);
            expect(hasFingerprint(pc.localDescription!.sdp)).toBe(true);
          }
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("sdp-hpke: SRTP media flows while the DTLS handshake is still blocked", async () => {
      // Arrange: 双方の DTLS datagram を止め、SRTP と STUN だけを通す
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const at1 = addVideo(pc1);
        const at2 = addVideo(pc2);
        const dc1 = pc1.createDataChannel("dc");
        const blocks = [blockDtls(pc1), blockDtls(pc2)];

        // Act: 交渉し、双方向に RTP を送る
        await negotiateRewriting(pc1, pc2);
        const rtp = await Promise.all([
          sendRtpUntil(at1.track, "from-pc1", at2.received),
          sendRtpUntil(at2.track, "from-pc2", at1.received),
        ]);
        const during = [pc1, pc2].map((pc) => pc.dtlsTransports[0].state);

        // Assert: DTLS は未完了 (DataChannel は閉じたまま) なのに双方向のメディアが届く
        expect(rtp.map(String)).toEqual(["from-pc1", "from-pc2"]);
        expect(during).toEqual(["connecting", "connecting"]);
        expect(dc1.readyState).toBe("connecting");
        expect(blocks.some((block) => block.blocked() > 0)).toBe(true);

        // Act: DTLS を通す
        for (const block of blocks) block.release();

        // Assert: 再送で DTLS が成立し、DataChannel も開く
        await waitUntil(
          () => dc1.readyState === "open",
          "the DataChannel did not open",
        );
        expect(pc1.connectionState).toBe("connected");
      } finally {
        await close();
      }
    }, 30_000);

    test("sdp-hpke: when DTLS fails while SRTP media flows, the transport fails, media stops and the keys are erased", async () => {
      // Arrange: DTLS を止めたまま SRTP を流す
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const at1 = addVideo(pc1);
        const at2 = addVideo(pc2);
        for (const pc of [pc1, pc2]) blockDtls(pc);
        await negotiateRewriting(pc1, pc2);
        await sendRtpUntil(at1.track, "before", at2.received);
        const [transport] = pc2.dtlsTransports;
        const keys = (
          transport as unknown as { hpkeKeys: Required<SdpHpkeKeys> }
        ).hpkeKeys;
        let after = 0;
        pc2.getReceivers()[0].track.onReceiveRtp.subscribe(() => after++);

        // Act: pc2 の DTLS が失敗する (再送の打ち切りと同じ経路)
        transport.dtls!.onError.execute(new Error("handshake timed out"));
        await waitForConnectionState(pc2, "failed", 5_000);
        after = 0;
        await sendRtpUntil(
          at1.track,
          "after",
          new Promise<Buffer>(() => {}),
          500,
        ).catch(() => {});

        // Assert: 仮決めどおり SRTP も止まり、鍵のバイト列は上書きされている
        expect(transport.state).toBe("failed");
        expect(after).toBe(0);
        const { psk, srtp } = keys;
        for (const key of [
          psk.key,
          srtp.localKey,
          srtp.localSalt,
          srtp.remoteKey,
          srtp.remoteSalt,
        ]) {
          expect(key.equals(Buffer.alloc(key.length))).toBe(true);
        }
      } finally {
        await close();
      }
    }, 30_000);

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

    test("an ICE restart keeps the keys: media and data continue without a new exchange", async () => {
      // Arrange: 接続済み
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const { dc1, dc2, track1 } = await connectWithMediaAndDataChannel(
          pc1,
          pc2,
        );
        const next = new Promise<Buffer>((resolve) => {
          pc2
            .getReceivers()[0]
            .track.onReceiveRtp.subscribe((rtp) => resolve(rtp.payload));
        });
        const transport = pc1.dtlsTransports[0];
        const { association, srtp } = transport;

        // Act: ICE restart を交渉する
        await pc1.setLocalDescription(
          await pc1.createOffer({ iceRestart: true }),
        );
        await pc2.setRemoteDescription(pc1.localDescription!);
        await pc2.setLocalDescription(await pc2.createAnswer());
        await pc1.setRemoteDescription(pc2.localDescription!);
        const message = await roundTrip(dc1, dc2, "restarted");
        const rtp = await sendRtpUntil(track1, "restarted", next);

        // Assert: 同じ transport・association・SRTP セッションのまま届く
        expect(message).toBe("restarted");
        expect(rtp.toString()).toBe("restarted");
        expect(pc1.dtlsTransports).toEqual([transport]);
        expect(transport.association).toBe(association);
        expect(transport.srtp).toBe(srtp);
        expect(hpkeFormsOf(pc1.localDescription!.sdp)).toEqual([
          "existing",
          "srtp",
        ]);
      } finally {
        await close();
      }
    }, 30_000);

    test.each([
      ["the offerer", "createOffer({ iceRestart: true })", 0],
      ["the offerer", "restartIce()", 0],
      ["the answerer", "createOffer({ iceRestart: true })", 1],
      ["the answerer", "restartIce()", 1],
    ] as const)(
      "an ICE restart by %s with %s while DTLS is blocked keeps SRTP flowing both ways",
      async (_name, api, side) => {
        // Arrange: DTLS を止めたまま、双方向に SRTP を流す
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-required",
          "sdp-hpke-required",
        );
        try {
          const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;
          const dc = pc1.createDataChannel("dc");
          const blocks = [blockDtls(pc1), blockDtls(pc2)];
          await negotiateRewriting(pc1, pc2);
          await exchangeMedia(...media, "before");

          // Act: DTLS の完了前に ICE restart を交渉する
          const [offerer, answerer] = side === 0 ? [pc1, pc2] : [pc2, pc1];
          const iceRestart = api !== "restartIce()";
          if (!iceRestart) offerer.restartIce();
          await offerer.setLocalDescription(
            await offerer.createOffer({ iceRestart }),
          );
          await answerer.setRemoteDescription(offerer.localDescription!);
          await answerer.setLocalDescription(await answerer.createAnswer());
          await offerer.setRemoteDescription(answerer.localDescription!);

          // Assert: DTLS は未完了のまま、新しい ICE の世代でも両方向に届く
          await exchangeMedia(...media, "after");
          for (const pc of [pc1, pc2]) {
            const [transport] = pc.dtlsTransports;
            expect(transport.state).toBe("connecting");
            expect(transport.iceTransport.connection.generation).toBe(1);
          }

          // Act: DTLS を通す
          for (const block of blocks) block.release();

          // Assert: 同じハンドシェイクが完了し、DataChannel が開いてメディアも続く
          await waitUntil(
            () => dc.readyState === "open",
            "the DataChannel did not open",
          );
          await exchangeMedia(...media, "connected");
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("the keys of an answer that was rolled back are erased on close()", async () => {
      // Arrange: answer を作った後に rollback し、自分の offer で接続する
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        addVideo(pc1);
        addVideo(pc2);
        await pc1.setLocalDescription(await pc1.createOffer());
        await pc2.setRemoteDescription(pc1.localDescription!);
        await pc2.createAnswer();
        const { keys } = (
          pc2 as unknown as {
            secureManager: {
              hpke: { prepared: { keys: Required<SdpHpkeKeys> } };
            };
          }
        ).secureManager.hpke.prepared;
        const unused = [
          keys.psk.key,
          keys.srtp.localKey,
          keys.srtp.localSalt,
          keys.srtp.remoteKey,
          keys.srtp.remoteSalt,
        ];
        expect(unused.some((key) => key.every((byte) => byte === 0))).toBe(
          false,
        );
        await pc1.setLocalDescription({ type: "rollback" });
        await pc2.setRemoteDescription({ type: "rollback" } as never);
        await negotiateRewriting(pc2, pc1);
        await waitForConnectionState(pc2, "connected", 10_000);

        // Act: 接続を閉じる
        await close();

        // Assert: 適用されなかった answer の鍵も 0 で上書きされている
        for (const key of unused) {
          expect(key.equals(Buffer.alloc(key.length))).toBe(true);
        }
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

    test("media added to a DataChannel-only connection uses the SRTP keys of the first exchange", async () => {
      // Arrange: DataChannel だけで接続する
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        pc1.createDataChannel("dc");
        await negotiateRewriting(pc1, pc2);
        await waitForConnectionState(pc1, "connected", 10_000);

        // Act: 後から answerer 側の offer でメディアを足す
        const at2 = addVideo(pc2);
        const at1 = addVideo(pc1);
        await exchangeOfferAnswer(pc2, pc1);
        const rtp = await sendRtpUntil(at2.track, "added", at1.received);

        // Assert: 後から足した映像が届く
        expect(rtp.toString()).toBe("added");
      } finally {
        await close();
      }
    }, 30_000);

    test.each([
      [
        "a=hpke:existing removed",
        removeLines(/^a=hpke:/),
        /existing is missing/,
      ],
      [
        "a new public key (re-keying)",
        (sdp: string) =>
          sdp.replace(
            "a=hpke:existing",
            `a=hpke:pk 1 MLKEM768-X25519 HKDF-SHA256 ${Buffer.alloc(1216).toString("base64")}`,
          ),
        /re-keying/,
      ],
      [
        "another SRTP profile",
        (sdp: string) =>
          sdp.replace(
            "a=hpke:srtp SRTP_AEAD_AES_128_GCM",
            "a=hpke:srtp SRTP_AES128_CM_HMAC_SHA1_80",
          ),
        /profile changed/,
      ],
    ])(
      "a later offer with %s is rejected and the connection keeps working",
      async (_name, rewrite, message) => {
        // Arrange: 接続済み
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-preferred",
          "sdp-hpke-preferred",
        );
        try {
          const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
          await pc1.setLocalDescription(await pc1.createOffer());

          // Act: 改変した再 offer を適用する
          const applied = pc2.setRemoteDescription({
            type: "offer",
            sdp: rewrite(pc1.localDescription!.sdp),
          });

          // Assert: 拒否し、既存の接続はそのまま使える
          await expect(applied).rejects.toThrow(message);
          expect(pc2.signalingState).toBe("stable");
          expect(await roundTrip(dc1, dc2, "alive")).toBe("alive");
        } finally {
          await close();
        }
      },
      30_000,
    );

    test.each(["sdp-hpke-required", "sdp-hpke-preferred"] as const)(
      "%s: media added again after every m-line was stopped gets a new key exchange",
      async (mode) => {
        // Arrange: 映像だけで接続し、唯一の m-line を止めて transport をなくす
        const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
        try {
          const first = addVideo(pc1);
          const { answer: firstAnswer } = await negotiateRewriting(pc1, pc2);
          await waitForConnectionState(pc1, "connected", 10_000);
          first.transceiver.stop();
          await exchangeOfferAnswer(pc1, pc2);
          expect(pc1.dtlsTransports).toEqual([]);

          // Act: 反対側から映像を足し直す
          const at2 = addVideo(pc2);
          const at1 = addVideo(pc1);
          await exchangeOfferAnswer(pc2, pc1);

          // Assert: existing ではなく新しい鍵交換になり、preferred でも fingerprint は戻らない
          const offer = pc2.localDescription!.sdp;
          const answer = pc1.localDescription!.sdp;
          expect(hpkeFormsOf(offer)).toEqual(["pk", "srtp"]);
          expect(hasFingerprint(offer)).toBe(false);
          expect(hpkeFormsOf(answer)).toEqual(["enc", "srtp"]);
          expect(hasFingerprint(answer)).toBe(false);
          expect(answer.match(/^a=hpke:enc.*$/m)?.[0]).not.toBe(
            firstAnswer.match(/^a=hpke:enc.*$/m)?.[0],
          );

          // Assert: 新しい transport も PSK で認証され、映像が届く
          const rtp = await sendRtpUntil(at2.track, "again", at1.received);
          expect(rtp.toString()).toBe("again");
          for (const pc of [pc1, pc2]) {
            await waitUntil(
              () => pc.dtlsTransports[0].state === "connected",
              "DTLS did not connect",
            );
            expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
              "psk",
            );
          }
        } finally {
          await close();
        }
      },
      30_000,
    );

    test.each(["sdp-hpke-required", "sdp-hpke-preferred"] as const)(
      "%s: a DataChannel added after a first exchange without m-lines connects",
      async (mode) => {
        // Arrange: m-line のない offer / answer を先に交換する
        const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
        try {
          await negotiateRewriting(pc1, pc2);

          // Act: DataChannel を足し、同じ側から 2 回目の offer を出す
          pc1.createDataChannel("dc");
          await exchangeOfferAnswer(pc1, pc2);

          // Assert: DTLS まで成立し、PSK で認証される
          for (const pc of [pc1, pc2]) {
            await waitUntil(
              () => pc.dtlsTransports[0].state === "connected",
              "DTLS did not connect",
            );
            expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
              "psk",
            );
          }
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("sdp-hpke-preferred: after an established exchange, a new one without a=hpke is rejected", async () => {
      // Arrange: HPKE で接続した後、唯一の m-line を止める
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-preferred",
      );
      try {
        const { transceiver } = addVideo(pc1);
        await negotiateRewriting(pc1, pc2);
        await waitForConnectionState(pc1, "connected", 10_000);
        transceiver.stop();
        await exchangeOfferAnswer(pc1, pc2);
        const certificate = await RTCDtlsTransport.generateCertificate();
        const [{ algorithm, value }] = certificate.getFingerprints();

        // Act: 経路上で a=hpke を fingerprint に置き換えた offer で映像を足し直す
        addVideo(pc1);
        await pc1.setLocalDescription(await pc1.createOffer());
        const applied = pc2.setRemoteDescription({
          type: "offer",
          sdp: removeLines(/^a=hpke:/)(pc1.localDescription!.sdp).replace(
            /^a=setup:/m,
            `a=fingerprint:${algorithm} ${value}\r\na=setup:`,
          ),
        });

        // Assert: 一度 PSK で認証した接続は証明書認証へ戻らない
        await expect(applied).rejects.toThrow(/fingerprint is not accepted/);
      } finally {
        await close();
      }
    }, 30_000);

    /** `pc1` stops the only m-line while one side adds audio at `when`. */
    const ADDED = [
      ["by the answerer before", "pc2"],
      ["by the offerer while", "pc1"],
      ["by the answerer while", "pc2"],
    ] as const;
    test.each(
      (["sdp-hpke-required", "sdp-hpke-preferred"] as const).flatMap((mode) =>
        ADDED.flatMap(([when, adder]) =>
          (["pc1", "pc2"] as const).map(
            (next) => [mode, when, next, adder] as const,
          ),
        ),
      ),
    )(
      "%s: media added %s the last m-line is stopped connects with the next offer of %s",
      async (mode, when, next, adder) => {
        // Arrange: pc1 の映像だけで接続する
        const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
        const pcs = { pc1, pc2 };
        try {
          const { transceiver } = addVideo(pc1);
          await negotiateRewriting(pc1, pc2);
          await waitForConnectionState(pc1, "connected", 10_000);
          await waitForConnectionState(pc2, "connected", 10_000);
          const keyed = pcs[adder].dtlsTransports[0];

          // Act: 最後の m-line を止める交渉の前か途中で、片側だけが audio を足す
          if (when.endsWith("before")) pc2.addTransceiver("audio");
          transceiver.stop();
          await pc1.setLocalDescription(await pc1.createOffer());
          if (when === "by the offerer while") pc1.addTransceiver("audio");
          await pc2.setRemoteDescription(pc1.localDescription!);
          if (when === "by the answerer while") pc2.addTransceiver("audio");
          await pc2.setLocalDescription(await pc2.createAnswer());
          await pc1.setRemoteDescription(pc2.localDescription!);

          // Assert: 鍵を持つ transport は両側とも残らない
          expect(keyed.state).toBe("closed");
          expect(pcs[adder].dtlsTransports).toHaveLength(1);
          expect(pcs[adder].dtlsTransports[0]).not.toBe(keyed);
          // Assert: 代わりの transport は収集前なので、iceGatheringState は complete に残らない
          expect(pcs[adder].iceGatheringState).toBe("new");

          // Act: 足していない側からの offer でも成立するよう、両側に映像を足す
          const other = next === "pc1" ? pc2 : pc1;
          const at = addVideo(pcs[next]);
          const far = addVideo(other);
          await exchangeOfferAnswer(pcs[next], other);

          // Assert: 新しい鍵交換で接続し、映像が届く
          expect(hpkeFormsOf(pcs[next].localDescription!.sdp)).toEqual([
            "pk",
            "srtp",
          ]);
          const rtp = await sendRtpUntil(at.track, "again", far.received);
          expect(rtp.toString()).toBe("again");
          for (const pc of [pc1, pc2]) {
            await waitUntil(
              () => pc.dtlsTransports[0].state === "connected",
              "DTLS did not connect",
            );
          }
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("SRTP that arrives before start() is kept and delivered in order", async () => {
      // Arrange: answerer の DTLS の開始だけを遅らせる
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const payloads: string[] = [];
        const { release, sendEarly } = await delayDtlsStart(pc1, pc2, (rtp) =>
          payloads.push(rtp.payload.toString()),
        );

        // Act: 開始前に 20 個送り、届いてから開始する
        const sent = Array.from({ length: 20 }, (_, i) => `early-${i}`);
        await sendEarly(sent);
        expect(payloads).toEqual([]);
        release();

        // Assert: 全部が順番どおりに届く
        await waitUntil(
          () => payloads.length >= sent.length,
          "the early SRTP was not delivered",
        );
        expect(payloads).toEqual(sent);
      } finally {
        await close();
      }
    }, 30_000);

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

    test("SRTP sent before DTLS completes is not reported as WARP early server data", async () => {
      // Arrange: 双方の DTLS を止め、どちらの DTLS role でも完了前に送らせる
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const at1 = addVideo(pc1);
        const at2 = addVideo(pc2);
        for (const pc of [pc1, pc2]) blockDtls(pc);
        await negotiateRewriting(pc1, pc2);

        // Act: DTLS の完了前に双方向へ SRTP を送る
        await Promise.all([
          sendRtpUntil(at1.track, "from-pc1", at2.received),
          sendRtpUntil(at2.track, "from-pc2", at1.received),
        ]);

        // Assert: 送信は済んでいるが、0.5-RTT の server 送信とは数えない
        for (const pc of [pc1, pc2]) {
          expect(await transportStatsOf(pc)).toMatchObject({
            dtlsState: "connecting",
            warpEarlyServerSendUsed: false,
          });
        }
      } finally {
        await close();
      }
    }, 30_000);

    test("SRTP that arrives before the answer is kept until its keys are installed", async () => {
      // Arrange: answerer は鍵を持ち、offerer はまだ answer を受け取っていない
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        const { received } = addVideo(pc1);
        addVideo(pc2);
        trickleAfterDescription(pc1, pc2);
        trickleAfterDescription(pc2, pc1);
        await pc1.setLocalDescription(await pc1.createOffer());
        await pc2.setRemoteDescription(pc1.localDescription!);
        await pc2.setLocalDescription(await pc2.createAnswer());
        const mid = pc2.getTransceivers()[0].mid!;
        const ssrc = Number(
          pc2.localDescription!.sdp.match(/^a=ssrc:(\d+)/m)![1],
        );
        const payloadType = Number(
          pc2.localDescription!.sdp.match(/^m=video \d+ \S+ (\d+)/m)![1],
        );
        expect(mid).toBeDefined();
        const header = new RtpHeader({ ssrc, payloadType, sequenceNumber: 1 });
        const encrypted = pc2.dtlsTransports[0].srtp.encrypt(
          Buffer.from("early"),
          header,
        );

        // Act: ICE が認証した経路から届いた SRTP として渡し、その後 answer を適用する
        const [transport] = pc1.dtlsTransports;
        injectDatagram(transport, encrypted);
        await pc1.setRemoteDescription(pc2.localDescription!);

        // Assert: answer より先に届いた SRTP が、鍵の設定後に配送される
        expect((await received).toString()).toBe("early");
      } finally {
        await close();
      }
    }, 30_000);

    test.each([
      [
        "17 a=hpke lines",
        (sdp: string) =>
          sdp.replace(/^(a=hpke:pk .*\r\n)/m, (line) =>
            Array.from({ length: 16 }, (_, i) =>
              line.replace("pk 1 ", `pk ${i + 1} `),
            ).join(""),
          ),
      ],
      [
        "an a=hpke value over 4096 characters",
        (sdp: string) =>
          sdp.replace(
            /^(a=hpke:pk .*)$/m,
            `$1\r\na=hpke:pk 2 x y ${"A".repeat(4096)}`,
          ),
      ],
    ])(
      "an offer with %s is rejected with SDP HPKE and ignored without it",
      async (_name, rewrite) => {
        // Arrange: 上限を超えた offer と、HPKE を使う peer / 使わない peer
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-preferred",
          "sdp-hpke-preferred",
        );
        const classic = new RTCPeerConnection(
          peerAuthenticationConfig(undefined),
        );
        try {
          pc1.createDataChannel("dc");
          await pc1.setLocalDescription(await pc1.createOffer());
          const sdp = rewrite(pc1.localDescription!.sdp);

          // Act / Assert: HPKE の peer だけが拒否し、classic の peer は a=hpke を無視して受理する
          await expect(
            pc2.setRemoteDescription({ type: "offer", sdp }),
          ).rejects.toThrow(/SDP_PARSE_LIMITS/);
          await classic.setRemoteDescription({ type: "offer", sdp });
          expect(classic.signalingState).toBe("have-remote-offer");
        } finally {
          await classic.close();
          await close();
        }
      },
    );

    test("a bundle-only video m-line without a=hpke:srtp is rejected like any other", async () => {
      // Arrange: DataChannel を BUNDLE の tag にし、video を port 0 の bundle-only にする
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        pc1.createDataChannel("dc");
        pc1.addTransceiver("video");
        await pc1.setLocalDescription(await pc1.createOffer());
        const sdp = removeLines(/^a=hpke:srtp/)(pc1.localDescription!.sdp)
          .replace(/^a=group:BUNDLE 0 1$/m, "a=group:BUNDLE 1 0")
          .replace(/^m=video \d+(.*)$/m, "m=video 0$1\r\na=bundle-only");

        // Act / Assert: bundle-only でも、SRTP の鍵を決められない映像として拒否する
        await expect(
          pc2.setRemoteDescription({ type: "offer", sdp }),
        ).rejects.toThrow(/without a usable a=hpke:srtp profile/);
      } finally {
        await close();
      }
    });

    test.each(
      (["sdp-hpke-required", "sdp-hpke-preferred"] as const).flatMap((mode) =>
        [9, 0].flatMap((port) =>
          [true, false].map((inGroup) => [mode, port, inGroup] as const),
        ),
      ),
    )(
      "%s: an unsupported m-line (port %i, in the BUNDLE group: %s) is rejected alone and does not end the key exchange",
      async (mode, port, inGroup) => {
        // Arrange: SRTP を使わない DataChannel だけの offer に、経路上で未対応種別の m-line を足す
        const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
        pc1.createDataChannel("dc");
        try {
          // Act: port 0 は a=bundle-only で提案する。offerer には足した m-line を除いて返す
          let rejected: string | undefined;
          await negotiateRewriting(pc1, pc2, {
            offer: (sdp) =>
              addUnsupportedMedia(removeLines(/^a=hpke:srtp/)(sdp), {
                port,
                inGroup,
              }),
            answer: (sdp) => {
              const at = sdp.indexOf("m=unicorns");
              rejected = sdp.slice(at).split("\r\n")[0];
              return sdp.slice(0, at);
            },
          });

          // Assert: その m-line だけを port 0 で拒否し、証明書に戻らず PSK で接続する
          expect(rejected).toMatch(/^m=unicorns 0 /);
          for (const pc of [pc1, pc2]) {
            await waitForConnectionState(pc, "connected", 10_000);
            expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
              "psk",
            );
          }
        } finally {
          await close();
        }
      },
    );

    test("a DataChannel the answerer adds before an answer without m-lines connects with the next offer", async () => {
      // Arrange: 空の offer を受けた側が、answer の前に DataChannel を作る
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        await pc1.setLocalDescription(await pc1.createOffer());
        await pc2.setRemoteDescription(pc1.localDescription!);
        pc2.createDataChannel("dc");
        await pc2.setLocalDescription(await pc2.createAnswer());
        await pc1.setRemoteDescription(pc2.localDescription!);

        // Act: DataChannel を足した側から次の offer を出す
        await negotiateRewriting(pc2, pc1);

        // Assert: 両側とも最初の鍵を捨て、新しい鍵交換で接続する
        for (const pc of [pc1, pc2]) {
          await waitUntil(
            () => pc.dtlsTransports[0].state === "connected",
            "DTLS did not connect",
          );
          expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
            "psk",
          );
        }
      } finally {
        await close();
      }
    }, 30_000);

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

    test("a fingerprint added next to a=hpke:existing is not used", async () => {
      // Arrange: 接続済みの再 offer に、経路上で fingerprint を足す
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-preferred",
      );
      try {
        const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
        const certificate = await RTCDtlsTransport.generateCertificate();
        const [{ algorithm, value }] = certificate.getFingerprints();
        await pc1.setLocalDescription(await pc1.createOffer());

        // Act: fingerprint を足した再 offer を適用し、answer まで進める
        await pc2.setRemoteDescription({
          type: "offer",
          sdp: pc1.localDescription!.sdp.replace(
            /^a=setup:/m,
            `a=fingerprint:${algorithm} ${value}\r\na=setup:`,
          ),
        });
        await pc2.setLocalDescription(await pc2.createAnswer());
        await pc1.setRemoteDescription(pc2.localDescription!);

        // Assert: fingerprint は取り込まれず、PSK の接続がそのまま続く
        expect(hasFingerprint(pc2.remoteDescription!.sdp)).toBe(false);
        expect(await roundTrip(dc1, dc2, "alive")).toBe("alive");
        expect((await transportStatsOf(pc2)).warpPeerAuthentication).toBe(
          "psk",
        );
      } finally {
        await close();
      }
    }, 30_000);

    test.each([
      ["the offer", { offer: removeLines(/^a=hpke:srtp/) }],
      ["the answer", { answer: removeLines(/^a=hpke:srtp/) }],
    ])(
      "video with a=hpke:srtp removed from %s is rejected instead of staying silent",
      async (_name, rewrite) => {
        // Arrange: 映像を送る required 同士の接続
        const { pc1, pc2, close } = createPeerAuthenticationPeers(
          "sdp-hpke-required",
          "sdp-hpke-required",
        );
        try {
          addVideo(pc1);

          // Act / Assert: 無音のまま接続せず、記述を受けた側が拒否する
          await expect(negotiateRewriting(pc1, pc2, rewrite)).rejects.toThrow(
            /without a usable a=hpke:srtp profile/,
          );
        } finally {
          await close();
        }
      },
    );

    test("changing the a=hpke lines of a local description is an InvalidModificationError", async () => {
      // Arrange: 適用前の offer / answer を用意する
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-preferred",
      );
      try {
        pc1.createDataChannel("dc");
        const offer = await pc1.createOffer();
        await pc2.setRemoteDescription(offer);
        const answer = await pc2.createAnswer();
        const strip = removeLines(/^a=hpke:/);

        // Act / Assert: a=hpke を消した offer / answer は適用しない
        for (const [pc, { type, sdp }] of [
          [pc1, offer],
          [pc2, answer],
        ] as const) {
          await expect(
            pc.setLocalDescription({ type, sdp: strip(sdp) } as never),
          ).rejects.toMatchObject({ name: "InvalidModificationError" });
        }
      } finally {
        await close();
      }
    });

    test("a pranswer is a NotSupportedError", async () => {
      // Arrange: answerer が offer を受け取り、answer を作れる状態にする
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        "sdp-hpke-preferred",
      );
      try {
        pc1.createDataChannel("dc");
        await pc1.setLocalDescription(await pc1.createOffer());
        await pc2.setRemoteDescription(pc1.localDescription!);
        const { sdp } = await pc2.createAnswer();

        // Act / Assert: 仮決めの範囲外なので、local / remote とも拒否する
        await expect(
          pc2.setLocalDescription({ type: "pranswer", sdp }),
        ).rejects.toMatchObject({ name: "NotSupportedError" });
        await expect(
          pc1.setRemoteDescription({ type: "pranswer", sdp }),
        ).rejects.toMatchObject({ name: "NotSupportedError" });
      } finally {
        await close();
      }
    });

    test("a rolled back offer can be created and answered again", async () => {
      // Arrange: offer を双方に適用した、answer 待ちの状態にする
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        pc1.createDataChannel("dc");
        await pc1.setLocalDescription(await pc1.createOffer());
        await pc2.setRemoteDescription(pc1.localDescription!);

        // Act: 双方で rollback し、逆向きの offer で接続する
        await pc1.setLocalDescription({ type: "rollback" });
        await pc2.setRemoteDescription({ type: "rollback" } as never);
        pc2.createDataChannel("dc2");
        await exchangeOfferAnswer(pc2, pc1);

        // Assert: rollback 前の鍵に影響されず、PSK で接続する
        await waitForConnectionState(pc1, "connected", 10_000);
        expect((await transportStatsOf(pc1)).warpPeerAuthentication).toBe(
          "psk",
        );
      } finally {
        await close();
      }
    }, 30_000);
  });

  describe("configuration", () => {
    const dtls12And13 = {
      dtls: { protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] },
    };
    const invalid: [
      string,
      DtlsPeerAuthentication,
      RTCPeerConnectionConfig,
      RegExp,
    ][] = [
      [
        "ml-dsa-44 with DTLS 1.2",
        "ml-dsa-44",
        dtls12And13,
        /protocolVersions \[1\.3\]/,
      ],
      [
        "ml-dsa-44-unsigned with DTLS 1.2",
        "ml-dsa-44-unsigned",
        dtls12And13,
        /protocolVersions \[1\.3\]/,
      ],
      [
        "sdp-hpke-required with DTLS 1.2",
        "sdp-hpke-required",
        dtls12And13,
        /protocolVersions \[1\.3\]/,
      ],
      [
        "sdp-hpke-preferred without DTLS 1.3",
        "sdp-hpke-preferred",
        {
          dtls: {
            protocolVersions: [DtlsVersion.V1_2],
            keyExchange: "classic",
          },
        },
        /DTLS 1\.3/,
      ],
      [
        "ml-dsa-44 without runtime support",
        "ml-dsa-44",
        { dtls: { isMlDsa44Supported: () => false } },
        /ML-DSA/,
      ],
      [
        "sdp-hpke without runtime support",
        "sdp-hpke-preferred",
        {
          dtls: {
            isX25519MLKEM768Supported: () => false,
            keyExchange: "classic",
          },
        },
        /ML-KEM-768/,
      ],
      [
        "sdp-hpke without max-bundle",
        "sdp-hpke-preferred",
        { bundlePolicy: "balanced" },
        /max-bundle/,
      ],
      ["sdp-hpke with SPED", "sdp-hpke-required", { sped: true }, /sped/],
      ["an unknown mode", "ml-dsa-65" as never, {}, /must be one of/],
    ];
    test.each(invalid)(
      "%s throws from the constructor and setConfiguration",
      async (_name, mode, extra, message) => {
        // Arrange: 不正な設定と、従来方式で構築済みの接続
        const config = peerAuthenticationConfig(mode, extra);
        const pc = new RTCPeerConnection(
          peerAuthenticationConfig(undefined, {
            bundlePolicy: extra.bundlePolicy ?? "max-bundle",
          }),
        );
        try {
          // Act / Assert: 従来方式で動き出さず、設定の時点で例外になる
          expect(() => new RTCPeerConnection(config)).toThrow(message);
          expect(() => pc.setConfiguration(config)).toThrow(message);
        } finally {
          await pc.close();
        }
      },
    );

    test("ml-dsa-44 with an ECDSA certificate throws, with a generated ML-DSA certificate it is used", async () => {
      // Arrange: ECDSA と ML-DSA-44 の証明書を 1 つずつ作る
      const ecdsa = await RTCDtlsTransport.generateCertificate();
      const mlDsa = await RTCDtlsTransport.generateCertificate("ml-dsa-44");

      // Act / Assert: ECDSA の証明書は受け付けない
      expect(
        () =>
          new RTCPeerConnection(
            peerAuthenticationConfig("ml-dsa-44", { certificates: [ecdsa] }),
          ),
      ).toThrow(/ML-DSA-44 certificates/);

      // Act: 渡した ML-DSA の証明書で offer を作る
      const pc = new RTCPeerConnection(
        peerAuthenticationConfig("ml-dsa-44", { certificates: [mlDsa] }),
      );
      try {
        pc.createDataChannel("dc");
        const { sdp } = await pc.createOffer();

        // Assert: その fingerprint が載る
        expect(sdp).toContain(mlDsa.getFingerprints()[0].value);
      } finally {
        await pc.close();
      }
    });

    test('certificateScope "process" never supplies its ECDSA certificate to ml-dsa-44', async () => {
      // Arrange: プロセス共有の証明書は ECDSA
      const shared = await RTCDtlsTransport.SetupCertificate();
      const pc = new RTCPeerConnection(
        peerAuthenticationConfig("ml-dsa-44", { certificateScope: "process" }),
      );
      try {
        // Act: offer を作り、使われる証明書を決めさせる
        pc.createDataChannel("dc");
        const { sdp } = await pc.createOffer();

        // Assert: 共有の ECDSA 証明書ではなく、専用の証明書の fingerprint が載る
        expect(sdp).not.toContain(shared.getFingerprints()[0].value);
        expect(hasFingerprint(sdp)).toBe(true);
      } finally {
        await pc.close();
      }
    });

    test.each([
      ["classic", "ml-dsa-44", "mldsa44"],
      ["ml-dsa-44", "classic", "ecdsa_secp256r1_sha256"],
      ["ml-dsa-44", "ml-dsa-44-unsigned", "mldsa44"],
      ["sdp-hpke-preferred", "sdp-hpke-required", "psk"],
      ["classic", "sdp-hpke-preferred", "psk"],
    ] as const)(
      "changing the mode from %s to %s after a createOffer without m-lines connects with the new mode",
      async (from, to, expected) => {
        // Arrange: 前のモードで証明書や鍵を作らせてから変更する
        const { pc1, pc2, close } = createPeerAuthenticationPeers(from, from);
        try {
          for (const pc of [pc1, pc2]) {
            await pc.createOffer();
            pc.setConfiguration({ dtls: { peerAuthentication: to } });
          }
          pc1.createDataChannel("dc");

          // Act: 変更後の方式で交渉する
          await negotiateRewriting(pc1, pc2);

          // Assert: 両側とも変更後の方式で相手を認証している
          await waitForConnectionState(pc1, "connected", 10_000);
          await waitForConnectionState(pc2, "connected", 10_000);
          for (const pc of [pc1, pc2]) {
            expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe(
              expected,
            );
          }
        } finally {
          await close();
        }
      },
      30_000,
    );

    const CHANGES = MODES_WITH_CLASSIC.flatMap((from) =>
      MODES_WITH_CLASSIC.filter((to) => to !== from).map(
        (to) => [from, to] as const,
      ),
    );
    test.each(CHANGES)(
      "after createOffer and a change from %s to %s, setLocalDescription() without arguments creates a new offer",
      async (from, to) => {
        // Arrange: m-line のない offer を作った後に方式を変える
        const { pc1, pc2, close } = createPeerAuthenticationPeers(from, to);
        try {
          await pc1.createOffer();
          pc1.setConfiguration({ dtls: { peerAuthentication: to } });

          // Act: 引数なしの setLocalDescription で交渉し、その後 DataChannel を足す
          await pc1.setLocalDescription();
          const { sdp } = pc1.localDescription!;
          await pc2.setRemoteDescription(pc1.localDescription!);
          await pc2.setLocalDescription();
          await pc1.setRemoteDescription(pc2.localDescription!);
          pc1.createDataChannel("dc");
          await negotiateRewriting(pc1, pc2);

          // Assert: offer は新しい方式のもので、その方式で接続する
          expect(hpkeFormsOf(sdp)).toEqual(
            to.startsWith("sdp-hpke") ? ["pk", "srtp"] : [],
          );
          await waitForConnectionState(pc1, "connected", 10_000);
          expect((await transportStatsOf(pc1)).warpPeerAuthentication).toBe(
            to === "classic"
              ? "ecdsa_secp256r1_sha256"
              : PEER_AUTHENTICATION[to],
          );
        } finally {
          await close();
        }
      },
      30_000,
    );

    test("peerAuthentication cannot be changed while an offer is pending", async () => {
      // Arrange: m-line のない offer を適用し、transport はまだない
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-required",
        "sdp-hpke-required",
      );
      try {
        await pc1.setLocalDescription();
        await pc2.setRemoteDescription(pc1.localDescription!);

        // Act / Assert: 交渉中の鍵を捨てる変更は、両側とも設定の時点で拒否する
        for (const pc of [pc1, pc2]) {
          expect(() =>
            pc.setConfiguration({
              dtls: { peerAuthentication: "sdp-hpke-preferred" },
            }),
          ).toThrow(/cannot be changed while/);
        }

        // Act: 変更を拒否された後も、そのまま交渉を続ける
        await pc2.setLocalDescription();
        await pc1.setRemoteDescription(pc2.localDescription!);

        // Assert: stable に戻れば変更できる
        expect(pc1.signalingState).toBe("stable");
        expect(() =>
          pc1.setConfiguration({
            dtls: { peerAuthentication: "sdp-hpke-preferred" },
          }),
        ).not.toThrow();
      } finally {
        await close();
      }
    });

    test("a certificate still being generated for the previous mode is not used", async () => {
      // Arrange: 生成を待たずにモードを変える
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        undefined,
        "ml-dsa-44",
      );
      try {
        const offer = pc1.createOffer();
        pc1.setConfiguration({ dtls: { peerAuthentication: "ml-dsa-44" } });
        await offer;
        pc1.createDataChannel("dc");

        // Act: 変更後の方式で交渉する
        await negotiateRewriting(pc1, pc2);

        // Assert: 古い方式の証明書ではなく、ML-DSA の証明書で認証される
        await waitForConnectionState(pc1, "connected", 10_000);
        expect((await transportStatsOf(pc2)).warpPeerAuthentication).toBe(
          "mldsa44",
        );
      } finally {
        await close();
      }
    }, 30_000);

    test("sdp-hpke-required set after a preferred createOffer rejects a classic answer", async () => {
      // Arrange: preferred で offer を作った後に required へ変える
      const { pc1, pc2, close } = createPeerAuthenticationPeers(
        "sdp-hpke-preferred",
        undefined,
      );
      try {
        await pc1.createOffer();
        pc1.setConfiguration({
          dtls: { peerAuthentication: "sdp-hpke-required" },
        });
        pc1.createDataChannel("dc");
        const certificate = await RTCDtlsTransport.generateCertificate();
        const [{ algorithm, value }] = certificate.getFingerprints();

        // Act / Assert: classic の相手が受け入れるよう offer に fingerprint を足す
        await expect(
          negotiateRewriting(pc1, pc2, {
            offer: (sdp) =>
              sdp.replace(
                /^a=setup:/m,
                `a=fingerprint:${algorithm} ${value}\r\na=setup:`,
              ),
          }),
        ).rejects.toThrow(/sdp-hpke-required/);
        expect(pc1.signalingState).toBe("have-local-offer");
      } finally {
        await close();
      }
    });

    test("peerAuthentication cannot be changed after a DTLS transport is created", async () => {
      // Arrange: transport を作った後
      const pc = new RTCPeerConnection(peerAuthenticationConfig(undefined));
      try {
        pc.createDataChannel("dc");

        // Act / Assert: 別の方式への変更は拒否し、同じ値の再設定は受け付ける
        expect(() =>
          pc.setConfiguration({ dtls: { peerAuthentication: "ml-dsa-44" } }),
        ).toThrow(/cannot be changed/);
        expect(() =>
          pc.setConfiguration({ dtls: { peerAuthentication: "classic" } }),
        ).not.toThrow();
      } finally {
        await pc.close();
      }
    });
  });
});
