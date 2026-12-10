import {
  assertNegotiatedVersions,
  BROWSER_HYBRID_DTLS_CASES,
  type BrowserHybridDtlsTestCase,
  ensureDtlsPeer,
  getChromiumDtlsStats,
  peer,
  pingPong,
  requestWeriftStats,
  waitForChannelOpen,
  waitForRtcpPath,
  waitVideoPlay,
} from "./fixture";

const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];

/** Chromium offerer: werift answers `a=setup:active` and is the DTLS client. */
async function chromiumOffererDataChannel(testCase: BrowserHybridDtlsTestCase) {
  const method = "dtls_datachannel_offer";
  const pc = new RTCPeerConnection({ iceServers });
  try {
    const channel = pc.createDataChannel("dc");
    const opened = waitForChannelOpen(channel);
    pc.onicecandidate = ({ candidate }) => {
      peer
        .request(method, { type: "candidate", payload: candidate })
        .catch(() => {});
    };
    await pc.setLocalDescription(await pc.createOffer());
    const answer = await peer.request(method, {
      type: "init",
      payload: {
        protocolVersions: testCase.weriftVersions,
        keyExchange: testCase.weriftKeyExchange,
        hybridKeyShares: testCase.weriftHybridKeyShares,
        description: pc.localDescription,
      },
    });
    await pc.setRemoteDescription(answer.description);
    await opened;

    // Act: Chromium → werift ping、werift → Chromium pong
    await pingPong(channel);

    // Assert: werift が DTLS client で、期待した version / group で交渉した
    const { werift } = await assertNegotiatedVersions(pc, method, testCase);
    expect(werift.dtlsRole).toBe("client");
  } finally {
    pc.close();
  }
}

/** werift offerer: Chromium answers `a=setup:active`, so werift is the DTLS server. */
async function weriftOffererDataChannel(testCase: BrowserHybridDtlsTestCase) {
  const method = "dtls_datachannel_answer";
  const pc = new RTCPeerConnection({ iceServers });
  try {
    const opened = new Promise<RTCDataChannel>((resolve, reject) => {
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
      payload: {
        protocolVersions: testCase.weriftVersions,
        keyExchange: testCase.weriftKeyExchange,
        hybridKeyShares: testCase.weriftHybridKeyShares,
      },
    });
    await pc.setRemoteDescription(offer.description);
    await pc.setLocalDescription(await pc.createAnswer());
    peer
      .request(method, { type: "answer", payload: pc.localDescription })
      .catch(() => {});
    const channel = await opened;
    await waitForChannelOpen(channel);

    // Act: Chromium → werift ping、werift → Chromium pong
    await pingPong(channel);

    // Assert: werift が DTLS server で、期待した version / group で交渉した
    const { werift } = await assertNegotiatedVersions(pc, method, testCase);
    expect(werift.dtlsRole).toBe("server");
  } finally {
    pc.close();
  }
}

async function waitForInboundRtp(pc: RTCPeerConnection, timeoutMs = 20_000) {
  const started = Date.now();
  for (;;) {
    const stats = await getChromiumDtlsStats(pc);
    if (stats.inboundRtpPackets > 0) {
      return stats;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error("chromium inbound-rtp packetsReceived stayed 0");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function remoteVideoPlayed(pc: RTCPeerConnection) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("remote video timeout")),
      20_000,
    );
    pc.ontrack = async ({ track }) => {
      try {
        await waitVideoPlay(track);
        clearTimeout(timer);
        resolve();
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    };
  });
}

async function mediaBothWays(
  testCase: BrowserHybridDtlsTestCase,
  weriftOffers: boolean,
) {
  const method = weriftOffers ? "dtls_media_answer" : "dtls_media_offer";
  const pc = new RTCPeerConnection({ iceServers });
  try {
    const played = remoteVideoPlayed(pc);
    const [track] = (
      await navigator.mediaDevices.getUserMedia({ video: true })
    ).getTracks();
    pc.addTrack(track);
    pc.onicecandidate = ({ candidate }) => {
      peer
        .request(method, { type: "candidate", payload: candidate })
        .catch(() => {});
    };
    const settings = {
      protocolVersions: testCase.weriftVersions,
      keyExchange: testCase.weriftKeyExchange,
      hybridKeyShares: testCase.weriftHybridKeyShares,
    };
    if (weriftOffers) {
      const offer = await peer.request(method, {
        type: "init",
        payload: settings,
      });
      await pc.setRemoteDescription(offer.description);
      await pc.setLocalDescription(await pc.createAnswer());
      peer
        .request(method, { type: "answer", payload: pc.localDescription })
        .catch(() => {});
    } else {
      await pc.setLocalDescription(await pc.createOffer());
      const answer = await peer.request(method, {
        type: "init",
        payload: { ...settings, description: pc.localDescription },
      });
      await pc.setRemoteDescription(answer.description);
    }

    // Act: werift → Chromium の映像再生と、Chromium → werift の RTP / RTCP を待つ
    await played;
    await waitForInboundRtp(pc);
    await waitForRtcpPath(pc, method);

    // Assert: SRTP が双方向に流れ、DTLS 1.3 + 期待した group のまま
    const werift = await requestWeriftStats(method);
    expect(werift.rtpPacketsReceived).toBeGreaterThan(0);
    expect(werift.dtlsRole).toBe(weriftOffers ? "server" : "client");
    await assertNegotiatedVersions(pc, method, testCase);
  } finally {
    pc.close();
  }
}

describe("dtls X25519MLKEM768 hybrid key exchange against Chromium", () => {
  for (const testCase of BROWSER_HYBRID_DTLS_CASES) {
    it(`${testCase.name}: Chromium offerer → werift answerer (werift DTLS client) datachannel`, async () => {
      // Arrange: e2e サーバとの接続
      await ensureDtlsPeer();

      // Act / Assert: chromiumOffererDataChannel 内のコメントを参照
      await chromiumOffererDataChannel(testCase);
    }, 30_000);

    it(`${testCase.name}: werift offerer → Chromium answerer (werift DTLS server) datachannel`, async () => {
      // Arrange: e2e サーバとの接続
      await ensureDtlsPeer();

      // Act / Assert: weriftOffererDataChannel 内のコメントを参照
      await weriftOffererDataChannel(testCase);
    }, 30_000);
  }

  const required = BROWSER_HYBRID_DTLS_CASES.find(
    (testCase) => testCase.weriftKeyExchange === "hybrid-required",
  )!;

  it("hybrid-required DTLS 1.3: Chromium offerer media (SRTP keyed by the hybrid handshake, werift DTLS client)", async () => {
    // Arrange: e2e サーバとの接続
    await ensureDtlsPeer();

    // Act / Assert: mediaBothWays 内のコメントを参照
    await mediaBothWays(required, false);
  }, 50_000);

  it("hybrid-required DTLS 1.3: werift offerer media (SRTP keyed by the hybrid handshake, werift DTLS server)", async () => {
    // Arrange: e2e サーバとの接続
    await ensureDtlsPeer();

    // Act / Assert: mediaBothWays 内のコメントを参照
    await mediaBothWays(required, true);
  }, 50_000);
});
