import { describe, expect, test } from "vitest";

import {
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { RTCPeerConnection } from "../../../src";
import {
  connectWithMediaAndDataChannel,
  roundTrip,
} from "../../integrate/dtlsHybridArrange";
import {
  addNumberedVideo,
  addUnsupportedMedia,
  addVideo,
  createPeerAuthenticationPeers,
  exchangeMedia,
  expectNeverConnected,
  fingerprintAdder,
  hasFingerprint,
  negotiateRewriting,
  peerAuthenticationConfig,
  removeLines,
} from "../../integrate/dtlsPqAuthArrange";
import { transportStatsOf } from "../../integrate/warpArrange";
import { exchangeOfferAnswer, waitForConnectionState } from "../../utils";

/**
 * Descriptions with changed `a=hpke` lines between two SDP HPKE
 * PeerConnections (experimental) on real sockets. For every {@link KINDS}
 * entry:
 * - a description that cannot give a mutually authenticated connection is
 *   rejected for the reason of the kind, the signaling state and the keys stay
 *   usable (the correct answer still connects), and an established connection
 *   keeps working;
 * - changed key material that is not recognizable never connects, and a
 *   changed SRTP profile connects DTLS but delivers no media;
 * - nothing ever continues with a fingerprint instead;
 * - what does not concern the exchange (an unsupported m-line, a fingerprint
 *   next to `a=hpke:existing`) does not end it.
 *
 * The key derivation itself is the `sdpHpke` property (no sockets). The seed
 * picks the kind, so `KINDS.length` consecutive seeds cover all; mode,
 * direction of later offers and changed characters are random. CI runs
 * `WERIFT_SDP_HPKE_TAMPERING_SEEDS` (default: one per kind) seeds from
 * `WERIFT_SDP_HPKE_TAMPERING_SEED` (default 1). Real sockets and time: the
 * package's retry applies.
 */
type Rewrite = (sdp: string) => string;
type Scenario = {
  pc1: RTCPeerConnection;
  pc2: RTCPeerConnection;
  random: SeededRandom;
};
type Kind = (scenario: Scenario) => Promise<void>;

const MODES = ["sdp-hpke-preferred", "sdp-hpke-required"] as const;
const OTHER_PROFILE = "SRTP_AES128_CM_HMAC_SHA1_80";

async function expectPsk(...pcs: RTCPeerConnection[]) {
  for (const pc of pcs) {
    await waitForConnectionState(pc, "connected", 15_000);
    expect((await transportStatsOf(pc)).warpPeerAuthentication).toBe("psk");
  }
}

/** Replace one character of the base64 key material (not its last quantum). */
const corrupt =
  (random: SeededRandom, form: "pk" | "enc"): Rewrite =>
  (sdp) =>
    sdp.replace(
      new RegExp(`^(a=hpke:${form} .* )(\\S+)`, "m"),
      (_line, head: string, key: string) => {
        const at = random.int(0, key.length - 4);
        const other = key[at] === "A" ? "B" : "A";
        return head + key.slice(0, at) + other + key.slice(at + 1);
      },
    );

/** The first offer is rejected by the answerer, which stays in `stable`. */
const rejectedOffer =
  (
    rewrite: Rewrite,
    message: RegExp,
    { video = false, classicAccepts = false } = {},
  ): Kind =>
  async ({ pc1, pc2 }) => {
    // Arrange: DataChannel（と映像）の offer を作る
    pc1.createDataChannel("dc");
    if (video) addVideo(pc1);
    await pc1.setLocalDescription(await pc1.createOffer());
    const sdp = rewrite(pc1.localDescription!.sdp);
    expect(sdp).not.toBe(pc1.localDescription!.sdp);

    // Act / Assert: 受けた側が理由を示して拒否し、状態は変わらない
    await expect(
      pc2.setRemoteDescription({ type: "offer", sdp }),
    ).rejects.toThrow(message);
    expect(pc2.signalingState).toBe("stable");

    if (!classicAccepts) return;
    // Act / Assert: SDP HPKE を使わない peer は a=hpke を無視して受理する
    const classic = new RTCPeerConnection(peerAuthenticationConfig(undefined));
    try {
      const fingerprint = hasFingerprint(sdp)
        ? String
        : await fingerprintAdder();
      await classic.setRemoteDescription({
        type: "offer",
        sdp: fingerprint(sdp),
      });
      expect(classic.signalingState).toBe("have-remote-offer");
    } finally {
      await classic.close();
    }
  };

/** The changed answer is rejected; the correct one still connects. */
const rejectedAnswer =
  (rewrite: Rewrite, message: RegExp, { video = false } = {}): Kind =>
  async ({ pc1, pc2, random }) => {
    // Arrange: DataChannel と、乱数か種類の指定で映像
    pc1.createDataChannel("dc");
    if (video || random.chance(0.3)) addVideo(pc1);
    let changed = false;

    // Act: 経路上で変えた answer を適用する
    const negotiation = negotiateRewriting(pc1, pc2, {
      answer: (sdp) => {
        const rewritten = rewrite(sdp);
        changed = rewritten !== sdp;
        return rewritten;
      },
    });

    // Assert: 拒否し、DTLS を始めない
    await expect(negotiation).rejects.toThrow(message);
    expect(changed).toBe(true);
    expect(pc1.signalingState).toBe("have-local-offer");
    expect(pc1.dtlsTransports[0].state).toBe("new");

    // Act / Assert: 秘密鍵は使われていないので、正しい answer で接続できる
    await pc1.setRemoteDescription(pc2.localDescription!);
    await expectPsk(pc1, pc2);
  };

/** Changed key material: rejected where it is recognizable, never connected. */
const changedKey =
  (form: "pk" | "enc"): Kind =>
  async ({ pc1, pc2, random }) => {
    // Arrange: 双方向の映像と DataChannel
    const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;
    pc1.createDataChannel("dc");
    const rewrite = corrupt(random, form);

    // Act: 鍵素材の 1 文字を変えて交渉する
    const rejected = await negotiateRewriting(
      pc1,
      pc2,
      form === "pk" ? { offer: rewrite } : { answer: rewrite },
    ).then(
      () => false,
      (error) => {
        expect(String(error)).toMatch(/hpke|public key|encapsulat/i);
        return true;
      },
    );
    const flood = exchangeMedia(...media, "x", 2_000).catch(() => {});
    if (!rejected) {
      // Assert: 拒否されなければ PSK の binder が一致せず、どちらも接続しない
      await expectNeverConnected(pc1, pc2);
    }
    await flood;

    // Assert: 証明書へ切り替わらず、メディアは片方向も届かない
    for (const pc of [pc1, pc2]) {
      expect(pc.connectionState).not.toBe("connected");
    }
    expect(media.map(({ received }) => received)).toEqual([[], []]);
  };

/** The PSK is the same but the SRTP keys differ: data works, media does not. */
const changedProfile =
  (side: "offer" | "answer", rewrite: Rewrite): Kind =>
  async ({ pc1, pc2 }) => {
    // Arrange: 双方向の映像と DataChannel
    const media = [addNumberedVideo(pc1), addNumberedVideo(pc2)] as const;
    pc1.createDataChannel("dc");

    // Act: SRTP の profile だけを変えて交渉し、映像を送り続ける
    const original = await negotiateRewriting(pc1, pc2, { [side]: rewrite });
    expect(original[side]).not.toBe(
      (side === "offer" ? pc1 : pc2).localDescription!.sdp,
    );
    await expectPsk(pc1, pc2);
    await exchangeMedia(...media, "x", 1_000).catch(() => {});

    // Assert: DTLS は PSK で成立するが、食い違った鍵の映像は届かない
    expect(media.map(({ received }) => received)).toEqual([[], []]);
  };

/** A changed later offer is rejected and the connection keeps working. */
const rejectedLaterOffer =
  (rewrite: Rewrite, message: RegExp): Kind =>
  async ({ pc1, pc2, random }) => {
    // Arrange: 接続済みで、どちらかの側が再 offer を作る
    const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
    const [from, to] = random.chance(0.5) ? [pc1, pc2] : [pc2, pc1];
    await from.setLocalDescription(await from.createOffer());
    const sdp = rewrite(from.localDescription!.sdp);
    expect(sdp).not.toBe(from.localDescription!.sdp);

    // Act / Assert: 拒否し、既存の接続はそのまま使える
    await expect(
      to.setRemoteDescription({ type: "offer", sdp }),
    ).rejects.toThrow(message);
    expect(to.signalingState).toBe("stable");
    expect(await roundTrip(dc1, dc2, "alive")).toBe("alive");
    await expectPsk(pc1, pc2);
  };

/** An m-line of an unsupported type added to a DataChannel-only offer. */
const unsupportedMedia =
  (port: 0 | 9, inGroup: boolean): Kind =>
  async ({ pc1, pc2 }) => {
    // Arrange: SRTP を使わない DataChannel だけの offer
    pc1.createDataChannel("dc");

    // Act: 未対応種別の m-line を足す。offerer には足した m-line を除いて返す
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
    await expectPsk(pc1, pc2);
  };

const NO_SRTP = /without a usable a=hpke:srtp profile/;
const KINDS: Record<string, Kind> = {
  "offer: the public key": changedKey("pk"),
  "answer: the encapsulated secret": changedKey("enc"),
  "offer: an SRTP profile removed": changedProfile("offer", (sdp) =>
    sdp.replace("SRTP_AEAD_AES_128_GCM SRTP_", "SRTP_"),
  ),
  "answer: another offered SRTP profile": changedProfile("answer", (sdp) =>
    sdp.replace(/^a=hpke:srtp .*$/m, `a=hpke:srtp ${OTHER_PROFILE}`),
  ),
  "offer: 17 a=hpke lines": rejectedOffer(
    (sdp) =>
      sdp.replace(/^(a=hpke:pk .*\r\n)/m, (line) =>
        Array.from({ length: 16 }, (_, i) =>
          line.replace("pk 1 ", `pk ${i + 1} `),
        ).join(""),
      ),
    /SDP_PARSE_LIMITS/,
    { classicAccepts: true },
  ),
  "offer: an a=hpke value over 4096 characters": rejectedOffer(
    (sdp) =>
      sdp.replace(
        /^(a=hpke:pk .*)$/m,
        `$1\r\na=hpke:pk 2 x y ${"A".repeat(4096)}`,
      ),
    /SDP_PARSE_LIMITS/,
    { classicAccepts: true },
  ),
  "offer: video without srtp": rejectedOffer(
    removeLines(/^a=hpke:srtp/),
    NO_SRTP,
    { video: true },
  ),
  // DataChannel ではなく映像を BUNDLE の tag にし、port 0 の bundle-only にする
  "offer: bundle-only video without srtp": rejectedOffer(
    (sdp) =>
      removeLines(/^a=hpke:srtp/)(sdp)
        .replace(/^a=group:BUNDLE 0 1$/m, "a=group:BUNDLE 1 0")
        .replace(/^m=video \d+(.*)$/m, "m=video 0$1\r\na=bundle-only"),
    NO_SRTP,
    { video: true },
  ),
  "answer: video without srtp": rejectedAnswer(
    removeLines(/^a=hpke:srtp/),
    NO_SRTP,
    { video: true },
  ),
  "answer: a=hpke removed": rejectedAnswer(
    removeLines(/^a=hpke:/),
    /cannot be authenticated|sdp-hpke-required/,
  ),
  "answer: a repeated enc": rejectedAnswer(
    (sdp) => sdp.replace(/^(a=hpke:enc .*)$/m, "$1\r\n$1"),
    /unexpected/,
  ),
  "answer: an unknown tag": rejectedAnswer(
    (sdp) => sdp.replace("a=hpke:enc 1 ", "a=hpke:enc 2 "),
    /malformed/,
  ),
  "answer: another KDF": rejectedAnswer(
    (sdp) => sdp.replace("HKDF-SHA256", "SHAKE256"),
    /malformed/,
  ),
  "answer: a truncated enc": rejectedAnswer(
    (sdp) => sdp.replace(/^(a=hpke:enc .*).{4}$/m, "$1"),
    /malformed/,
  ),
  "answer: an unoffered SRTP profile": rejectedAnswer(
    (sdp) =>
      sdp.replace(/^a=hpke:srtp .*$/m, "a=hpke:srtp SRTP_NULL_HMAC_SHA1_80"),
    /not offered/,
  ),
  "answer: srtp without enc": rejectedAnswer(
    removeLines(/^a=hpke:enc/),
    /without a=hpke:enc/,
  ),
  "answer: pk instead of enc": rejectedAnswer(
    (sdp) => sdp.replace("a=hpke:enc", "a=hpke:pk"),
    /unexpected/,
  ),
  "answer: an unknown form": rejectedAnswer(
    (sdp) => sdp.replace("a=hpke:srtp", "a=hpke:other"),
    /invalid/,
  ),
  "later offer: a=hpke removed": rejectedLaterOffer(
    removeLines(/^a=hpke:/),
    /existing is missing/,
  ),
  "later offer: a new public key": rejectedLaterOffer(
    (sdp) =>
      sdp.replace(
        "a=hpke:existing",
        `a=hpke:pk 1 MLKEM768-X25519 HKDF-SHA256 ${Buffer.alloc(1216).toString("base64")}`,
      ),
    /re-keying/,
  ),
  "later offer: another SRTP profile": rejectedLaterOffer(
    (sdp) => sdp.replace(/^a=hpke:srtp .*$/m, `a=hpke:srtp ${OTHER_PROFILE}`),
    /profile changed/,
  ),
  "later offer: a fingerprint next to existing": async ({
    pc1,
    pc2,
    random,
  }) => {
    // Arrange: 接続済みで、どちらかの側が再 offer を作る
    const { dc1, dc2 } = await connectWithMediaAndDataChannel(pc1, pc2);
    const [from, to] = random.chance(0.5) ? [pc1, pc2] : [pc2, pc1];
    const add = await fingerprintAdder();
    await from.setLocalDescription(await from.createOffer());

    // Act: fingerprint を足した再 offer を適用し、answer まで進める
    await to.setRemoteDescription({
      type: "offer",
      sdp: add(from.localDescription!.sdp),
    });
    await to.setLocalDescription(await to.createAnswer());
    await from.setRemoteDescription(to.localDescription!);

    // Assert: fingerprint は取り込まれず、PSK の接続がそのまま続く
    expect(hasFingerprint(to.remoteDescription!.sdp)).toBe(false);
    expect(await roundTrip(dc1, dc2, "alive")).toBe("alive");
    await expectPsk(pc1, pc2);
  },
  "new exchange: a fingerprint instead of a=hpke": async ({
    pc1,
    pc2,
    random,
  }) => {
    // Arrange: HPKE で接続した後、唯一の m-line を止める
    const { transceiver } = addVideo(pc1);
    await negotiateRewriting(pc1, pc2);
    await expectPsk(pc1, pc2);
    transceiver.stop();
    await exchangeOfferAnswer(pc1, pc2);
    expect(pc1.dtlsTransports).toEqual([]);
    const add = await fingerprintAdder();

    // Act: どちらかの側が足し直した映像の offer で、a=hpke を fingerprint に置き換える
    const [from, to] = random.chance(0.5) ? [pc1, pc2] : [pc2, pc1];
    addVideo(from);
    await from.setLocalDescription(await from.createOffer());
    const applied = to.setRemoteDescription({
      type: "offer",
      sdp: add(removeLines(/^a=hpke:/)(from.localDescription!.sdp)),
    });

    // Assert: 一度 PSK で認証した接続は証明書認証へ戻らない
    await expect(applied).rejects.toThrow(
      /fingerprint is not accepted|sdp-hpke-required/,
    );
  },
  "local offer and answer: a=hpke removed": async ({ pc1, pc2 }) => {
    // Arrange: 適用前の offer / answer を用意する
    pc1.createDataChannel("dc");
    const offer = await pc1.createOffer();
    await pc2.setRemoteDescription(offer);
    const answer = await pc2.createAnswer();

    // Act / Assert: a=hpke を消した自分の記述は適用しない
    for (const [pc, { type, sdp }] of [
      [pc1, offer],
      [pc2, answer],
    ] as const) {
      await expect(
        pc.setLocalDescription({
          type,
          sdp: removeLines(/^a=hpke:/)(sdp),
        } as never),
      ).rejects.toMatchObject({ name: "InvalidModificationError" });
    }
  },
  "a pranswer": async ({ pc1, pc2 }) => {
    // Arrange: answerer が offer を受け取り、answer を作れる状態にする
    pc1.createDataChannel("dc");
    await pc1.setLocalDescription(await pc1.createOffer());
    await pc2.setRemoteDescription(pc1.localDescription!);
    const { sdp } = await pc2.createAnswer();

    // Act / Assert: 仮決めの範囲外なので、local / remote とも拒否する
    for (const applied of [
      pc2.setLocalDescription({ type: "pranswer", sdp }),
      pc1.setRemoteDescription({ type: "pranswer", sdp }),
    ]) {
      await expect(applied).rejects.toMatchObject({
        name: "NotSupportedError",
      });
    }
  },
  "an unsupported m-line in the BUNDLE group": unsupportedMedia(9, true),
  "an unsupported m-line outside the BUNDLE group": unsupportedMedia(9, false),
  "an unsupported bundle-only m-line": unsupportedMedia(0, true),
  "an unsupported m-line with port 0 outside the group": unsupportedMedia(
    0,
    false,
  ),
};
const NAMES = Object.keys(KINDS);

const { cases, title, seedSelected } = propertySeeds(
  "WERIFT_SDP_HPKE_TAMPERING",
  { seeds: NAMES.length },
);

describe("SDP HPKE tampering (property)", () => {
  const covered = new Set<string>();

  test.each(cases)(
    title("a changed description never gives an unauthenticated connection"),
    async ({ seed }) => {
      // Arrange: seed で改変の種類、乱数で方式と細部を選ぶ
      const random = seededRandom(seed);
      const name =
        NAMES[(((seed - 1) % NAMES.length) + NAMES.length) % NAMES.length];
      const mode = random.pick(MODES);
      const { pc1, pc2, close } = createPeerAuthenticationPeers(mode, mode);
      try {
        // Act / Assert: 種類ごとの手順と期待値（KINDS）
        await KINDS[name]({ pc1, pc2, random });
        covered.add(name);
      } catch (error) {
        throw new Error(`${name} (${mode}): ${error}`, { cause: error });
      } finally {
        await close();
      }
    },
    45_000,
  );

  // Assert: どの種類も 1 回以上、期待どおりに終わっている
  test.skipIf(seedSelected)("the seeds covered every kind", () => {
    expect([...covered].sort()).toEqual([...NAMES].sort());
  });
});
