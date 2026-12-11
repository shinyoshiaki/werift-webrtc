import {
  browserName,
  ensurePeerConnected,
  isFirefox,
  peer,
  waitForDataChannelOpen,
} from "../fixture";

/**
 * DTLS 1.3 + X25519MLKEM768 (0x11EC) between werift and the browser under
 * test. Runs in the Chrome suite and in the Firefox job (`firefox-e2e`):
 * - Chrome 149+ offers the hybrid group first with a hybrid share plus an
 *   X25519 share (Blink feature `WebRtcPqcForDtls`); as a DTLS server
 *   (BoringSSL) it picks the client's first supported group.
 * - Firefox 127+ uses DTLS 1.3 by default; with
 *   `media.webrtc.enable_pq_hybrid_kex` (default true) it lists the hybrid
 *   group. Firefox 158+ (`media.webrtc.send_mlkem_keyshare` false) sends only
 *   an X25519 share, so a werift server answers with a HelloRetryRequest for
 *   0x11EC. As a DTLS server (NSS) it uses a group the client sent a share
 *   for, and 158+ also ranks X25519 above the hybrid group: with werift as
 *   DTLS client, "hybrid-preferred" ends with X25519 and only
 *   "hybrid-required" (a hybrid share alone) gets X25519MLKEM768.
 * See packages/dtls/tests/e2e/boringssl/README.md. The browsers do not report
 * the key exchange group in getStats(), so werift's `warpTlsGroup` is checked.
 */
const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];

type WeriftDtlsStats = {
  tlsVersion?: string;
  tlsGroup?: string;
  dtlsRole?: string;
};

const cases = [
  { keyExchange: "hybrid-preferred" },
  { keyExchange: "hybrid-required" },
] as const;

/**
 * The group werift negotiates with the browser under test. Firefox as DTLS
 * server keeps X25519 for "hybrid-preferred" (see above); every other
 * combination ends with X25519MLKEM768.
 */
function expectedTlsGroup(
  keyExchange: (typeof cases)[number]["keyExchange"],
  weriftRole: "client" | "server",
) {
  return isFirefox &&
    weriftRole === "client" &&
    keyExchange === "hybrid-preferred"
    ? "x25519"
    : "X25519MLKEM768";
}

function requestWeriftStats(method: string) {
  return peer.request(method, { type: "stats" }) as Promise<WeriftDtlsStats>;
}

function pingPong(channel: RTCDataChannel) {
  const reply = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pong timeout")), 20_000);
    channel.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(String(event.data));
      },
      { once: true },
    );
  });
  channel.send("ping");
  return reply;
}

describe(`datachannel over DTLS 1.3 X25519MLKEM768 (${browserName})`, () => {
  for (const { keyExchange } of cases) {
    it(`${keyExchange}: browser offerer → werift answerer (werift DTLS client)`, async () => {
      // Arrange: ブラウザが offer し、werift は DTLS 1.3 + hybrid で answer する
      await ensurePeerConnected();
      const method = "dtls_datachannel_offer";
      const pc = new RTCPeerConnection({ iceServers });
      try {
        const channel = pc.createDataChannel("dc");
        const opened = waitForDataChannelOpen(channel);
        pc.onicecandidate = ({ candidate }) => {
          peer
            .request(method, { type: "candidate", payload: candidate })
            .catch(() => {});
        };
        await pc.setLocalDescription(await pc.createOffer());
        const answer = await peer.request(method, {
          type: "init",
          payload: {
            protocolVersions: ["1.3"],
            keyExchange,
            description: pc.localDescription,
          },
        });
        await pc.setRemoteDescription(answer.description);
        await opened;

        // Act: ブラウザ → werift ping、werift → ブラウザ pong
        const reply = await pingPong(channel);

        // Assert: DataChannel が往復し、werift (DTLS client) は DTLS 1.3 で
        // ブラウザ (DTLS server) が選んだグループを使う
        expect(reply).toBe("pingpong");
        const werift = await requestWeriftStats(method);
        expect(werift.dtlsRole).toBe("client");
        expect(werift.tlsVersion).toBe("DTLS 1.3");
        expect(werift.tlsGroup).toBe(expectedTlsGroup(keyExchange, "client"));
      } finally {
        pc.close();
      }
    }, 30_000);

    it(`${keyExchange}: werift offerer → browser answerer (werift DTLS server)`, async () => {
      // Arrange: werift が DTLS 1.3 + hybrid で offer し、ブラウザが answer する
      await ensurePeerConnected();
      const method = "dtls_datachannel_answer";
      const pc = new RTCPeerConnection({ iceServers });
      try {
        const received = new Promise<RTCDataChannel>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("ondatachannel timeout")),
            20_000,
          );
          pc.ondatachannel = ({ channel }) => {
            clearTimeout(timer);
            resolve(channel);
          };
        });
        pc.onicecandidate = ({ candidate }) => {
          peer
            .request(method, { type: "candidate", payload: candidate })
            .catch(() => {});
        };
        const offer = await peer.request(method, {
          type: "init",
          payload: { protocolVersions: ["1.3"], keyExchange },
        });
        await pc.setRemoteDescription(offer.description);
        await pc.setLocalDescription(await pc.createAnswer());
        peer
          .request(method, { type: "answer", payload: pc.localDescription })
          .catch(() => {});
        const channel = await received;
        await waitForDataChannelOpen(channel);

        // Act: ブラウザ → werift ping、werift → ブラウザ pong
        const reply = await pingPong(channel);

        // Assert: DataChannel が往復し、werift (DTLS server) は DTLS 1.3 で
        // X25519MLKEM768 を選んだ
        expect(reply).toBe("pingpong");
        const werift = await requestWeriftStats(method);
        expect(werift.dtlsRole).toBe("server");
        expect(werift.tlsVersion).toBe("DTLS 1.3");
        expect(werift.tlsGroup).toBe(expectedTlsGroup(keyExchange, "server"));
      } finally {
        pc.close();
      }
    }, 30_000);
  }
});
