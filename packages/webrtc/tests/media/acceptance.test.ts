import { describe, expect, test } from "vitest";

import { RTCPeerConnection } from "../../src";
import {
  MEET_VIDEO_RTX_SSRC,
  MEET_VIDEO_SSRC,
  meetExtmapIds,
} from "../issue/googleMeetInterop.fixture";
import {
  answerMeetShapedOffer,
  connectAudioVideo,
  ext,
  extmapIds,
  negotiateMedia,
  rtxApts,
  URI,
} from "../issue/googleMeetInterop.helpers";

/**
 * Acceptance test of ticket a6ab5802 (react-x11-components PR #1472, Google
 * Meet over werift): werift used to renumber RTP header extensions 1, 2, ...
 * in audio then video order, so one URI had a different ID per m-line and an
 * explicit `id` was lost; now one URI has one ID (as Chrome), explicit IDs are
 * kept or rejected with TypeError, IDs survive setConfiguration, and a
 * Meet-shaped offer keeps its extmap IDs and RTX payload types. Added
 * requirement (ticket 2.6): IDs 15-255 are accepted and sent in the RFC 8285
 * two-byte header form. Real werift
 * peers over local ICE / DTLS / SRTP, and a synthetic Meet-shaped offer.
 */
const TIMEOUT = { timeout: 15_000 };

const extensions = () => ({
  audio: [ext(URI.absSendTime), ext(URI.transportWideCC), ext(URI.sdesMid)],
  video: [
    ext(URI.absSendTime),
    ext(URI.transportWideCC),
    ext(URI.sdesMid),
    ext(URI.videoOrientation, 13),
  ],
});

