import { describe, expect, test } from "vitest";
import { defaultPeerConfig, type RtpPacket } from "../../src";
import {
  collectReceivedRtp,
  createMediaRtpPacket,
  createPaddingOnlyRtpPacket,
  createSimulcastRtxReceiver,
  createVideoReceiver,
  getReceiverNack,
  simulcastExtensions,
} from "./rtpReceiverTestUtils";

const unknownPt = 120;
const optIn = { ...defaultPeerConfig, deliverUnknownPayloadRtp: true };

describe("deliverUnknownPayloadRtp", () => {
  test("SSRC 経路: 既定では未交渉 PT のパケットは配送されない", () => {
    // Arrange: 既定設定の受信側
    const { receiver, track } = createVideoReceiver({ nack: true });
    const received = collectReceivedRtp(track);

    // Act: 未交渉 PT のパケットを受け取る
    receiver.handleRtpBySsrc(
      createMediaRtpPacket({ payloadType: unknownPt }),
      {},
    );

    // Assert: 何も配送されない
    expect(received).toEqual([]);
  });

  test("SSRC 経路: opt-in で unknownPayload として配送され、統計・NACK・mute・header に触れない", () => {
    // Arrange: opt-in の受信側。media で header を設定済みにし、mute に戻しておく
    const { receiver, track, ssrc } = createVideoReceiver({
      nack: true,
      peerConfig: optIn,
    });
    const received = collectReceivedRtp(track);
    receiver.handleRtpBySsrc(createMediaRtpPacket({ sequenceNumber: 1 }), {});
    track.muted = true;
    const header = track.header;
    received.length = 0;

    // Act: seq が飛んだ未交渉 PT のパケット (seq 5) を受け取る
    receiver.handleRtpBySsrc(
      createMediaRtpPacket({ sequenceNumber: 5, payloadType: unknownPt }),
      {},
    );

    // Assert: type 付きで届き、mute と header は変わらず、NACK の欠損 (seq 2-4) も作られない
    expect(received).toEqual([
      { seq: 5, type: "unknownPayload", payloadLen: 4 },
    ]);
    expect(track.muted).toBe(true);
    expect(track.header).toBe(header);
    expect(getReceiverNack(receiver).lostSeqNumbersOf(ssrc)).toEqual([]);
  });

  test("SSRC 経路: opt-in でも未交渉 PT の padding-only は配送されない", () => {
    // Arrange
    const { receiver, track } = createVideoReceiver({ peerConfig: optIn });
    const received = collectReceivedRtp(track);
    const padding = createPaddingOnlyRtpPacket({ sequenceNumber: 3 });
    padding.header.payloadType = unknownPt;

    // Act
    receiver.handleRtpBySsrc(padding, {});

    // Assert: media を含まないので届かない
    expect(received).toEqual([]);
  });

  test("SSRC 経路: opt-in + filterProbePaddingOnReceiveRtp でも emitReceiveRtp を通り配送される", () => {
    // Arrange
    const { receiver, track } = createVideoReceiver({
      peerConfig: { ...optIn, filterProbePaddingOnReceiveRtp: true },
    });
    const received = collectReceivedRtp(track);

    // Act
    receiver.handleRtpBySsrc(
      createMediaRtpPacket({ sequenceNumber: 9, payloadType: unknownPt }),
      {},
    );

    // Assert: padding がないので seq は変わらず届く
    expect(received).toEqual([
      { seq: 9, type: "unknownPayload", payloadLen: 4 },
    ]);
  });

  test.each([
    ["既定では配送されない", false, 0],
    ["opt-in で配送される", true, 1],
  ])("RID 経路: %s", (_name, enabled, count) => {
    // Arrange: RID で解決される simulcast 受信側
    const { receiver } = createSimulcastRtxReceiver({
      peerConfig: { ...defaultPeerConfig, deliverUnknownPayloadRtp: enabled },
    });
    const track = receiver.trackByRID.high;
    const received = collectReceivedRtp(track);

    // Act: 未交渉 PT のパケットを RID 付きで受け取る
    receiver.handleRtpByRid(
      createMediaRtpPacket({ ssrc: 4321, payloadType: unknownPt }),
      "high",
      simulcastExtensions({ rid: "high" }) as never,
    );

    // Assert: opt-in のときだけ unknownPayload として届き、経路は学習されない
    expect(received.map((r) => r.type)).toEqual(
      count ? ["unknownPayload"] : [],
    );
    expect(receiver.trackBySSRC[4321]).toBeUndefined();
  });

  describe.each(["SSRC", "RID"] as const)(
    "%s 経路: SRTP の鍵が変わった後",
    (route) => {
      /** Arrange: 両方の opt-in で受信中の受信側。受信の関数は番号の列を渡す */
      const rekeyableReceiver = () => {
        const { receiver, track, dtls } = createVideoReceiver({
          peerConfig: { ...optIn, filterProbePaddingOnReceiveRtp: true },
        });
        receiver.trackByRID.high = track;
        dtls.srtp = {} as typeof dtls.srtp;
        const received = collectReceivedRtp(track);
        const receive = (packet: RtpPacket) =>
          route === "SSRC"
            ? receiver.handleRtpBySsrc(packet, {})
            : receiver.handleRtpByRid(packet, "high", {});
        return {
          received,
          rekey: () => {
            dtls.srtp = {} as typeof dtls.srtp;
          },
          padding: (sequenceNumber: number) =>
            receive(createPaddingOnlyRtpPacket({ sequenceNumber })),
          media: (sequenceNumber: number) =>
            receive(createMediaRtpPacket({ sequenceNumber })),
          unknown: (sequenceNumber: number) =>
            receive(
              createMediaRtpPacket({ sequenceNumber, payloadType: unknownPt }),
            ),
          stop: () => receiver.stop(),
        };
      };

      test("最初に届く未交渉 PT の番号を、前の鍵の padding の分だけ詰めない", () => {
        // Arrange: 前の鍵で padding を 1 個除いている
        const peer = rekeyableReceiver();
        peer.padding(10);

        // Act: 鍵が変わり、未交渉 PT の 11、交渉済み PT の 12 の順に届く
        peer.rekey();
        peer.unknown(11);
        peer.media(12);
        peer.stop();

        // Assert: どちらも届いた番号のまま渡す
        expect(peer.received.map(({ seq, type }) => [seq, type])).toEqual([
          [11, "unknownPayload"],
          [12, "media"],
        ]);
      });

      test("前の鍵で未交渉 PT しか届いていなくても、新しい鍵の padding の分を詰める", () => {
        // Arrange: 前の鍵では、未交渉 PT の先の番号だけが届いている
        const peer = rekeyableReceiver();
        peer.unknown(1000);
        peer.received.length = 0;

        // Act: 鍵が変わり、後ろの番号の padding と媒体が届く
        peer.rekey();
        peer.padding(10);
        peer.media(11);
        peer.stop();

        // Assert: 前の鍵の番号と比べて padding を遅着と見なさない
        expect(peer.received.map(({ seq }) => seq)).toEqual([10]);
      });
    },
  );
});
