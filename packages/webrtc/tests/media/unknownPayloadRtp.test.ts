import { describe, expect, test } from "vitest";
import { defaultPeerConfig } from "../../src";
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
});
