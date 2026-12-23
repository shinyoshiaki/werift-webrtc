import {
  ensurePeerConnected,
  peer,
  requestServerDone,
  waitVideoPlay,
} from "../fixture";

/**
 * react-x11-components PR #1472 (Google Meet over werift): the browser keeps
 * the RTP header extension IDs and RTX payload types werift offers, and
 * werift's answer keeps the browser's.
 */

const ABS_SEND_TIME =
  "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time";
const TRANSPORT_CC =
  "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01";
const MID = "urn:ietf:params:rtp-hdrext:sdes:mid";
const VIDEO_ORIENTATION = "urn:3gpp:video-orientation";

const sections = (sdp: string) => sdp.split(/\r\n(?=m=)/).slice(1);

/** `{ uri: id }` of the `a=extmap` lines, per m-line. */
const extmapIds = (sdp: string): Record<string, number>[] =>
  sections(sdp).map((section) =>
    Object.fromEntries(
      [...section.matchAll(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/gm)].map(
        ([, id, uri]) => [uri, Number(id)],
      ),
    ),
  );

/** `{ rtx PT: apt }` per m-line. */
const rtxApts = (sdp: string): Record<number, number>[] =>
  sections(sdp).map((section) =>
    Object.fromEntries(
      [...section.matchAll(/^a=rtpmap:(\d+) rtx\/90000/gim)].map(([, pt]) => [
        Number(pt),
        Number(new RegExp(`^a=fmtp:${pt} apt=(\\d+)`, "m").exec(section)?.[1]),
      ]),
    ),
  );

/** The URIs of `answer` with the IDs `offer` gave them in the same m-line. */
const idsOfferedFor = (
  offer: Record<string, number>[],
  answer: Record<string, number>[],
) =>
  answer.map((section, i) =>
    Object.fromEntries(Object.keys(section).map((uri) => [uri, offer[i][uri]])),
  );

type Negotiated = {
  kind: string;
  mid: string;
  headerExtensions: { id: number; uri: string }[];
  codecs: { payloadType: number; mimeType: string; parameters?: string }[];
}[];

/** `{ uri: id }` werift negotiated, in the m-line order of `sdp` (matched by MID). */
const negotiatedIds = (negotiated: Negotiated, sdp: string) =>
  sections(sdp).map((section) => {
    const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
    const transceiver = negotiated.find((t) => t.mid === mid);
    return Object.fromEntries(
      (transceiver?.headerExtensions ?? []).map(({ id, uri }) => [uri, id]),
    );
  });

