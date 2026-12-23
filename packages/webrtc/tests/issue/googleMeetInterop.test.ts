import {
  type Extension,
  type ExtensionProfile,
  MediaDescription,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
  SessionDescription,
} from "../../src";
import { fitHeaderExtensionsToSession } from "../../src/negotiation/headerExtensionIds";
import { SDPManager } from "../../src/sdpManager";
import { connectUpstream } from "../media/headerExtensionForwarding.helpers";
import { waitUntil } from "../utils";
import {
  MEET_AUDIO_SSRC,
  MEET_VIDEO_RTX_SSRC,
  MEET_VIDEO_SSRC,
  meetExtmapIds,
} from "./googleMeetInterop.fixture";
import {
  answerMeetShapedOffer,
  connectAudioVideo,
  connectRtxVideo,
  ext,
  extmapIds,
  meetAnswererConfig,
  negotiateMedia,
  rtx,
  rtxApts,
  ssrcLayout,
  URI,
  vp8,
  vp9,
} from "./googleMeetInterop.helpers";

/**
 * react-x11-components PR #1472: joining Google Meet over werift failed with
 * `DisconnectedError, EndCause = 16`. These tests pin werift's side of the
 * four compatibility fixes of that PR: RTX on video, the header extension
 * IDs, the description a page modifies, and (out of werift's scope) device
 * enumeration.
 */

const offerExtmapIds = async (pc: RTCPeerConnection) => {
  pc.addTransceiver("audio");
  pc.addTransceiver("video");
  return extmapIds((await pc.createOffer()).sdp);
};