describe("acceptance: header extension IDs follow the configuration and Meet-shaped SDP keeps its IDs and RTX", () => {
  test(
    "2.2章 仕様 1・2・6: 同じ URI は audio と video で同じ ID、明示 ID は保持され、setConfiguration 後も ID と受信パースが変わらない",
    TIMEOUT,
    async () => {
      // Arrange: ID を明示しない URI と、明示 ID 13 を持つ werift 同士を接続する
      const { pc1, pc2, transceivers, exchange } = await connectAudioVideo(
        { headerExtensions: extensions() },
        { headerExtensions: extensions() },
      );

      try {
        // Assert: offer は 1 URI = 1 ID（修正前は video が 4, 5, 6）で、明示した 13 を保つ
        const offered = extmapIds(pc1.localDescription!.sdp);
        const shared = {
          [URI.absSendTime]: 1,
          [URI.transportWideCC]: 2,
          [URI.sdesMid]: 3,
        };
        expect(offered).toEqual([
          shared,
          { ...shared, [URI.videoOrientation]: 13 },
        ]);

        // Act: 同じ構成を返す setConfiguration と、ID のない同じ URI を逆順で渡す setConfiguration の後に、audio を 1 本足して再交渉する
        pc1.setConfiguration(pc1.getConfiguration());
        const reversed = extensions();
        pc1.setConfiguration({
          headerExtensions: {
            audio: reversed.audio.reverse(),
            video: reversed.video.reverse(),
          },
        });
        pc1.addTransceiver("audio", { direction: "sendonly" });
        await negotiateMedia(pc1, pc2);
        const packets = await exchange();

        // Assert: 既存の m-line も、新しい構成で足した m-line も、最初の offer と同じ ID を使う
        expect(extmapIds(pc1.localDescription!.sdp)).toEqual([
          ...offered,
          shared,
        ]);
        // Assert: 受信側は extension を URI どおりに解釈し、未知の ID がない
        for (const kind of ["audio", "video"] as const) {
          const packet = packets.find((p) => p.kind === kind)!;
          expect(packet.extensions?.[URI.sdesMid]).toBe(transceivers[kind].mid);
          expect(typeof packet.extensions?.[URI.transportWideCC]).toBe(
            "number",
          );
          expect(packet.extensions?.unknown).toBeUndefined();
        }
      } finally {
        await Promise.all([pc1.close(), pc2.close()]);
      }
    },
  );

  test("2.2.1章 決定 1・2.6章 仕様 A: 別 URI に同じ ID、1〜255 外の ID は TypeError で拒否し、範囲外のメッセージは使える範囲と header の形を示し、offer は変わらない", async () => {
    // Arrange: 正しい構成の接続と、その offer の extmap
    const pc = new RTCPeerConnection({ headerExtensions: extensions() });
    pc.addTransceiver("video");
    const before = extmapIds((await pc.createOffer()).sdp);
    const invalid = [
      {
        audio: [ext(URI.absSendTime, 5)],
        video: [ext(URI.videoOrientation, 5)],
      },
      { audio: [], video: [ext(URI.sdesMid, 256)] },
      { audio: [], video: [ext(URI.sdesMid, 4096)] },
    ];

    try {
      for (const headerExtensions of invalid) {
        // Act & Assert: コンストラクタも setConfiguration も TypeError で拒否する
        expect(() => new RTCPeerConnection({ headerExtensions })).toThrow(
          TypeError,
        );
        expect(() => pc.setConfiguration({ headerExtensions })).toThrow(
          TypeError,
        );
      }

      // Assert: 範囲外のメッセージは ID・URI・kind と、1〜255 と one-byte / two-byte の範囲を示す
      expect(() =>
        pc.setConfiguration({
          headerExtensions: { audio: [], video: [ext(URI.sdesMid, 256)] },
        }),
      ).toThrow(
        `id 256 of "${URI.sdesMid}" (video) must be an integer in 1-255: RFC 8285 sends 1-14 in the one-byte header form and 15-255 in the two-byte form`,
      );
      // Assert: 拒否の後も offer の extmap は変わらない
      expect(extmapIds((await pc.createOffer()).sdp)).toEqual(before);
    } finally {
      await pc.close();
    }
  });

  test(
    "2.6章 仕様 C: ID 15 以上を明示した構成は受け入れられ、その kind は two-byte header で送られて受信側が URI どおりに解釈し、ID 14 以下の kind は one-byte のまま",
    TIMEOUT,
    async () => {
      // Arrange: video だけ ID 15 / 200 を明示した werift 同士を接続する
      const { pc1, pc2, transceivers, wire, exchange } =
        await connectAudioVideo(
          {
            headerExtensions: {
              audio: [ext(URI.sdesMid, 3), ext(URI.transportWideCC)],
              video: [
                ext(URI.sdesMid, 15),
                ext(URI.absSendTime, 200),
                ext(URI.transportWideCC),
              ],
            },
          },
          { headerExtensions: extensions() },
        );

      try {
        // Act: 両方の track で送る
        const packets = await exchange();

        // Assert: answer は 15 / 200 をそのまま返す
        expect(extmapIds(pc2.localDescription!.sdp)[1]).toEqual({
          [URI.sdesMid]: 15,
          [URI.absSendTime]: 200,
          [URI.transportWideCC]: 1,
        });
        // Assert: video は two-byte (0x1000)、audio は one-byte (0xBEDE) で届く
        const profileOf = (kind: "audio" | "video") =>
          new Set(
            wire
              .filter((h) => h.ssrc === transceivers[kind].sender.ssrc)
              .map((h) => h.extensionProfile),
          );
        expect(profileOf("video")).toEqual(new Set([0x1000]));
        expect(profileOf("audio")).toEqual(new Set([0xbede]));
        // Assert: 受信側は ID 15 / 200 の extension を URI どおりに解釈する
        const video = packets.find((p) => p.kind === "video")!;
        expect(video.extensions?.[URI.sdesMid]).toBe(transceivers.video.mid);
        expect(video.extensions?.[URI.absSendTime]).toBeDefined();
        expect(video.extensions?.unknown).toBeUndefined();
      } finally {
        await Promise.all([pc1.close(), pc2.close()]);
      }
    },
  );

  test("1章・2.4章: Meet 形状の offer への answer は extmap ID と RTX の apt を引き継ぎ、RTX は元の SSRC / seq に戻る", async () => {
    // Arrange: ID も PT も明示しない werift が Meet 形状の offer に answer する
    const { pc, answer, received, inject } = await answerMeetShapedOffer();

    try {
      // Assert: answer は offer の ID（BUNDLE で共通の 2・3・4）と RTX 97→96 / 99→98 を保つ
      const [audio, video] = extmapIds(answer);
      expect(audio).toEqual(meetExtmapIds.audio);
      expect(video[URI.absSendTime]).toBe(2);
      expect(video[URI.videoOrientation]).toBe(13);
      expect(rtxApts(answer)[1]).toEqual({ 97: 96, 99: 98 });

      // Act: Meet が RTX 97 で seq 19 を再送したパケットを流す
      inject({
        ssrc: MEET_VIDEO_RTX_SSRC,
        payloadType: 97,
        sequenceNumber: 700,
        payload: Buffer.from([0, 19, 0x76, 0x70]),
      });

      // Assert: FID group の media SSRC・apt の PT・元の seq に戻って video track に届く
      const repaired = received.find((r) => r.kind === "video")!;
      expect({
        ssrc: repaired.header.ssrc,
        payloadType: repaired.header.payloadType,
        sequenceNumber: repaired.header.sequenceNumber,
        type: repaired.info?.type,
      }).toEqual({
        ssrc: MEET_VIDEO_SSRC,
        payloadType: 96,
        sequenceNumber: 19,
        type: "retransmission",
      });
    } finally {
      await pc.close();
    }
  });
});