const newBrowserPeer = (label: string) => {
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(label, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  const video = new Promise<MediaStreamTrack>((resolve) => {
    pc.ontrack = ({ track }) => {
      if (track.kind === "video") resolve(track);
    };
  });
  return { pc, video };
};

describe("mediachannel_header_extension", () => {
  it.each([
    { variant: "shared" },
    { variant: "perKind" },
    { variant: "twoByte" },
  ] as const)(
    "werift offer ($variant) → browser answer keeps werift's extmap IDs and RTX PTs",
    async ({ variant }) => {
      const label = "mediachannel_header_extension_offer";
      // Arrange
      await ensurePeerConnected();
      const { pc, video } = newBrowserPeer(label);

      try {
        // Act: werift の offer に browser が answer する
        const offer: RTCSessionDescriptionInit = await peer.request(label, {
          type: "init",
          payload: { variant },
        });
        await pc.setRemoteDescription(offer);
        await pc.setLocalDescription(await pc.createAnswer());
        const { negotiated } = (await peer.request(label, {
          type: "answer",
          payload: pc.localDescription,
        })) as { negotiated: Negotiated };

        // Assert: werift の offer は構成どおりの ID を出す
        const offered = extmapIds(offer.sdp!);
        if (variant === "shared") {
          // 同じ URI は audio と video で同じ ID (1 URI = 1 ID)、明示した 13 はそのまま
          expect(offered).toEqual([
            {
              "urn:ietf:params:rtp-hdrext:ssrc-audio-level": 1,
              [ABS_SEND_TIME]: 2,
              [TRANSPORT_CC]: 3,
              [MID]: 4,
            },
            {
              [ABS_SEND_TIME]: 2,
              [TRANSPORT_CC]: 3,
              [MID]: 4,
              [VIDEO_ORIENTATION]: 13,
            },
          ]);
          expect(rtxApts(offer.sdp!)[1]).toEqual({ 97: 96, 99: 98 });
        } else if (variant === "perKind") {
          // 同じ URI を kind ごとに別の ID で明示した構成
          expect(offered).toEqual([
            { [ABS_SEND_TIME]: 2, [MID]: 4 },
            { [ABS_SEND_TIME]: 9, [MID]: 4, [TRANSPORT_CC]: 1 },
          ]);
        } else {
          // ID 15 以上 (two-byte header で送る) を明示した構成
          expect(offered).toEqual([
            { [MID]: 15 },
            { [MID]: 15, [TRANSPORT_CC]: 100, [ABS_SEND_TIME]: 200 },
          ]);
        }
        // Assert: browser の answer は URI ごとに werift の ID をそのまま返し、mid は必ず返す
        const answered = extmapIds(pc.localDescription!.sdp);
        expect(answered).toEqual(idsOfferedFor(offered, answered));
        for (const section of answered) {
          expect(section[MID]).toBe(variant === "twoByte" ? 15 : 4);
        }
        // Assert: werift が交渉した extension は answer と一致する
        expect(negotiatedIds(negotiated, pc.localDescription!.sdp)).toEqual(
          answered,
        );
        // Assert: answer の RTX は offer の PT と apt のまま
        const offeredRtx = rtxApts(offer.sdp!)[1];
        const answeredRtx = rtxApts(pc.localDescription!.sdp)[1];
        expect(Object.keys(answeredRtx).length).toBeGreaterThan(0);
        for (const [pt, apt] of Object.entries(answeredRtx)) {
          expect(offeredRtx[Number(pt)]).toBe(apt);
        }

        // Assert: 交渉した extension つきの VP8 が再生される
        await waitVideoPlay(await video);
        if (variant === "twoByte") {
          // Assert: browser は two-byte header の transport-cc (ID 100) を読み、feedback を返す
          let twccFeedback = 0;
          for (let i = 0; i < 50 && twccFeedback === 0; i++) {
            ({ twccFeedback } = await peer.request(label, { type: "stats" }));
            if (twccFeedback === 0)
              await new Promise((r) => setTimeout(r, 100));
          }
          expect(twccFeedback).toBeGreaterThan(0);
        }
      } finally {
        pc.close();
        await requestServerDone(label);
      }
    },
    20_000,
  );

  it("browser offer → werift answer keeps the browser's extmap IDs and RTX PTs", async () => {
    const label = "mediachannel_header_extension_answer";
    // Arrange: werift は abs-send-time に browser が使わない ID 12 を明示している
    await ensurePeerConnected();
    await peer.request(label, { type: "init" });
    const { pc, video } = newBrowserPeer(label);
    pc.addTransceiver("audio", { direction: "recvonly" });
    pc.addTransceiver("video", { direction: "recvonly" });

    try {
      // Act: browser の offer に werift が answer する
      await pc.setLocalDescription(await pc.createOffer());
      const { answer, negotiated } = (await peer.request(label, {
        type: "offer",
        payload: pc.localDescription,
      })) as { answer: RTCSessionDescriptionInit; negotiated: Negotiated };
      await pc.setRemoteDescription(answer);

      // Assert: werift の answer は URI ごとに browser の ID を使う (自分の構成の ID 12 ではない)
      const offered = extmapIds(pc.localDescription!.sdp);
      const answered = extmapIds(answer.sdp!);
      expect(answered).toEqual(idsOfferedFor(offered, answered));
      expect(answered[1][MID]).toBe(offered[1][MID]);
      if (offered[1][ABS_SEND_TIME] !== undefined) {
        expect(answered[1][ABS_SEND_TIME]).toBe(offered[1][ABS_SEND_TIME]);
      }
      expect(negotiatedIds(negotiated, answer.sdp!)).toEqual(answered);
      // Assert: answer の RTX は browser の offer の PT と apt のまま
      const offeredRtx = rtxApts(pc.localDescription!.sdp)[1];
      const answeredRtx = rtxApts(answer.sdp!)[1];
      expect(Object.keys(answeredRtx).length).toBeGreaterThan(0);
      for (const [pt, apt] of Object.entries(answeredRtx)) {
        expect(offeredRtx[Number(pt)]).toBe(apt);
      }

      // Assert: werift の VP8 が再生される
      await waitVideoPlay(await video);
    } finally {
      pc.close();
      await requestServerDone(label);
    }
  }, 20_000);
});