describe("react-x11-components PR #1472: header extension IDs", () => {
  test("明示した extension ID は offer の extmap にそのまま出る", async () => {
    // Arrange: Meet が空き ID (2〜4 以外) に独自 extension を足せるよう、ID を Chrome と同じに固定する
    const pc = new RTCPeerConnection({
      headerExtensions: {
        audio: [
          ext(URI.absSendTime, 2),
          ext(URI.transportWideCC, 3),
          ext(URI.sdesMid, 4),
        ],
        video: [
          ext(URI.absSendTime, 2),
          ext(URI.transportWideCC, 3),
          ext(URI.sdesMid, 4),
          ext(URI.toffset, 14),
        ],
      },
    });

    // Act: audio と video の offer を作る
    const ids = await offerExtmapIds(pc);

    // Assert: 明示した ID がどの m-line でも振り直されない
    expect(ids).toEqual([
      { [URI.absSendTime]: 2, [URI.transportWideCC]: 3, [URI.sdesMid]: 4 },
      {
        [URI.absSendTime]: 2,
        [URI.transportWideCC]: 3,
        [URI.sdesMid]: 4,
        [URI.toffset]: 14,
      },
    ]);
    await pc.close();
  });

  test("ID を明示しない同じ URI は audio と video で同じ ID になり、別の URI は別の ID になる", async () => {
    // Arrange: ID を書かない構成と、片方の kind だけ ID を明示した構成
    const unnumbered = new RTCPeerConnection({
      headerExtensions: {
        audio: [
          ext(URI.audioLevelIndication),
          ext(URI.absSendTime),
          ext(URI.transportWideCC),
        ],
        video: [
          ext(URI.absSendTime),
          ext(URI.transportWideCC),
          ext(URI.sdesMid),
          ext(URI.videoOrientation),
        ],
      },
    });
    const partlyNumbered = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.absSendTime, 7), ext(URI.audioLevelIndication)],
        video: [ext(URI.absSendTime), ext(URI.transportWideCC)],
      },
    });

    // Act: それぞれの offer を作る
    const unnumberedIds = await offerExtmapIds(unnumbered);
    const partlyNumberedIds = await offerExtmapIds(partlyNumbered);

    // Assert: BUNDLE 内で 1 URI = 1 ID (Chrome と同じ)。新しい URI は空いている最小の ID を audio → video の順に使う
    expect(unnumberedIds).toEqual([
      {
        [URI.audioLevelIndication]: 1,
        [URI.absSendTime]: 2,
        [URI.transportWideCC]: 3,
      },
      {
        [URI.absSendTime]: 2,
        [URI.transportWideCC]: 3,
        [URI.sdesMid]: 4,
        [URI.videoOrientation]: 5,
      },
    ]);
    // Assert: 未指定の側は同じ URI の明示 ID を使い、他の URI は明示 ID を避ける
    expect(partlyNumberedIds).toEqual([
      { [URI.absSendTime]: 7, [URI.audioLevelIndication]: 1 },
      { [URI.absSendTime]: 7, [URI.transportWideCC]: 2 },
    ]);
    await Promise.all([unnumbered.close(), partlyNumbered.close()]);
  });

  const rejected = [
    {
      name: "同じ kind の別 URI に同じ ID",
      audio: [ext(URI.absSendTime, 2), ext(URI.transportWideCC, 2)],
      video: [],
      message: `id 2 is used by both "${URI.absSendTime}" (audio) and "${URI.transportWideCC}" (audio)`,
    },
    {
      name: "audio と video の別 URI に同じ ID",
      audio: [ext(URI.audioLevelIndication, 5)],
      video: [ext(URI.videoOrientation, 5)],
      message: `id 5 is used by both "${URI.audioLevelIndication}" (audio) and "${URI.videoOrientation}" (video)`,
    },
    ...[0, 256, 4096, 1.5].map((id) => ({
      name: `ID ${id}`,
      audio: [],
      video: [ext(URI.sdesMid, id)],
      message: `id ${id} of "${URI.sdesMid}" (video) must be an integer in 1-255: RFC 8285 sends 1-14 in the one-byte header form and 15-255 in the two-byte form, and reserves 0 for padding`,
    })),
  ];

  test.each(rejected)(
    "異なる URI が同じ ID を明示した構成と 1〜255 の整数でない ID は TypeError になり、config は変わらない ($name)",
    async ({ audio, video, message }) => {
      // Arrange: 正しい構成で作った接続と、その offer の extmap
      const pc = new RTCPeerConnection({
        headerExtensions: { video: [ext(URI.absSendTime)] },
      });
      pc.addTransceiver("video");
      const before = pc.getConfiguration().headerExtensions;
      const offerBefore = extmapIds((await pc.createOffer()).sdp);

      // Act & Assert: コンストラクタと setConfiguration の両方が TypeError で拒否する
      expect(
        () => new RTCPeerConnection({ headerExtensions: { audio, video } }),
      ).toThrow(TypeError);
      expect(() =>
        pc.setConfiguration({ headerExtensions: { audio, video } }),
      ).toThrow(message);

      // Assert: 拒否した後も config と次の offer の extmap は変わらない
      expect(pc.getConfiguration().headerExtensions).toEqual(before);
      expect(extmapIds((await pc.createOffer()).sdp)).toEqual(offerBefore);
      await pc.close();
    },
  );

  test("同じ URI を両方の kind に同じ ID、または kind ごとに別の ID で明示した構成は受け入れる", async () => {
    // Arrange: Chrome の SDP から写した構成と、kind ごとに ID を変えた構成
    const copied = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.absSendTime, 2)],
        video: [ext(URI.absSendTime, 2)],
      },
    });
    const perKind = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.absSendTime, 2)],
        video: [ext(URI.absSendTime, 9), ext(URI.transportWideCC)],
      },
    });

    // Act: offer を作る
    const copiedIds = await offerExtmapIds(copied);
    const perKindIds = await offerExtmapIds(perKind);

    // Assert: どちらも例外にならず、指定どおりの ID が出る
    expect(copiedIds).toEqual([
      { [URI.absSendTime]: 2 },
      { [URI.absSendTime]: 2 },
    ]);
    expect(perKindIds).toEqual([
      { [URI.absSendTime]: 2 },
      { [URI.absSendTime]: 9, [URI.transportWideCC]: 1 },
    ]);
    await Promise.all([copied.close(), perKind.close()]);
  });

  test("利用者が渡した extension オブジェクトの id は変更されない", async () => {
    // Arrange: ID を書かない extension オブジェクト
    const audio = [ext(URI.absSendTime), ext(URI.transportWideCC)];
    const video = [ext(URI.absSendTime, 3)];

    // Act: コンストラクタと setConfiguration に渡す
    const pc = new RTCPeerConnection({ headerExtensions: { audio, video } });
    pc.setConfiguration({ headerExtensions: { audio, video } });

    // Assert: 渡したオブジェクトは元のまま、config には採番した複製が入る
    expect(audio.map((e) => e.id)).toEqual([undefined, undefined]);
    expect(video.map((e) => e.id)).toEqual([3]);
    const { headerExtensions } = pc.getConfiguration();
    expect(headerExtensions.audio!.map((e) => e.id)).toEqual([3, 1]);
    expect(headerExtensions.audio![0]).not.toBe(audio[0]);
    await pc.close();
  });

  test("接続後の setConfiguration は extension ID を変えず、RTP の extension は引き続き解釈される", async () => {
    // Arrange: ID を明示しない pc1 と、別の順序・別の集合を持つ pc2 (非対称) をつなぐ
    const pc1Extensions = () => ({
      audio: [ext(URI.absSendTime), ext(URI.transportWideCC), ext(URI.sdesMid)],
      video: [ext(URI.absSendTime), ext(URI.transportWideCC), ext(URI.sdesMid)],
    });
    const { pc1, pc2, transceivers, wire, exchange } = await connectAudioVideo(
      { headerExtensions: pc1Extensions() },
      {
        headerExtensions: {
          audio: [ext(URI.sdesMid), ext(URI.transportWideCC)],
          video: [ext(URI.sdesMid, 12), ext(URI.absSendTime)],
        },
      },
    );
    const offered = extmapIds(pc1.localDescription!.sdp);
    const negotiated = () =>
      Object.values(transceivers).map((t) =>
        t.headerExtensions.map(({ id, uri }) => ({ id, uri })),
      );
    const negotiatedBefore = negotiated();

    // Act: headerExtensions を含まない / 同じ構成を返す / ID のない同じ URI を逆順で渡す setConfiguration の後に再交渉する
    pc1.setConfiguration({});
    pc1.setConfiguration(pc1.getConfiguration());
    const reversed = pc1Extensions();
    pc1.setConfiguration({
      headerExtensions: {
        audio: reversed.audio.reverse(),
        video: reversed.video.reverse(),
      },
    });
    await negotiateMedia(pc1, pc2);
    const packets = await exchange();

    // Assert: re-offer の extmap と transceiver の ID は変わらない
    expect(offered).toEqual([
      { [URI.absSendTime]: 1, [URI.transportWideCC]: 2, [URI.sdesMid]: 3 },
      { [URI.absSendTime]: 1, [URI.transportWideCC]: 2, [URI.sdesMid]: 3 },
    ]);
    // (re-offer は交渉済みの extension だけを、最初の offer と同じ ID で出す)
    expect(extmapIds(pc1.localDescription!.sdp)).toEqual(
      negotiatedBefore.map((extensions) =>
        Object.fromEntries(extensions.map(({ id, uri }) => [uri, id])),
      ),
    );
    expect(negotiated()).toEqual(negotiatedBefore);
    expect(negotiatedBefore).toEqual([
      [
        { id: 2, uri: URI.transportWideCC },
        { id: 3, uri: URI.sdesMid },
      ],
      [
        { id: 1, uri: URI.absSendTime },
        { id: 3, uri: URI.sdesMid },
      ],
    ]);
    // Assert: pc2 は answer で交渉した extension を URI どおりに解釈する
    const audio = packets.find((p) => p.kind === "audio")!;
    const video = packets.find((p) => p.kind === "video")!;
    expect(audio.extensions?.[URI.sdesMid]).toBe(transceivers.audio.mid);
    expect(typeof audio.extensions?.[URI.transportWideCC]).toBe("number");
    expect(video.extensions?.[URI.sdesMid]).toBe(transceivers.video.mid);
    expect(video.extensions?.[URI.absSendTime]).toBeDefined();
    expect(audio.extensions?.unknown).toBeUndefined();
    expect(video.extensions?.unknown).toBeUndefined();
    // Assert: ID がすべて 14 以下なので、送信は one-byte header のまま
    expect(wire.length).toBeGreaterThan(0);
    expect(new Set(wire.map((h) => h.extensionProfile))).toEqual(
      new Set([0xbede]),
    );
    await Promise.all([pc1.close(), pc2.close()]);
  });

  test("setConfiguration で外した URI の ID は、新しく足した URI に振られない", async () => {
    // Arrange: ID を書かない audio-level / abs-send-time (1, 2) で交渉済みの werift 同士
    const pc1 = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.audioLevelIndication), ext(URI.absSendTime)],
      },
    });
    const pc2 = new RTCPeerConnection({
      headerExtensions: {
        audio: [
          ext(URI.audioLevelIndication),
          ext(URI.absSendTime),
          ext(URI.sdesMid),
          ext(URI.transportWideCC),
        ],
      },
    });
    pc1.addTransceiver("audio");
    await negotiateMedia(pc1, pc2);

    // Act: audio-level を外して mid を足し、m-line を足して再交渉する
    pc1.setConfiguration({
      headerExtensions: { audio: [ext(URI.absSendTime), ext(URI.sdesMid)] },
    });
    const configured = pc1.getConfiguration().headerExtensions.audio;
    pc1.addTransceiver("audio");
    await negotiateMedia(pc1, pc2);
    const secondOffer = extmapIds(pc1.localDescription!.sdp);

    // Act: さらに transport-cc を足す (config は audio-level の 1 を覚えていない)
    pc1.setConfiguration({
      headerExtensions: {
        audio: [
          ext(URI.absSendTime),
          ext(URI.sdesMid),
          ext(URI.transportWideCC),
        ],
      },
    });
    pc1.addTransceiver("audio");
    await negotiateMedia(pc1, pc2);
    const thirdOffer = extmapIds(pc1.localDescription!.sdp);

    // Assert: mid は外した audio-level の 1 ではなく 3 になり、残した abs-send-time は 2 のまま
    expect(configured!.map(({ id, uri }) => ({ id, uri }))).toEqual([
      { id: 2, uri: URI.absSendTime },
      { id: 3, uri: URI.sdesMid },
    ]);
    expect(secondOffer).toEqual([
      { [URI.audioLevelIndication]: 1, [URI.absSendTime]: 2 },
      { [URI.absSendTime]: 2, [URI.sdesMid]: 3 },
    ]);
    // Assert: config で 1 になった transport-cc も、新しい m-line では 4 に移る
    // (m0 は config から外れた audio-level を answer の適用時に落とすが、pc2 は 1 = audio-level を覚えている)
    expect(pc1.getConfiguration().headerExtensions.audio!.at(-1)!.id).toBe(1);
    expect(thirdOffer).toEqual([
      { [URI.absSendTime]: 2 },
      { [URI.absSendTime]: 2, [URI.sdesMid]: 3 },
      { [URI.absSendTime]: 2, [URI.sdesMid]: 3, [URI.transportWideCC]: 4 },
    ]);
    await Promise.all([pc1.close(), pc2.close()]);
  });

  test("answer した後に足した m-line は、交渉済みの extension ID を使う", async () => {
    // Arrange: Chrome と同じ ID (audio-level 1, mid 4) を出す offerer に、ID を書かない構成 (mid 1, audio-level 2) の werift が answer する
    const offerer = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.audioLevelIndication, 1), ext(URI.sdesMid, 4)],
      },
    });
    const answerer = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.sdesMid), ext(URI.audioLevelIndication)],
      },
    });
    offerer.addTransceiver("audio");
    await negotiateMedia(offerer, answerer);

    // Act: answer した側が m-line を足して offer し直す
    answerer.addTransceiver("audio");
    await negotiateMedia(answerer, offerer);

    // Assert: 新しい m-line も交渉済みの ID を使い、1 は audio-level のまま
    expect(extmapIds(answerer.localDescription!.sdp)).toEqual([
      { [URI.audioLevelIndication]: 1, [URI.sdesMid]: 4 },
      { [URI.audioLevelIndication]: 1, [URI.sdesMid]: 4 },
    ]);
    await Promise.all([offerer.close(), answerer.close()]);
  });

  test("適用しなかった createOffer の extension ID は残らず、次の offer は交渉済みの ID に合わせ直す", async () => {
    // Arrange: video だけの offer を作って適用しない (この時点では mid が 1)
    const pc = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.sdesMid), ext(URI.audioLevelIndication)],
        video: [ext(URI.sdesMid)],
      },
    });
    const peer = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.audioLevelIndication, 1), ext(URI.sdesMid, 4)],
        video: [ext(URI.sdesMid, 4)],
      },
    });
    pc.addTransceiver("video");
    const unapplied = await pc.createOffer();
    expect(extmapIds(unapplied.sdp)).toEqual([{ [URI.sdesMid]: 1 }]);

    // Act: 相手の audio offer (audio-level 1, mid 4) に answer してから、video を offer し直す
    peer.addTransceiver("audio");
    await negotiateMedia(peer, pc);
    await negotiateMedia(pc, peer);

    // Assert: video の mid も 4 になり、1 は audio-level だけを指すので相手が受理する
    expect(extmapIds(pc.localDescription!.sdp)).toEqual([
      { [URI.audioLevelIndication]: 1, [URI.sdesMid]: 4 },
      { [URI.sdesMid]: 4 },
    ]);
    expect(extmapIds(peer.localDescription!.sdp)).toEqual(
      extmapIds(pc.localDescription!.sdp),
    );
    await Promise.all([pc.close(), peer.close()]);
  });

  test("stop() した transceiver への offer にも、offer にある extension だけを answer する", async () => {
    // Arrange: extension なしで交渉した video を持つ answerer が、構成に mid を足して offer を作り (適用しない)、stop する
    const offerer = new RTCPeerConnection({ headerExtensions: {} });
    const answerer = new RTCPeerConnection({ headerExtensions: {} });
    offerer.addTransceiver("video");
    await negotiateMedia(offerer, answerer);
    answerer.setConfiguration({
      headerExtensions: { video: [ext(URI.sdesMid, 1)] },
    });
    expect(extmapIds((await answerer.createOffer()).sdp)).toEqual([
      { [URI.sdesMid]: 1 },
    ]);
    answerer.getTransceivers()[0]!.stop();

    // Act: 相手の offer (extension なし) に answer する
    await negotiateMedia(offerer, answerer);

    // Assert: offer にない mid は answer に出さない
    expect(extmapIds(offerer.localDescription!.sdp)).toEqual([{}]);
    expect(extmapIds(answerer.localDescription!.sdp)).toEqual([{}]);
    await Promise.all([offerer.close(), answerer.close()]);
  });

  test("remote offer の保留中に createOffer しても、answer に offer にない extension を足さない", async () => {
    // Arrange: 共通の extension がない offer を適用した answerer
    const offerer = new RTCPeerConnection({
      headerExtensions: { video: [ext(URI.absSendTime, 1)] },
    });
    const answerer = new RTCPeerConnection({
      headerExtensions: { video: [ext(URI.sdesMid, 2)] },
    });
    offerer.addTransceiver("video");
    await offerer.setLocalDescription(await offerer.createOffer());
    await answerer.setRemoteDescription(offerer.localDescription!);

    // Act: 答える前に自分の offer を作り (適用しない)、それから answer を作る
    const ownOffer = await answerer.createOffer();
    const answer = await answerer.createAnswer();

    // Assert: 自分の offer には構成の mid が載り、answer の extmap は空のまま
    expect(extmapIds(ownOffer.sdp)).toEqual([{ [URI.sdesMid]: 2 }]);
    expect(extmapIds(answer.sdp)).toEqual([{}]);
    await Promise.all([offerer.close(), answerer.close()]);
  });

  test("BUNDLE を使わない m-line どうしは同じ ID を別の URI に使ったまま再交渉でき、同じ m-line での付け替えは拒否する", async () => {
    // Arrange: audio と video が ID 1 を別の URI に使う非 BUNDLE の上流
    const level = { id: 1, uri: URI.audioLevelIndication };
    const orientation = { id: 1, uri: URI.videoOrientation };
    const upstream = await connectUpstream(
      [
        { kind: "audio", extmap: [level] },
        { kind: "video", extmap: [orientation] },
      ],
      { bundle: false, uris: [level.uri, orientation.uri] },
    );

    // Act: 同じ割り当てで offer し直す
    await upstream.negotiate([[level], [orientation]]);

    // Assert: 受理され、answer は m-line ごとの割り当てを保つ
    expect(extmapIds(upstream.pc.localDescription!.sdp)).toEqual([
      { [level.uri]: 1 },
      { [orientation.uri]: 1 },
    ]);
    // Act & Assert: audio の ID 1 を別の URI に付け替える offer は拒否する
    await expect(
      upstream.negotiate([[orientation], [orientation]]),
    ).rejects.toThrow("RTP header extension id 1 cannot be remapped");
    await upstream.close();
  });

  test("kind ごとに別の ID を明示した URI は、ID を外して setConfiguration しても kind ごとの ID を保つ", async () => {
    // Arrange: abs-send-time を audio 3 / video 5 と明示した構成
    const pc = new RTCPeerConnection({
      headerExtensions: {
        audio: [ext(URI.absSendTime, 3)],
        video: [ext(URI.absSendTime, 5)],
      },
    });

    // Act: ID を書かない同じ URI で setConfiguration する
    pc.setConfiguration({
      headerExtensions: {
        audio: [ext(URI.absSendTime)],
        video: [ext(URI.absSendTime)],
      },
    });

    // Assert: kind ごとの ID がそのまま残る
    const { headerExtensions } = pc.getConfiguration();
    expect(headerExtensions.audio!.map((e) => e.id)).toEqual([3]);
    expect(headerExtensions.video!.map((e) => e.id)).toEqual([5]);
    await pc.close();
  });

  test("headerExtensions に配列を渡すと TypeError になり、config は変わらない", async () => {
    // Arrange: video に abs-send-time を持つ接続
    const pc = new RTCPeerConnection({
      headerExtensions: { video: [ext(URI.absSendTime)] },
    });
    const before = pc.getConfiguration().headerExtensions;

    // Act & Assert: kind ごとの配列でない入力は拒否する
    for (const headerExtensions of [[ext(URI.sdesMid)]]) {
      expect(() => pc.setConfiguration({ headerExtensions } as never)).toThrow(
        "headerExtensions must be an object with audio / video arrays",
      );
    }

    // Assert: config は変わらない
    expect(pc.getConfiguration().headerExtensions).toEqual(before);
    await pc.close();
  });

  test("停止済み transceiver の extension ID は新しい m-line の採番で予約しない", async () => {
    // Arrange: audio の extension を 1 本交渉して停止し、その URI を外した video の構成で別の URI に同じ ID 1 を明示する
    const pc1 = new RTCPeerConnection({
      headerExtensions: { audio: [ext(URI.absSendTime)] },
    });
    const pc2 = new RTCPeerConnection();
    const first = pc1.addTransceiver("audio");
    await negotiateMedia(pc1, pc2);
    first.stop();
    await negotiateMedia(pc1, pc2);
    expect(first.stopped).toBe(true);
    pc1.setConfiguration({
      headerExtensions: { video: [ext(URI.sdesMid, 1)] },
    });

    // Act: 新しい video m-line を足して offer を作る
    pc1.addTransceiver("video");
    const offer = await pc1.createOffer();

    // Assert: 停止済み m-line の旧 ID 1 は予約されず、新しい m-line は構成どおり ID 1 を使う
    expect(extmapIds(offer.sdp)).toEqual([{}, { [URI.sdesMid]: 1 }]);
    await Promise.all([pc1.close(), pc2.close()]);
  });

  test("旧規則 (audio → video の通し番号) の ID を明示すると、以前と同じ extmap ID が出る", async () => {
    // Arrange: 修正前の werift が ID なしの同じ構成に振った番号 (audio 1〜3, video 4〜6) を明示する
    const pc = new RTCPeerConnection({
      headerExtensions: {
        audio: [
          ext(URI.audioLevelIndication, 1),
          ext(URI.absSendTime, 2),
          ext(URI.transportWideCC, 3),
        ],
        video: [
          ext(URI.absSendTime, 4),
          ext(URI.transportWideCC, 5),
          ext(URI.sdesMid, 6),
        ],
      },
    });

    // Act: offer を作る
    const ids = await offerExtmapIds(pc);

    // Assert: 修正前の出力と同じ ID になる (移行方法)
    expect(ids).toEqual([
      {
        [URI.audioLevelIndication]: 1,
        [URI.absSendTime]: 2,
        [URI.transportWideCC]: 3,
      },
      { [URI.absSendTime]: 4, [URI.transportWideCC]: 5, [URI.sdesMid]: 6 },
    ]);
    await pc.close();
  });
});

