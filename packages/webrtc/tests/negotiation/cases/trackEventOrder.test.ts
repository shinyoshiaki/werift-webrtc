import { afterEach, describe, expect, test, vi } from "vitest";

import { MediaStreamTrack } from "../../../src";
import {
  addAudioAndVideo,
  CONFIGURATIONS,
  createDeferredRidTrackPeers,
  createPeers,
  type DescriptionEvent,
  recordDescriptionEvents,
  signalingChangeIndex,
  trackEventsSince,
} from "../harness/descriptionBehaviorUtils";

/**
 * W3C webrtc-pc "set the session description": `track` fires after the
 * description and the signaling state are updated and `signalingstatechange`
 * fired, before the promise resolves. A handler sees the m-line of
 * `transceiver.mid` in `remoteDescription` (libraries read its codec there).
 */
describe.each(CONFIGURATIONS)("track event order ($name)", (configuration) => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  function arrange() {
    const peers = createPeers(configuration);
    cleanups.push(peers.close);
    return peers;
  }

  /** Assert: every `track` after `from` came after the signaling change and saw its m-line. */
  function expectTracksAfterSignalingChange(
    events: DescriptionEvent[],
    from: number,
    state: string,
    resolvedAt: number,
    expectedTracks: number,
  ) {
    const change = signalingChangeIndex(events, state, from);
    const tracks = trackEventsSince(events, from);
    // 3 種類の通知 (ontrack / addEventListener / onTrack) が track ごとに届く
    expect(tracks).toHaveLength(expectedTracks * 3);
    expect(change).toBeGreaterThanOrEqual(0);
    for (const track of tracks) {
      const index = events.indexOf(track);
      expect(index).toBeGreaterThan(change);
      expect(index).toBeLessThan(resolvedAt);
      expect(track).toMatchObject({
        signalingState: state,
        remoteHasMid: true,
        trackIsReceiver: true,
      });
      expect(track.mid).toEqual(expect.any(String));
    }
  }

  test("the initial remote offer fires track after have-remote-offer, with its m-lines in remoteDescription", async () => {
    const { a, b } = arrange();
    addAudioAndVideo(a);
    const events = recordDescriptionEvents(b);
    await a.setLocalDescription(await a.createOffer());

    // Act: 初回の offer を適用する (適用前の remoteDescription は null)
    await b.setRemoteDescription(a.localDescription!);
    const resolvedAt = events.length;

    // Assert: 2 本の track が signalingstatechange の後、promise の解決前に届き、remoteDescription に mid がある
    expectTracksAfterSignalingChange(
      events,
      0,
      "have-remote-offer",
      resolvedAt,
      2,
    );
  });

  test("a re-offer fires the new track with the new m-line in remoteDescription", async () => {
    const { a, b } = arrange();
    a.addTransceiver(new MediaStreamTrack({ kind: "audio" }), {
      direction: "sendrecv",
    });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);
    const events = recordDescriptionEvents(b);
    a.addTransceiver(new MediaStreamTrack({ kind: "video" }), {
      direction: "sendrecv",
    });
    await a.setLocalDescription(await a.createOffer());

    // Act: 映像を足した 2 回目の offer を適用する
    await b.setRemoteDescription(a.localDescription!);
    const resolvedAt = events.length;

    // Assert: 新しい track は 2 回目の offer の m-line を見られる
    expectTracksAfterSignalingChange(
      events,
      0,
      "have-remote-offer",
      resolvedAt,
      1,
    );
    expect(trackEventsSince(events, 0)[0].mid).toBe(a.getTransceivers()[1].mid);
  });

  test("the offerer's track fires on the remote answer after stable", async () => {
    const { a, b } = arrange();
    a.addTransceiver("audio", { direction: "sendrecv" });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    const [answerer] = b.getTransceivers();
    await answerer.sender.replaceTrack(new MediaStreamTrack({ kind: "audio" }));
    answerer.direction = "sendrecv";
    await b.setLocalDescription(await b.createAnswer());
    const events = recordDescriptionEvents(a);

    // Act: 送信を含む answer を offerer が適用する
    await a.setRemoteDescription(b.localDescription!);
    const resolvedAt = events.length;

    // Assert: offerer の track は stable への signalingstatechange の後に届き、remoteDescription に mid がある
    expectTracksAfterSignalingChange(events, 0, "stable", resolvedAt, 1);
  });

  test("an m-line with RIDs only (no SSRC) fires track after have-remote-offer", async () => {
    const { a, b } = arrange();
    a.addTransceiver(new MediaStreamTrack({ kind: "video" }), {
      direction: "sendonly",
      sendEncodings: [{ rid: "high" }, { rid: "low" }],
    });
    await a.setLocalDescription(await a.createOffer());
    expect(a.localDescription!.sdp).toContain("a=rid:high send");
    const events = recordDescriptionEvents(b);

    // Act: RID だけの m-line を含む offer を適用する
    await b.setRemoteDescription(a.localDescription!);
    const resolvedAt = events.length;

    // Assert: track は signalingstatechange の後に届き、remoteDescription に mid がある
    expectTracksAfterSignalingChange(
      events,
      0,
      "have-remote-offer",
      resolvedAt,
      1,
    );
  });

  test("an operation that fails after updating the state fires no track (close() in signalingstatechange)", async () => {
    const { a, b } = arrange();
    addAudioAndVideo(a);
    await a.setLocalDescription(await a.createOffer());
    const events = recordDescriptionEvents(b);
    b.addEventListener("signalingstatechange", () => b.close());

    // Act: signalingstatechange の handler が接続を閉じる offer を適用する
    const result = b.setRemoteDescription(a.localDescription!);

    // Assert: 操作は InvalidStateError で失敗し、保留していた track は発火しない
    await expect(result).rejects.toMatchObject({ name: "InvalidStateError" });
    expect(trackEventsSince(events, 0)).toEqual([]);
  });

  test("a throwing track listener stops neither the other listeners, the other tracks nor the operation", async () => {
    const { a, b } = arrange();
    addAudioAndVideo(a);
    await a.setLocalDescription(await a.createOffer());
    const seen: string[] = [];
    b.ontrack = () => {
      throw new Error("ontrack failed");
    };
    b.addEventListener("track", (event) => {
      seen.push(`listener ${event.transceiver.mid}`);
      throw new Error("listener failed");
    });
    b.onTrack.subscribe(() => {
      throw new Error("onTrack failed");
    });

    // Act: どの track の通知でも例外を投げる handler を付けて offer を適用し、answer まで交渉する
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription!);

    // Assert: 操作は成功し、2 本の track それぞれで listener が呼ばれ、交渉が stable まで進む
    expect(seen).toHaveLength(2);
    expect(b.signalingState).toBe("stable");
    expect(a.signalingState).toBe("stable");
  });

  async function arrangeDeferredRidTrack() {
    const peers = await createDeferredRidTrackPeers(configuration);
    cleanups.push(peers.close);
    await peers.reoffer();
    return peers;
  }

  test("a local answer whose commit announces a track fires it after signalingstatechange, before the promise resolves", async () => {
    const { b } = await arrangeDeferredRidTrack();
    const events = recordDescriptionEvents(b);
    const answer = await b.createAnswer();

    // Act: RID を得た m-line の track を commit で通知する answer を適用する
    await b.setLocalDescription(answer);
    const resolvedAt = events.length;

    // Assert: RID の track が stable への signalingstatechange の後、promise の解決前に届く
    expectTracksAfterSignalingChange(events, 0, "stable", resolvedAt, 1);
    expect(b.getTransceivers()[0].receiver.track.rid).toBe("high");
  });

  test("a local answer that fails after its commit fires no track", async () => {
    const { b } = await arrangeDeferredRidTrack();
    const events = recordDescriptionEvents(b);
    const answer = await b.createAnswer();
    // commit の後の完了処理を 1 回だけ失敗させる (失敗注入)
    const internal = b as unknown as {
      completeEndedCurrentGenerations: () => void;
    };
    vi.spyOn(
      internal,
      "completeEndedCurrentGenerations",
    ).mockImplementationOnce(() => {
      throw new Error("injected failure after commit");
    });

    // Act: commit の後で失敗する answer を適用する
    const result = b.setLocalDescription(answer);

    // Assert: 操作は reject され、commit が通知した track は発火しない
    await expect(result).rejects.toThrow("injected failure after commit");
    expect(trackEventsSince(events, 0)).toEqual([]);
  });

  test("a track a failed answer held is announced by the next commit", async () => {
    const { a, b } = await arrangeDeferredRidTrack();
    const internal = b as unknown as {
      completeEndedCurrentGenerations: () => void;
    };
    vi.spyOn(
      internal,
      "completeEndedCurrentGenerations",
    ).mockImplementationOnce(() => {
      throw new Error("injected failure after commit");
    });
    await expect(
      b.setLocalDescription(await b.createAnswer()),
    ).rejects.toThrow();
    await a.setRemoteDescription(b.localDescription!);
    const events = recordDescriptionEvents(b);

    // Act: 次の offer / answer で交渉し直す
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription!);
    await b.setLocalDescription(await b.createAnswer());

    // Assert: 失敗で捨てた RID の track が次の commit で通知される (取りこぼさない)
    const tracks = trackEventsSince(events, 0);
    expect(tracks).toHaveLength(3);
    expect(b.getTransceivers()[0].receiver.track.rid).toBe("high");
  });

  test("close() in a track handler stops the remaining track events", async () => {
    const { a, b } = arrange();
    addAudioAndVideo(a);
    await a.setLocalDescription(await a.createOffer());
    let fired = 0;
    b.ontrack = () => {
      fired++;
      b.close();
    };

    // Act: 最初の track の handler で接続を閉じる (offer には 2 本の track がある)
    await b.setRemoteDescription(a.localDescription!).catch(() => {});

    // Assert: 閉じた後の track は発火しない
    expect(fired).toBe(1);
  });

  test("a refused remote offer fires no track", async () => {
    const { a, b } = arrange();
    addAudioAndVideo(a);
    await a.setLocalDescription(await a.createOffer());
    const events = recordDescriptionEvents(b);
    const broken = a.localDescription!.sdp.replace(
      /^a=group:BUNDLE .*$/m,
      "a=group:BUNDLE unknown",
    );

    // Act: 適用できない (BUNDLE が存在しない mid を指す) offer を適用する
    const result = b.setRemoteDescription({ type: "offer", sdp: broken });

    // Assert: 拒否され、track も signalingstatechange も発火しない
    await expect(result).rejects.toThrow();
    expect(events).toEqual([]);
  });
});
