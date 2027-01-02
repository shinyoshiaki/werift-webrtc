import {
  browserName,
  ensurePeerConnected,
  peer,
  waitForDataChannelOpen,
} from "../fixture";

/**
 * werift's experimental `dtls.experimentalPeerAuthentication` against the browser under
 * test, which implements neither ML-DSA certificates nor SDP HPKE. The
 * connection must fail; werift must not continue with ECDSA or DTLS-SRTP.
 * Only `"sdp-hpke-preferred"` allows the certificate fingerprint explicitly.
 * See docs/security/post-quantum-peer-authentication.md.
 */
const method = "dtls_peer_authentication";
const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];

type Reply = { description?: RTCSessionDescriptionInit; error?: string };

const request = (type: string, payload?: unknown) =>
  peer.request(method, { type, payload });

/** A browser PeerConnection with a DataChannel path to the werift handler. */
async function arrange(peerAuthentication: string, weriftOffers: boolean) {
  await ensurePeerConnected();
  const pc = new RTCPeerConnection({ iceServers });
  let opened = false;
  const channelOpened = new Promise<RTCDataChannel>((resolve) => {
    const watch = async (channel: RTCDataChannel) => {
      await waitForDataChannelOpen(channel, 30_000);
      opened = true;
      resolve(channel);
    };
    if (weriftOffers) {
      pc.ondatachannel = ({ channel }) => void watch(channel).catch(() => {});
    } else {
      void watch(pc.createDataChannel("dc")).catch(() => {});
    }
  });
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) request("candidate", candidate).catch(() => {});
  };

  /** Offer / answer; rejects with the side that refused a description. */
  const negotiate = async () => {
    if (weriftOffers) {
      const offer: Reply = await request("init", { peerAuthentication });
      if (offer.error) throw new Error(`werift: ${offer.error}`);
      try {
        await pc.setRemoteDescription(offer.description!);
        await pc.setLocalDescription(await pc.createAnswer());
      } catch (error) {
        throw new Error(`browser: ${error}`);
      }
      const applied: Reply = await request("answer", pc.localDescription);
      if (applied.error) throw new Error(`werift: ${applied.error}`);
    } else {
      await pc.setLocalDescription(await pc.createOffer());
      const answer: Reply = await request("init", {
        peerAuthentication,
        description: pc.localDescription,
      });
      if (answer.error) throw new Error(`werift: ${answer.error}`);
      await pc.setRemoteDescription(answer.description!);
    }
  };
  const close = async () => {
    pc.close();
    await request("close").catch(() => {});
  };
  return { pc, negotiate, channelOpened, isOpen: () => opened, close };
}

const directions = [
  { name: "browser offerer → werift answerer", weriftOffers: false },
  { name: "werift offerer → browser answerer", weriftOffers: true },
];

describe(`experimental peerAuthentication against ${browserName}`, () => {
  for (const { name, weriftOffers } of directions) {
    for (const mode of ["ml-dsa-44", "ml-dsa-44-unsigned"]) {
      it(`${mode} fails without falling back to ECDSA: ${name}`, async () => {
        // Arrange: werift を ML-DSA の方式で、ブラウザを通常の設定で用意する
        const { pc, negotiate, isOpen, close } = await arrange(
          mode,
          weriftOffers,
        );
        try {
          // Act: SDP の交渉は fingerprint だけなので成立し、DTLS が始まる
          await negotiate();
          let werift = await request("stats");
          const started = Date.now();
          while (
            werift.dtlsState !== "failed" &&
            pc.connectionState !== "failed" &&
            Date.now() - started < 15_000
          ) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            werift = await request("stats");
          }

          // Assert: ICE がつながった後の DTLS が失敗し、どちらも接続しない
          expect(
            [werift.dtlsState, pc.connectionState],
            JSON.stringify(werift),
          ).toContain("failed");
          expect(werift.iceNominated).toBe(true);
          expect(werift.dtlsState).not.toBe("connected");
          expect(pc.connectionState).not.toBe("connected");
          expect(isOpen()).toBe(false);
        } finally {
          await close();
        }
      }, 30_000);
    }

    it(`sdp-hpke-required is refused in the offer / answer: ${name}`, async () => {
      // Arrange: werift を required で、ブラウザを通常の設定で用意する
      const { negotiate, isOpen, close } = await arrange(
        "sdp-hpke-required",
        weriftOffers,
      );
      try {
        // Act / Assert: werift の offer には fingerprint がないためブラウザが拒否し、
        // a=hpke のないブラウザの offer は werift が拒否する。DTLS は始まらない
        await expect(negotiate()).rejects.toThrow(
          weriftOffers ? /^browser: / : /^werift: .*sdp-hpke-required/,
        );
        expect((await request("stats")).dtlsState).not.toBe("connected");
        expect(isOpen()).toBe(false);
      } finally {
        await close();
      }
    }, 30_000);

    it(`sdp-hpke-preferred uses the certificate fingerprint, as configured: ${name}`, async () => {
      // Arrange: werift を preferred で、ブラウザを通常の設定で用意する
      const { negotiate, channelOpened, close } = await arrange(
        "sdp-hpke-preferred",
        weriftOffers,
      );
      try {
        // Act: 交渉し、開いた DataChannel で 1 往復送る
        await negotiate();
        const channel = await channelOpened;
        const reply = new Promise((resolve) => {
          channel.onmessage = ({ data }) => resolve(data);
        });
        channel.send("ping");

        // Assert: 明示した fallback だけが起き、stats が ECDSA の証明書を示す
        expect(await reply).toBe("pingpong");
        expect((await request("stats")).peerAuthentication).toBe(
          "ecdsa_secp256r1_sha256",
        );
      } finally {
        await close();
      }
    }, 40_000);
  }
});