describe("header extension IDs above 14 (RFC 8285 two-byte header)", () => {
  const TWO_BYTE = 0x1000;

  test("ID 15 以上の extension を交渉した送信は two-byte header で送られ、受信側で URI どおりに解釈される", async () => {
    // Arrange: ID 15 以上を明示した pc1 と、ID を書かない pc2 をつなぐ
    // (audio の audio-level 20 は交渉するが、送信元が書かないのでどのパケットにも載らない)
    const { pc1, pc2, transceivers, wire, exchange } = await connectAudioVideo(
      {
        headerExtensions: {
          audio: [
            ext(URI.sdesMid, 3),
            ext(URI.transportWideCC),
            ext(URI.audioLevelIndication, 20),
          ],
          video: [
            ext(URI.sdesMid, 15),
            ext(URI.absSendTime, 200),
            ext(URI.transportWideCC),
          ],
        },
      },
      {
        headerExtensions: {
          audio: [
            ext(URI.sdesMid),
            ext(URI.transportWideCC),
            ext(URI.audioLevelIndication),
          ],
          video: [
            ext(URI.sdesMid),
            ext(URI.absSendTime),
            ext(URI.transportWideCC),
          ],
        },
      },
    );

    // Act: 両方の track で送る
    const packets = await exchange();

    // Assert: offer / answer の extmap に 15 / 200 がそのまま出る
    const expectedIds = [
      {
        [URI.sdesMid]: 3,
        [URI.transportWideCC]: 1,
        [URI.audioLevelIndication]: 20,
      },
      { [URI.sdesMid]: 15, [URI.absSendTime]: 200, [URI.transportWideCC]: 1 },
    ];
    expect(extmapIds(pc1.localDescription!.sdp)).toEqual(expectedIds);
    expect(extmapIds(pc2.localDescription!.sdp)).toEqual(expectedIds);
    // Assert: ID 15 以上を交渉したストリームは、その extension を載せないパケットも含めて全部 two-byte (one-byte と混ぜない)
    const profiles = (ssrc: number) =>
      new Set(
        wire.filter((h) => h.ssrc === ssrc).map((h) => h.extensionProfile),
      );
    expect(profiles(transceivers.video.sender.ssrc)).toEqual(
      new Set([TWO_BYTE]),
    );
    expect(profiles(transceivers.audio.sender.ssrc)).toEqual(
      new Set([TWO_BYTE]),
    );
    expect(
      wire.some(
        (h) =>
          h.ssrc === transceivers.audio.sender.ssrc &&
          h.extensions.every((e) => e.id <= 14),
      ),
    ).toBe(true);
    // Assert: 受信側は two-byte の extension も URI どおりに解釈する
    const video = packets.find((p) => p.kind === "video")!;
    const audio = packets.find((p) => p.kind === "audio")!;
    expect(video.extensions?.[URI.sdesMid]).toBe(transceivers.video.mid);
    expect(video.extensions?.[URI.absSendTime]).toBeDefined();
    expect(typeof video.extensions?.[URI.transportWideCC]).toBe("number");
    expect(audio.extensions?.[URI.sdesMid]).toBe(transceivers.audio.mid);
    expect(audio.extensions?.[URI.audioLevelIndication]).toBeUndefined();
    await Promise.all([pc1.close(), pc2.close()]);
  });

  test("ID を明示しない URI が 14 個を超えると 15 以上の ID が振られ、255 を超えると TypeError になる", async () => {
    // Arrange: ID を書かない 15 個と 256 個の URI
    const uris = (count: number) =>
      Array.from({ length: count }, (_, i) => ext(`urn:example:ext-${i}`));

    // Act: 15 個の構成で offer を作る
    const pc = new RTCPeerConnection({
      headerExtensions: { audio: [], video: uris(15) },
    });
    pc.addTransceiver("video");
    const [ids] = extmapIds((await pc.createOffer()).sdp);

    // Assert: 1〜15 が順に振られ、256 個目は空きがないので TypeError
    expect(Object.values(ids)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
    expect(
      () =>
        new RTCPeerConnection({
          headerExtensions: { audio: [], video: uris(256) },
        }),
    ).toThrow(
      new TypeError(
        'headerExtensions: no free id in 1-255 for "urn:example:ext-255" (video)',
      ),
    );
    await pc.close();
  });

  test("remote の extmap ID が 1〜255 の外 (4096 など) の extension は交渉せず、answer にも出さない", async () => {
    // Arrange: abs-send-time を SDP 専用の拡張範囲 4096 に書き換えた offer
    const offerer = new RTCPeerConnection({
      headerExtensions: {
        video: [ext(URI.absSendTime, 2), ext(URI.sdesMid, 3)],
      },
    });
    offerer.addTransceiver("video");
    const offer = (await offerer.createOffer()).sdp.replace(
      `a=extmap:2 ${URI.absSendTime}`,
      `a=extmap:4096 ${URI.absSendTime}`,
    );
    expect(offer).toContain("a=extmap:4096 ");
    const answerer = new RTCPeerConnection({
      headerExtensions: {
        video: [ext(URI.absSendTime), ext(URI.sdesMid)],
      },
    });

    // Act: その offer に answer する
    await answerer.setRemoteDescription({ type: "offer", sdp: offer });
    const answer = await answerer.createAnswer();

    // Assert: 4096 の extension は交渉されず、残りは offer の ID のまま
    expect(extmapIds(answer.sdp)).toEqual([{ [URI.sdesMid]: 3 }]);
    expect(
      answerer
        .getTransceivers()[0]
        .headerExtensions.map(({ id, uri }) => ({ id, uri })),
    ).toEqual([{ id: 3, uri: URI.sdesMid }]);
    await Promise.all([offerer.close(), answerer.close()]);
  });

  test("offer の extension がすべて範囲外 ID で交渉されなくても、codec 再解決後の answer に offer にない extension を足さない", async () => {
    // Arrange: MID だけを SDP 専用の範囲 4096 に書き換えた offer と、MID を構成に持つ answerer
    const offerer = new RTCPeerConnection({
      headerExtensions: { video: [ext(URI.sdesMid, 2)] },
    });
    offerer.addTransceiver("video");
    const offer = (await offerer.createOffer()).sdp.replace(
      `a=extmap:2 ${URI.sdesMid}`,
      `a=extmap:4096 ${URI.sdesMid}`,
    );
    expect(offer).toContain(`a=extmap:4096 ${URI.sdesMid}`);
    const answerer = new RTCPeerConnection({
      headerExtensions: { video: [ext(URI.sdesMid)] },
    });
    await answerer.setRemoteDescription({ type: "offer", sdp: offer });
    const transceiver = answerer.getTransceivers()[0];

    // Act: codec を再解決させて answer を作る
    transceiver.setCodecPreferences([transceiver.codecs[0]]);
    const answer = await answerer.createAnswer();

    // Assert: 交渉結果は空のまま保たれ、offer にない extmap は answer に出ない
    expect(transceiver.headerExtensions).toEqual([]);
    expect(extmapIds(answer.sdp)).toEqual([{}]);
    await Promise.all([offerer.close(), answerer.close()]);
  });
});

describe("react-x11-components PR #1472: Meet-shaped offer", () => {
  test("Meet 形状の offer への answer は offer の extmap ID と RTX の apt を引き継ぐ", async () => {
    // Arrange: ID も PT も明示しない構成と、offer と衝突する ID を明示した構成 (非対称)
    const explicit = meetAnswererConfig();
    explicit.headerExtensions!.video = [
      ext(URI.absSendTime, 5),
      ext(URI.transportWideCC, 6),
      ext(URI.videoOrientation, 7),
    ];

    // Act: Meet 形状の offer に answer する
    const plain = await answerMeetShapedOffer();
    const numbered = await answerMeetShapedOffer(explicit);

    // Assert: answer は URI ごとに offer の ID を使い、構成にない toffset は返さない
    const { [URI.toffset]: _toffset, ...videoWithoutToffset } =
      meetExtmapIds.video;
    expect(extmapIds(plain.answer)).toEqual([
      meetExtmapIds.audio,
      videoWithoutToffset,
    ]);
    expect(extmapIds(numbered.answer)[1]).toEqual({
      [URI.absSendTime]: 2,
      [URI.transportWideCC]: 3,
      [URI.videoOrientation]: 13,
    });
    // Assert: RTX は offer の PT と apt (97→96, 99→98) のまま
    for (const { answer } of [plain, numbered]) {
      expect(rtxApts(answer)[1]).toEqual({ 97: 96, 99: 98 });
    }
    await Promise.all([plain.pc.close(), numbered.pc.close()]);
  });

  test("Meet 形状の offer の RTP は extension を URI どおりに解釈し、RTX は apt で元の SSRC / seq に戻る", async () => {
    // Arrange: Meet 形状の offer に answer した werift
    const { pc, received, inject } = await answerMeetShapedOffer();
    const twcc = (seq: number) => Buffer.from([seq >> 8, seq & 0xff]);
    const rtxPayload = (osn: number) =>
      Buffer.concat([Buffer.from([osn >> 8, osn & 0xff]), Buffer.from("vp")]);

    // Act: browser が offer の ID で付けた extension つきの audio / video と、RTX (97 と 99) を流す
    inject({
      ssrc: MEET_AUDIO_SSRC,
      payloadType: 111,
      sequenceNumber: 10,
      extensions: [
        { id: 1, payload: Buffer.from([0x80 | 30]) },
        { id: 3, payload: twcc(500) },
      ],
    });
    inject({
      ssrc: MEET_VIDEO_SSRC,
      payloadType: 96,
      sequenceNumber: 20,
      extensions: [
        { id: 2, payload: Buffer.from([0, 0, 1]) },
        { id: 3, payload: twcc(501) },
        { id: 4, payload: Buffer.from("1") },
      ],
    });
    inject({
      ssrc: MEET_VIDEO_RTX_SSRC,
      payloadType: 97,
      sequenceNumber: 700,
      payload: rtxPayload(19),
    });
    inject({
      ssrc: MEET_VIDEO_RTX_SSRC,
      payloadType: 99,
      sequenceNumber: 701,
      payload: rtxPayload(18),
    });

    // Assert: extension は URI ごとに正しく解釈される (ID の衝突がない)
    const audio = received.find((r) => r.kind === "audio")!;
    expect(audio.extensions?.[URI.audioLevelIndication]).toEqual({
      v: true,
      level: 30,
    });
    expect(audio.extensions?.[URI.transportWideCC]).toBe(500);
    const [video, ...repaired] = received.filter((r) => r.kind === "video");
    expect(video.extensions?.[URI.transportWideCC]).toBe(501);
    expect(video.extensions?.[URI.sdesMid]).toBe("1");
    expect(video.extensions?.[URI.absSendTime]).toBeDefined();
    // Assert: RTX は apt の PT、FID group の media SSRC、元の seq に戻る
    expect(
      repaired.map(({ header, info }) => ({
        ssrc: header.ssrc,
        payloadType: header.payloadType,
        sequenceNumber: header.sequenceNumber,
        type: info?.type,
      })),
    ).toEqual([
      {
        ssrc: MEET_VIDEO_SSRC,
        payloadType: 96,
        sequenceNumber: 19,
        type: "retransmission",
      },
      {
        ssrc: MEET_VIDEO_SSRC,
        payloadType: 98,
        sequenceNumber: 18,
        type: "retransmission",
      },
    ]);
    await pc.close();
  });
});

describe("react-x11-components PR #1472: RTX on video", () => {
  test("明示した RTX の PT と apt が offer / answer に残り、NACK された パケットは FID group の RTX SSRC で再送される", async () => {
    // Arrange: pc1 は下流と同じく RTX 97 (apt=96) / 99 (apt=98) を明示し、pc2 は PT なしで VP8 + RTX だけ (非対称)
    const { pc1, pc2, sender, offer, answer, wire, delivered, lose, send } =
      await connectRtxVideo(
        { codecs: { video: [vp8(96), rtx(97, 96), vp9(98), rtx(99, 98)] } },
        { codecs: { video: [vp8(), rtx()] } },
      );

    // Assert: offer / answer の RTX PT と apt
    expect(rtxApts(offer)).toEqual([{ 97: 96, 99: 98 }]);
    expect(rtxApts(answer)).toEqual([{ 97: 96 }]);
    // Assert: offer に FID group があり、両方の SSRC に a=ssrc 行がある
    const [layout] = ssrcLayout(offer);
    expect(layout.fid).toEqual([[sender.ssrc, sender.rtxSsrc]]);
    expect([...layout.ssrcs].sort()).toEqual(
      [sender.ssrc, sender.rtxSsrc].sort(),
    );

    // Act: 3 番目のパケットを経路上で失い、後続を送って pc2 に NACK させる
    lose(2);
    await waitUntil(() => {
      send(1);
      return delivered.some(
        (d) => d.index === 2 && d.info?.type === "retransmission",
      );
    }, "the lost packet was not retransmitted");

    // Assert: 再送は RTX の PT 97 と RTX SSRC で届き、受信側で元の SSRC / seq に戻る
    expect(
      wire.some((h) => h.ssrc === sender.rtxSsrc && h.payloadType === 97),
    ).toBe(true);
    const seqOf = (index: number) =>
      delivered.find((d) => d.index === index)!.header.sequenceNumber;
    const repaired = delivered.find((d) => d.index === 2)!;
    expect(repaired.header.ssrc).toBe(sender.ssrc);
    expect(repaired.header.payloadType).toBe(96);
    expect(repaired.header.sequenceNumber).toBe((seqOf(1) + 1) & 0xffff);
    await Promise.all([pc1.close(), pc2.close()]);
  });
});

describe("react-x11-components PR #1472: a description the page modified", () => {
  const munge = (sdp: string, kind: string, lines: string[]) =>
    sdp.replace(
      new RegExp(
        `(m=${kind} [^\\r]*\\r\\n(?:(?!m=)[^\\r]*\\r\\n)*?a=mid:[^\\r]*\\r\\n)`,
      ),
      `$1${lines.map((line) => `${line}\r\n`).join("")}`,
    );

  test.each([
    {
      change: "header extension",
      lines: [`a=extmap:9 ${URI.videoOrientation}`],
    },
    {
      change: "simulcast layer",
      lines: ["a=rid:h send", "a=rid:l send", "a=simulcast:send h;l"],
    },
  ])(
    "作成した offer に $change を足した setLocalDescription は InvalidModificationError になる",
    async ({ lines }) => {
      // Arrange: werift が作った video offer
      const pc = new RTCPeerConnection({
        headerExtensions: { video: [ext(URI.absSendTime)] },
      });
      pc.addTransceiver("video");
      const offer = await pc.createOffer();
      const modified = munge(offer.sdp, "video", lines);
      expect(modified).not.toBe(offer.sdp);

      // Act & Assert: Meet のように書き換えた offer は拒否される (Chrome とは違い、足す変更は適用できない)
      await expect(
        pc.setLocalDescription({ type: "offer", sdp: modified }),
      ).rejects.toMatchObject({ name: "InvalidModificationError" });

      // Assert: 状態は変わらず、作ったままの offer は適用できる
      expect(pc.signalingState).toBe("stable");
      await pc.setLocalDescription(offer);
      expect(pc.signalingState).toBe("have-local-offer");
      await pc.close();
    },
  );
});

describe("react-x11-components PR #1472: extmap-allow-mixed negotiation", () => {
  // MID と、転送する要素の ID 12 / 13 (standard は交渉した要素だけを送る)
  const forwardable = [
    ext(URI.sdesMid),
    ext(URI.videoOrientation, 12),
    ext(URI.dependencyDescriptor, 13),
  ];

  test("offer に a=extmap-allow-mixed がなければ answer にも出さず、転送ストリームは one-byte を保つ", async () => {
    // Arrange: offer から a=extmap-allow-mixed を除いて answerer に渡し、実接続する
    let offeredAllowMixed = false;
    const { pc1, pc2, sendForwardedVideo } = await connectAudioVideo(
      { headerExtensions: { video: forwardable } },
      { headerExtensions: { video: forwardable } },
      (sdp) => {
        offeredAllowMixed = sdp.includes("a=extmap-allow-mixed\r\n");
        return sdp.replace("a=extmap-allow-mixed\r\n", "");
      },
    );
    try {
      const midId = extmapIds(pc1.localDescription!.sdp)[1]![URI.sdesMid]!;
      const sendForwarded = sendForwardedVideo;

      // Act: 収まる要素 (ID 12)、収まらない要素 (ID 13、17 octet)、汎用 profile のパケットを送る
      const fitted = await sendForwarded(1, 0xbede, [
        { id: 12, payload: Buffer.from([1, 2, 3, 4]) },
      ]);
      const unfitted = await sendForwarded(2, 0xbede, [
        { id: 13, payload: Buffer.alloc(17, 1) },
      ]);
      const generic = await sendForwarded(3, 0xabcd as ExtensionProfile, [
        { id: 0, payload: Buffer.from([1, 2, 3, 4]) },
      ]);

      // Assert: answer は offer にない属性を出さず、全パケット one-byte のまま
      expect(offeredAllowMixed).toBe(true);
      expect(pc2.localDescription!.sdp).not.toContain("a=extmap-allow-mixed");
      expect(
        [fitted, unfitted, generic].map((h) => h.extensionProfile),
      ).toEqual([0xbede, 0xbede, 0xbede]);
      // Assert: 17 octet の要素は落とし、汎用 profile も one-byte に変換して MID を付ける
      expect(fitted.extensions.map((e) => e.id)).toEqual(
        [midId, 12].sort((a, b) => a - b),
      );
      expect(unfitted.extensions.map((e) => e.id)).toEqual([midId]);
      expect(generic.extensions.map((e) => e.id)).toEqual([midId]);
    } finally {
      await Promise.all([pc1.close(), pc2.close()]);
    }
  });

  test("a=extmap-allow-mixed を交渉した one-byte ストリームは、収まらない転送要素のパケットだけ two-byte にする", async () => {
    // Arrange: 通常どおり a=extmap-allow-mixed を交渉した実接続
    const { pc1, pc2, sendForwardedVideo } = await connectAudioVideo(
      { headerExtensions: { video: forwardable } },
      { headerExtensions: { video: forwardable } },
    );
    try {
      const sendForwarded = (seq: number, extensions: Extension[]) =>
        sendForwardedVideo(seq, 0xbede, extensions);

      // Act: 収まる要素、収まらない要素、収まる要素の順に送る
      const first = await sendForwarded(1, [
        { id: 12, payload: Buffer.from([1, 2, 3, 4]) },
      ]);
      const switched = await sendForwarded(2, [
        { id: 13, payload: Buffer.alloc(17, 1) },
      ]);
      const last = await sendForwarded(3, [
        { id: 12, payload: Buffer.from([1, 2, 3, 4]) },
      ]);

      // Assert: 交渉済みなので、収まらないパケットだけ two-byte に切り替わる
      expect(pc1.localDescription!.sdp).toContain("a=extmap-allow-mixed");
      expect(pc2.localDescription!.sdp).toContain("a=extmap-allow-mixed");
      expect(
        [first, switched, last].map((header) => header.extensionProfile),
      ).toEqual([0xbede, 0x1000, 0xbede]);
    } finally {
      await Promise.all([pc1.close(), pc2.close()]);
    }
  });
  test("rtpHeaderExtensionMode: passthrough は a=extmap-allow-mixed 未交渉でも転送要素と汎用 profile のブロックを保って届ける", async () => {
    // Arrange: 送信側を passthrough モードにし、offer から a=extmap-allow-mixed を除いて実接続する
    const { pc1, pc2, transceivers, sendForwardedVideo } =
      await connectAudioVideo(
        {
          headerExtensions: { video: [ext(URI.sdesMid)] },
          rtpHeaderExtensionMode: "passthrough",
        },
        { headerExtensions: { video: [ext(URI.sdesMid)] } },
        (sdp) => sdp.replace("a=extmap-allow-mixed\r\n", ""),
      );
    try {
      const midId = extmapIds(pc1.localDescription!.sdp)[1]![URI.sdesMid]!;
      const block = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);

      // Act: 収まる要素 (ID 12)、収まらない要素 (ID 15)、汎用 profile のパケットを送る
      const fitted = await sendForwardedVideo(1, 0xbede, [
        { id: 12, payload: Buffer.from([1, 2, 3, 4]) },
      ]);
      const unfitted = await sendForwardedVideo(2, 0xbede, [
        { id: 15, payload: Buffer.from([1, 2, 3, 4]) },
      ]);
      const generic = await sendForwardedVideo(3, 0xabcd as ExtensionProfile, [
        { id: 0, payload: Buffer.from(block) },
      ]);

      // Assert: 未交渉のまま passthrough で送り、収まる要素は standard と同じ one-byte
      expect(transceivers.video.sender.rtpHeaderExtensionMode).toBe(
        "passthrough",
      );
      expect(pc2.localDescription!.sdp).not.toContain("a=extmap-allow-mixed");
      expect(fitted.extensionProfile).toBe(0xbede);
      expect(fitted.extensions.map((e) => e.id)).toEqual(
        [midId, 12].sort((a, b) => a - b),
      );
      // Assert: ID 15 は落とさず、そのパケットだけ two-byte で MID と一緒に届く
      expect(unfitted.extensionProfile).toBe(0x1000);
      expect(unfitted.extensions.map((e) => e.id)).toEqual(
        [midId, 15].sort((a, b) => a - b),
      );
      // Assert: 汎用 profile とブロックはそのまま届き、MID は足されない
      expect(generic.extensionProfile).toBe(0xabcd);
      expect(generic.extensions).toEqual([{ id: 0, payload: block }]);
    } finally {
      await Promise.all([pc1.close(), pc2.close()]);
    }
  });
});

