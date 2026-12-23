import { peer, requestServerDone, sleep } from "../fixture";

const LABEL = "datachannel_early_message";
const COUNT = 5;
// testTimeout (20s) より先に、止まった段階を示して失敗させる。
const REPORT_TIMEOUT_MS = 15_000;

describe("datachannel: messages sent from ondatachannel on a werift unordered channel", () => {
  it("werift opens its channel before it delivers the first message (RFC 8832 section 6)", async () => {
    // Arrange: werift が unordered channel を作った offer に answer する。
    if (!peer.connected) await new Promise<void>((r) => peer.on("open", r));
    await sleep(100);
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    });
    pc.onicecandidate = ({ candidate }) => {
      peer
        .request(LABEL, { type: "candidate", payload: candidate })
        .catch(() => {});
    };
    // 止まった段階をタイムアウトのエラーに出す。
    let stage = "waiting for werift's channel (ondatachannel)";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = new Promise<{
      events: string[];
      messagesReceived: number;
    }>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out ${stage}`)),
        REPORT_TIMEOUT_MS,
      );
      pc.ondatachannel = ({ channel }) => {
        stage = "waiting for werift's report of the received messages";
        channel.onmessage = ({ data }) => resolve(JSON.parse(data));
        // Act: ondatachannel ですぐに unordered で連続送信する (werift の ACK を追い越しうる)。
        for (let i = 0; i < COUNT; i++) channel.send(`m${i}`);
      };
    }).finally(() => clearTimeout(timer));
    // シグナリングで失敗した場合も未処理の reject にしない。
    report.catch(() => {});

    try {
      const offer = await peer.request(LABEL, {
        type: "init",
        payload: { count: COUNT },
      });
      await pc.setRemoteDescription(offer);
      await pc.setLocalDescription(await pc.createAnswer());
      await peer.request(LABEL, {
        type: "answer",
        payload: pc.localDescription,
      });
      const { events, messagesReceived } = await report;

      // Assert: werift 側では open が最初の message より先に通知され、message はすべて open の間に届く。
      expect(events.slice(0, 2)).toEqual(["state:open", "open"]);
      expect(events.slice(2)).toEqual(
        Array.from({ length: COUNT }, () => "message:open"),
      );
      expect(messagesReceived).toBe(COUNT);
    } finally {
      pc.close();
      await requestServerDone(LABEL);
    }
  });
});
