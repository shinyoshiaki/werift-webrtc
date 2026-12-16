import {
  answerServerDataChannelOffer,
  ensurePeerConnected,
  peer,
  requestServerDone,
  waitForDataChannelOpen,
  waitForEventCondition,
} from "../fixture";

// Issue #927 (RFC 8842 §3.1): fingerprint と ICE 資格情報が同時に変わる
// handover で、werift が同じ RTCDtlsTransport 上に新しい DTLS association を
// 張るときのブラウザとの相互運用。
describe("datachannel/handover", () => {
  it("datachannel_handover_from_browser", async () => {
    // Arrange: werift a とブラウザ (old) を DataChannel で接続する
    const label = "datachannel_handover_from_browser";
    const { pc, channel } = await answerServerDataChannelOffer(label);
    const dc = await channel;
    await waitForDataChannelOpen(dc);
    const dtls = pc.sctp!.transport;
    const dcClosed = waitForEventCondition(
      dc,
      "close",
      () => dc.readyState === "closed",
    );
    const dtlsClosed = waitForEventCondition(
      dtls,
      "statechange",
      () => dtls.state === "closed",
    );

    try {
      // Act: a が別の証明書を持つ werift b へ handover する
      const started = performance.now();
      const result = await peer.request(label, { type: "handover" });
      await Promise.all([dcClosed, dtlsClosed]);

      // Assert: a は b と新しい association で通信でき、ブラウザ側は
      // SCTP ABORT と close_notify で ICE consent の期限 (約 30 秒) を待たずに閉じる
      expect(result).toEqual({
        aDtlsState: "connected",
        oldChannelState: "closed",
        message: "hello from a",
        remoteCertificateIsB: true,
      });
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(dc.readyState).toBe("closed");
      expect(dtls.state).toBe("closed");
    } finally {
      pc.close();
      await requestServerDone(label);
    }
  }, 30_000);

  it("datachannel_handover_to_browser", async () => {
    // Arrange: werift a と werift old を接続済みにし、a の ICE restart offer を受け取る
    const label = "datachannel_handover_to_browser";
    await ensurePeerConnected();
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    pc.onicecandidate = ({ candidate }) => {
      peer
        .request(label, { type: "candidate", payload: candidate })
        .catch(() => {});
    };
    const message = new Promise<string>((resolve) => {
      pc.ondatachannel = ({ channel }) => {
        if (channel.label !== "after") return;
        channel.onmessage = ({ data }) => resolve(String(data));
      };
    });
    const offer = await peer.request(label, { type: "init" });

    try {
      // Act: ブラウザ (new) が自分の証明書と ICE 資格情報で answer を返す
      await pc.setRemoteDescription(offer);
      await pc.setLocalDescription(await pc.createAnswer());
      await peer.request(label, {
        type: "answer",
        payload: pc.localDescription,
      });
      const received = await message;
      const result = await peer.request(label, { type: "result" });

      // Assert: ブラウザが新しい association で a のメッセージを受け取り、
      // a はブラウザの証明書で認証、old は DataChannel と DTLS が閉じる
      expect(received).toBe("hello from a");
      expect(pc.sctp!.transport.state).toBe("connected");
      expect(result).toEqual({
        oldChannelState: "closed",
        oldDtlsState: "closed",
        aDtlsState: "connected",
        remoteCertificateIsBrowser: true,
      });
    } finally {
      pc.close();
      await requestServerDone(label);
    }
  }, 30_000);
});