describe("react-x11-components PR #1472: session header extension IDs", () => {
  test("停止・置換済み m-line は session の ID 予約に残らず、古い description の ID を再利用できる", () => {
    // Arrange: 現在の description に有効・停止済み・置換済みの m-line があり、pending に有効な m-line がある
    const line = (
      kind: "audio" | "video",
      mid: string,
      id: number,
      uri: string,
    ) => {
      const media = new MediaDescription(kind, 9, "UDP/TLS/RTP/SAVPF", [96]);
      media.rtp.muxId = mid;
      media.rtp.headerExtensions = [ext(uri, id)];
      return media;
    };
    const description = (
      type: "offer" | "answer",
      media: MediaDescription[],
    ) => {
      const sdp = new SessionDescription();
      sdp.type = type;
      sdp.media = media;
      return sdp;
    };
    const manager = new SDPManager({ cname: "test" });
    manager.currentLocalDescription = description("offer", [
      line("audio", "live", 1, URI.audioLevelIndication),
      line("audio", "stopped", 2, URI.sdesMid),
      line("video", "replaced", 3, URI.videoOrientation),
    ]);
    manager.pendingRemoteDescription = description("answer", [
      line("video", "pending", 4, URI.toffset),
    ]);
    const liveTransceivers = [
      { mid: "live", kind: "audio", stopped: false },
      { mid: "stopped", kind: "audio", stopped: true },
      { mid: "pending", kind: "video", stopped: false },
    ];

    // Act: session の ID を集め、新しい URI に停止済み m-line の ID 2 を明示して採番する
    const session = manager.sessionHeaderExtensions(liveTransceivers);
    const fitted = fitHeaderExtensionsToSession(
      "audio",
      [ext(URI.absSendTime, 2)],
      session,
    );

    // Assert: 有効な現在・pending の m-line だけが残り、停止・置換済みの ID 2 と 3 は予約されない
    expect(
      session.map(({ kind, headerExtensions }) => ({
        kind,
        ids: headerExtensions.map(({ id, uri }) => `${id} ${uri}`),
      })),
    ).toEqual([
      { kind: "audio", ids: [`1 ${URI.audioLevelIndication}`] },
      { kind: "video", ids: [`4 ${URI.toffset}`] },
    ]);
    expect(fitted.map(({ id, uri }) => ({ id, uri }))).toEqual([
      { id: 2, uri: URI.absSendTime },
    ]);
  });
});
