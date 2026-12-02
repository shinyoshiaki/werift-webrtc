import { afterEach, describe, expect, test } from "vitest";

import {
  addAudioAndVideo,
  CONFIGURATIONS,
  createPeers,
  payloadTypes,
  removeCodec,
  reorderCodecs,
  rewriteMedia,
  sendingCodec,
  setFmtp,
} from "../harness/descriptionBehaviorUtils";

/**
 * Local offer SDP munging is accepted (intentional deviation from W3C,
 * src/negotiation/offerMunging.ts): narrowing changes are negotiated,
 * changes werift cannot apply are refused without changing anything.
 */
describe.each(CONFIGURATIONS)(
  "local offer munging ($name)",
  (configuration) => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    function arrange() {
      const peers = createPeers(configuration);
      cleanups.push(peers.close);
      addAudioAndVideo(peers.a);
      return peers;
    }

    test("reordered codecs and a changed fmtp are applied and reach the answerer", async () => {
      const { a, b } = arrange();
      const offer = await a.createOffer();
      const audioMid = a.getTransceivers()[0].mid!;
      const [opus, pcmu] = payloadTypes(offer.sdp, audioMid);
      const munged = setFmtp(
        reorderCodecs(offer.sdp, audioMid, [pcmu, opus]),
        audioMid,
        opus,
        "stereo=1;usedtx=1",
      );

      // Act: コーデックの順序と fmtp を書き換えた offer を適用し、answer まで交渉する
      await a.setLocalDescription({ type: "offer", sdp: munged });
      await b.setRemoteDescription(a.localDescription!);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription!);

      // Assert: localDescription と相手の remoteDescription は書き換えた順序と fmtp になる
      expect(payloadTypes(a.localDescription!.sdp, audioMid)).toEqual([
        pcmu,
        opus,
      ]);
      expect(a.localDescription!.sdp).toContain(
        `a=fmtp:${opus} stereo=1;usedtx=1`,
      );
      expect(b.remoteDescription!.sdp).toContain(
        `a=fmtp:${opus} stereo=1;usedtx=1`,
      );
      // Assert: answer 後に送信側が使う Opus は書き換えた fmtp を持つ
      expect(a.signalingState).toBe("stable");
      const codec = sendingCodec(a, audioMid);
      expect(codec?.payloadType).toBe(opus);
      expect(codec?.parameters).toBe("stereo=1;usedtx=1");
    });

    test("a removed codec is not negotiated: the answer and the sender use the remaining one", async () => {
      const { a, b } = arrange();
      const offer = await a.createOffer();
      const audioMid = a.getTransceivers()[0].mid!;
      const [opus, pcmu] = payloadTypes(offer.sdp, audioMid);

      // Act: Opus を消した offer を適用し、answer まで交渉する
      await a.setLocalDescription({
        type: "offer",
        sdp: removeCodec(offer.sdp, audioMid, opus),
      });
      await b.setRemoteDescription(a.localDescription!);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription!);

      // Assert: answer は残った PCMU だけを選び、送信の PT も PCMU になる
      expect(payloadTypes(a.localDescription!.sdp, audioMid)).toEqual([pcmu]);
      expect(payloadTypes(b.localDescription!.sdp, audioMid)).toEqual([pcmu]);
      expect(sendingCodec(a, audioMid)?.payloadType).toBe(pcmu);
    });

    test("the modified offer replaces the created one applied first (a library applies both)", async () => {
      const { a, b } = arrange();
      const offer = await a.createOffer();
      const audioMid = a.getTransceivers()[0].mid!;
      const [opus] = payloadTypes(offer.sdp, audioMid);

      // Act: 作った offer を適用した後、localDescription を書き換えてもう一度適用する
      await a.setLocalDescription(offer);
      await a.setLocalDescription({
        type: "offer",
        sdp: setFmtp(a.localDescription!.sdp, audioMid, opus, "usedtx=1"),
      });
      await b.setRemoteDescription(a.localDescription!);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription!);

      // Assert: 書き換えた offer で交渉が終わる
      expect(a.signalingState).toBe("stable");
      expect(b.remoteDescription!.sdp).toContain(`a=fmtp:${opus} usedtx=1`);
    });

    const UNAPPLICABLE: {
      change: string;
      rewrite: (sdp: string, mid: string) => string;
    }[] = [
      {
        change: "the MID of an m-line",
        rewrite: (sdp, mid) =>
          rewriteMedia(sdp, mid, (section) =>
            section.map((line) => (line === `a=mid:${mid}` ? "a=mid:x" : line)),
          ),
      },
      {
        change: "the kind of an m-line",
        rewrite: (sdp, mid) =>
          rewriteMedia(sdp, mid, ([mLine, ...rest]) => [
            mLine.replace("m=audio", "m=video"),
            ...rest,
          ]),
      },
      {
        change: "a payload type the created offer did not have",
        rewrite: (sdp, mid) =>
          rewriteMedia(sdp, mid, ([mLine, ...rest]) => [
            `${mLine} 120`,
            ...rest,
            "a=rtpmap:120 G722/8000",
          ]),
      },
      {
        change: "the direction",
        rewrite: (sdp, mid) =>
          rewriteMedia(sdp, mid, (section) =>
            section.map((line) =>
              line === "a=sendrecv" ? "a=recvonly" : line,
            ),
          ),
      },
      {
        change: "the BUNDLE group",
        rewrite: (sdp, mid) =>
          sdp.replace(/^a=group:BUNDLE .*$/m, `a=group:BUNDLE ${mid}`),
      },
      {
        change: "the ICE ufrag",
        rewrite: (sdp) => sdp.replace(/a=ice-ufrag:\S+/g, "a=ice-ufrag:munged"),
      },
      {
        change: "the DTLS fingerprint",
        rewrite: (sdp) =>
          sdp.replace(
            /a=fingerprint:sha-256 \S+/g,
            `a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`,
          ),
      },
    ];

    test.each(UNAPPLICABLE)(
      "a change of $change is refused and changes nothing",
      async ({ rewrite }) => {
        const { a } = arrange();
        const offer = await a.createOffer();
        const audioMid = a.getTransceivers()[0].mid!;
        const munged = rewrite(offer.sdp, audioMid);
        expect(munged).not.toBe(offer.sdp);

        // Act: 適用できない書き換えをした offer を適用する
        const result = a.setLocalDescription({ type: "offer", sdp: munged });

        // Assert: InvalidModificationError で拒否され、signaling state・description・transceiver は変わらない
        await expect(result).rejects.toMatchObject({
          name: "InvalidModificationError",
        });
        expect(a.signalingState).toBe("stable");
        expect(a.localDescription).toBeNull();
        expect(a.getTransceivers().map((t) => t.currentDirection)).toEqual([
          null,
          null,
        ]);

        // Act: 作った offer はそのまま適用できる
        await a.setLocalDescription(offer);

        // Assert: 拒否の影響を受けずに have-local-offer になる
        expect(a.signalingState).toBe("have-local-offer");
      },
    );

    test("an m-line left without codecs is refused and changes nothing", async () => {
      const { a } = arrange();
      const offer = await a.createOffer();
      const audioMid = a.getTransceivers()[0].mid!;
      const munged = payloadTypes(offer.sdp, audioMid).reduce(
        (rewritten, pt) => removeCodec(rewritten, audioMid, pt),
        offer.sdp,
      );

      // Act: m-line のコーデックを全て消した offer を適用する (SDP として不正)
      const result = a.setLocalDescription({ type: "offer", sdp: munged });

      // Assert: 拒否され、状態は変わらない
      await expect(result).rejects.toThrow();
      expect(a.signalingState).toBe("stable");
      expect(a.localDescription).toBeNull();
    });

    test("a peer that never created an offer still refuses an offer", async () => {
      const { a, b } = arrange();
      const foreign = await a.createOffer();

      // Act: createOffer() したことのない peer に offer を適用する
      const result = b.setLocalDescription(foreign);

      // Assert: 元にする offer がないので InvalidModificationError で拒否する
      await expect(result).rejects.toMatchObject({
        name: "InvalidModificationError",
      });
      expect(b.signalingState).toBe("stable");
    });
  },
);
