import {
  answerRemoteOffer,
  buildRemoteSdp,
  bundleGroups,
  closeAll,
  createAudioOnlyPeer,
  createPeer,
  createTrack,
  exchangeIceCandidates,
  expectRtpDelivered,
  mLines,
  negotiate,
  type RemoteSection,
  waitForConnected,
} from "./705.helpers";
import {
  audio,
  bundled,
  createRenamedPair,
  errorNameOf,
  hostCandidate,
  negotiateRenamed,
  negotiationState,
  remotePorts,
  renameKind,
  transportState,
  unknown,
  video,
} from "./985.helpers";

const summary = (sdp: string) =>
  mLines(sdp).map(({ kind, port, mid }) => `${kind} ${port} ${mid}`);

describe("issue 985: 未対応 media kind の m-line の拒否", () => {
  test.each<{
    name: string;
    sections: RemoteSection[];
    bundle: string[];
    answer: string[];
    groups: string[][];
    transports: number;
  }>([
    {
      name: "末尾",
      sections: [audio, unknown],
      bundle: ["0", "x"],
      answer: ["audio 9 0", "unicorns 0 x"],
      groups: [["0"]],
      transports: 1,
    },
    {
      name: "先頭 (BUNDLE tag)",
      sections: [unknown, audio, video],
      bundle: ["x", "0", "v"],
      answer: ["unicorns 0 x", "audio 9 0", "video 9 v"],
      groups: [["0", "v"]],
      transports: 1,
    },
    {
      name: "先頭 (tag 以外が bundle-only と通常の m-line)",
      sections: [unknown, { ...video, port: 0, bundleOnly: true }, audio],
      bundle: ["x", "v", "0"],
      answer: ["unicorns 0 x", "video 9 v", "audio 9 0"],
      groups: [["0", "v"]],
      transports: 1,
    },
    {
      name: "単独",
      sections: [unknown],
      bundle: ["x"],
      answer: ["unicorns 0 x"],
      groups: [],
      transports: 0,
    },
    {
      name: "port 0",
      sections: [audio, { ...unknown, port: 0 }],
      bundle: ["0"],
      answer: ["audio 9 0", "unicorns 0 x"],
      groups: [["0"]],
      transports: 1,
    },
    {
      name: "bundle-only",
      sections: [audio, { ...unknown, port: 0, bundleOnly: true }],
      bundle: ["0", "x"],
      answer: ["audio 9 0", "unicorns 0 x"],
      groups: [["0"]],
      transports: 1,
    },
    {
      name: "group 外",
      sections: [audio, { ...unknown, ufrag: "otherufrag", port: 50000 }],
      bundle: ["0"],
      answer: ["audio 9 0", "unicorns 0 x"],
      groups: [["0"]],
      transports: 1,
    },
  ])(
    "位置 $name の未対応 m-line だけを port 0 で拒否する",
    async ({ sections, bundle, answer, groups, transports }) => {
      // Arrange
      const pc = createPeer();
      const tracks: string[] = [];
      pc.ontrack = ({ track }) => tracks.push(track.kind);
      const offer = buildRemoteSdp({ sections, bundle });

      try {
        // Act
        const answered = await answerRemoteOffer(pc, offer);

        // Assert: kind・位置・MID を保って port 0 で答え、BUNDLE group から外す
        expect(summary(answered)).toEqual(answer);
        expect(bundleGroups(answered)).toEqual(groups);
        // Assert: 未対応 kind には transceiver も transport も track イベントもない
        const rtpKinds = sections
          .map(({ kind }) => kind)
          .filter((kind) => kind !== "unicorns");
        expect(pc.getTransceivers().map(({ kind }) => kind)).toEqual(rtpKinds);
        expect(tracks).toEqual(rtpKinds);
        expect(pc.iceTransports).toHaveLength(transports);
        expect(pc.sctpTransport).toBeUndefined();
        // Assert: remoteDescription は受信した port のまま
        expect(
          mLines(pc.remoteDescription!.sdp).map(({ port }) => port),
        ).toEqual(sections.map(({ port }) => port ?? 9));
        expect(pc.signalingState).toBe("stable");
      } finally {
        await closeAll(pc);
      }
    },
  );

  test.each(["udp", "RTP/AVP2", "TCP/MRCPv2", "TCP/DTLS/RTP/SAVPF"])(
    "proto %s を answer と次の自分の offer にそのまま残す",
    async (proto) => {
      // Arrange
      const pc = createPeer();
      const profiles = (sdp: string) => mLines(sdp).map((m) => m.profile);

      try {
        // Act
        const answer = await answerRemoteOffer(
          pc,
          bundled([audio, { ...unknown, proto }]),
        );
        const offer = await pc.createOffer();

        // Assert
        expect(profiles(answer)).toEqual(["UDP/TLS/RTP/SAVPF", proto]);
        expect(profiles(offer.sdp)).toEqual(["UDP/TLS/RTP/SAVPF", proto]);
        expect(summary(offer.sdp)).toEqual(["audio 9 0", "unicorns 0 x"]);
        expect(bundleGroups(offer.sdp)).toEqual([["0"]]);
      } finally {
        await closeAll(pc);
      }
    },
  );

  test.each([
    { bundlePolicy: undefined, position: "first" as const },
    { bundlePolicy: undefined, position: "second" as const },
    { bundlePolicy: "max-bundle" as const, position: "first" as const },
    { bundlePolicy: "max-bundle" as const, position: "second" as const },
    { bundlePolicy: "disable" as const, position: "first" as const },
    { bundlePolicy: "disable" as const, position: "second" as const },
  ])(
    "音声と DataChannel が接続し、双方からの再交渉で拒否と transport を保つ (bundlePolicy $bundlePolicy, $position)",
    async (options) => {
      // Arrange
      const { offerer, answerer, track, channel } = createRenamedPair(options);
      const echoed = new Promise<string>((resolve) => {
        answerer.ondatachannel = ({ channel }) => {
          channel.onmessage = ({ data }) => resolve(data.toString());
        };
      });
      const opened = new Promise<void>((resolve) => {
        channel.onopen = () => resolve();
      });
      const portOf = (sdp: string, kind: string) =>
        mLines(sdp).find((media) => media.kind === kind)?.port;

      try {
        // Act: 接続する
        const first = await negotiateRenamed(offerer, answerer);
        await waitForConnected(offerer, answerer);
        await opened;
        channel.send("hello");

        // Assert: 拒否した m-line 以外で通信できる
        expect(portOf(first.answer, "unicorns")).toBe(0);
        expect(await echoed).toBe("hello");
        const [receiverTransceiver] = answerer.getTransceivers();
        expect(receiverTransceiver.kind).toBe("audio");
        await expectRtpDelivered({
          track,
          receiverTransceiver,
          payload: "one",
        });

        // Act: answerer 側、offerer 側の順に再交渉する
        const before = transportState(answerer);
        const second = await negotiateRenamed(answerer, offerer, [
          "unicorns",
          "video",
        ]);
        const third = await negotiateRenamed(offerer, answerer);

        // Assert: 拒否を維持し、transport・ufrag・接続状態は変わらない
        expect(portOf(second.offer, "unicorns")).toBe(0);
        expect(portOf(third.answer, "unicorns")).toBe(0);
        expect(transportState(answerer)).toEqual(before);
        expect(before.connectionState).toBe("connected");
        await expectRtpDelivered({
          track,
          receiverTransceiver,
          payload: "two",
        });
      } finally {
        await closeAll(offerer, answerer);
      }
    },
  );

  test("offer にだけ見える未対応 m-line も、役割を入れ替えた再交渉で双方の description に port 0 で残る", async () => {
    // Arrange: answerer にだけ未対応 m-line を足して見せる
    const offerer = createPeer();
    const answerer = createPeer();
    exchangeIceCandidates(offerer, answerer);
    offerer.addTrack(createTrack("audio"));
    const extra = buildRemoteSdp({ sections: [unknown] });
    const section = extra.slice(extra.indexOf("m=unicorns"));
    const removeUnknown = (sdp: string) =>
      sdp.slice(0, sdp.indexOf("m=unicorns"));

    try {
      // Act: 初回交渉では answer から未対応 m-line を取り除いて返す
      await offerer.setLocalDescription(await offerer.createOffer());
      const answer = await answerRemoteOffer(
        answerer,
        offerer.localDescription!.sdp + section,
      );
      await offerer.setRemoteDescription({
        type: "answer",
        sdp: removeUnknown(answer),
      });
      await waitForConnected(offerer, answerer);
      // Act: answerer から再交渉する
      await negotiate(answerer, offerer);

      // Assert: 4 つの description すべてに拒否済みの m-line がある
      for (const pc of [offerer, answerer]) {
        expect(pc.localDescription!.sdp).toContain("m=unicorns 0 ");
        expect(pc.remoteDescription!.sdp).toContain("m=unicorns 0 ");
        expect(pc.connectionState).toBe("connected");
      }
    } finally {
      await closeAll(offerer, answerer);
    }
  });

  test.each([
    { name: "音声と映像", sections: [unknown, audio, video] },
    {
      name: "共通 codec のない映像が先に続く",
      sections: [unknown, { ...video, codec: "H264" as const }, audio],
    },
    { name: "group の順が m-line と違う", sections: [unknown, video, audio] },
  ])(
    "未対応 m-line が BUNDLE tag の offer を繰り返しても transport と ICE ufrag を保つ ($name)",
    async ({ name, sections }) => {
      // Arrange
      const pc = name.startsWith("共通") ? createAudioOnlyPeer() : createPeer();
      const bundle = name.startsWith("group")
        ? ["x", "0", "v"]
        : sections.map(({ mid }) => mid);
      const offer = (port: number) =>
        buildRemoteSdp({
          sections: [{ ...unknown, port }, ...sections.slice(1)],
          bundle,
        });

      try {
        // Act: port だけ変えた (同じ文字列ではない) offer を繰り返す
        const first = await answerRemoteOffer(pc, offer(9));
        const before = transportState(pc);
        const second = await answerRemoteOffer(pc, offer(5000));

        // Assert
        expect(before.transports).toHaveLength(1);
        expect(transportState(pc)).toEqual(before);
        expect(summary(second)).toEqual(summary(first));
        expect(bundleGroups(second)).toEqual(bundleGroups(first));
      } finally {
        await closeAll(pc);
      }
    },
  );
});

describe("issue 985: 拒否済みの位置の再利用", () => {
  test.each(["audio" as const, "video" as const])(
    "addTransceiver(%s) は未対応 kind の位置を新しい MID で再利用する",
    async (kind) => {
      // Arrange
      const pc = createPeer();
      await answerRemoteOffer(pc, bundled([audio, unknown]));

      try {
        // Act
        const transceiver = pc.addTransceiver(kind);
        await pc.setLocalDescription(await pc.createOffer());

        // Assert: m-line は増えず、MID は新しい
        const media = mLines(pc.localDescription!.sdp);
        expect(media.map((m) => m.kind)).toEqual(["audio", kind]);
        expect(media[1].port).toBe(9);
        expect(media[1].mid).toBe(transceiver.mid);
        expect(["0", "x"]).not.toContain(transceiver.mid);
      } finally {
        await closeAll(pc);
      }
    },
  );

  test("addTrack() で再利用した位置で RTP が届く", async () => {
    // Arrange
    const { offerer, answerer } = createRenamedPair({ position: "second" });
    await negotiateRenamed(offerer, answerer);
    await waitForConnected(offerer, answerer);
    const rejectedMid = mLines(answerer.localDescription!.sdp)[1].mid;
    const track = createTrack("video");

    try {
      // Act: answerer が track を足して offer する。offerer からは拒否された video の再利用に見える
      answerer.addTrack(track);
      const { offer, answer } = await negotiate(answerer, offerer);

      // Assert: 末尾 (DataChannel) の前の、拒否済みの位置を使う
      expect(mLines(offer).map((m) => m.kind)).toEqual([
        "audio",
        "video",
        "application",
      ]);
      const mid = mLines(offer)[1].mid;
      expect(mid).not.toBe(rejectedMid);
      expect(mLines(answer)[1]).toMatchObject({ kind: "video", port: 9, mid });
      await expectRtpDelivered({
        track,
        receiverTransceiver: offerer
          .getTransceivers()
          .find((t) => t.mid === mid)!,
        payload: "reused",
      });
    } finally {
      await closeAll(offerer, answerer);
    }
  });

  test("同じ kind の停止位置を、未対応 kind の位置より先に再利用する", async () => {
    // Arrange: [audio, unicorns 0, video 0 (停止済み)]
    const pc = createPeer();
    await answerRemoteOffer(pc, bundled([audio, unknown, video]));
    await answerRemoteOffer(
      pc,
      buildRemoteSdp({
        sections: [audio, unknown, { ...video, port: 0 }],
        bundle: ["0", "x"],
      }),
    );

    try {
      // Act: 1 本目の video だけで offer を作る
      pc.addTransceiver("video");
      const one = mLines((await pc.createOffer()).sdp);
      // Act: 2 本目を足す
      pc.addTransceiver("video");
      await pc.setLocalDescription(await pc.createOffer());
      const two = mLines(pc.localDescription!.sdp);

      // Assert: 1 本だけなら停止位置に入る。2 本なら未対応 kind の位置も使い、m-line は増えない
      expect(one.map(({ kind, port }) => `${kind} ${port}`)).toEqual([
        "audio 9",
        "unicorns 0",
        "video 9",
      ]);
      expect(two.map(({ kind, port }) => `${kind} ${port}`)).toEqual([
        "audio 9",
        "video 9",
        "video 9",
      ]);
      const mids = two.map(({ mid }) => mid);
      expect(
        pc
          .getTransceivers()
          .map(({ mid }) => mid)
          .sort(),
      ).toEqual([...mids].sort());
      expect(mids).not.toContain("x");
      expect(mids).not.toContain("v");
    } finally {
      await closeAll(pc);
    }
  });

  test("停止済みの映像の位置を相手が未対応 kind で使った後も、addTransceiver(video) は同じ位置を再利用する", async () => {
    // Arrange: video を停止した位置に、相手が新しい MID の未対応 kind を置く
    const pc = createPeer();
    await answerRemoteOffer(pc, bundled([audio, video]));
    await answerRemoteOffer(
      pc,
      buildRemoteSdp({
        sections: [audio, { ...video, port: 0 }],
        bundle: ["0"],
      }),
    );
    const replaced = await answerRemoteOffer(pc, bundled([audio, unknown]));

    try {
      // Act
      const transceiver = pc.addTransceiver("video");
      await pc.setLocalDescription(await pc.createOffer());

      // Assert
      expect(summary(replaced)).toEqual(["audio 9 0", "unicorns 0 x"]);
      const media = mLines(pc.localDescription!.sdp);
      expect(media.map((m) => `${m.kind} ${m.port}`)).toEqual([
        "audio 9",
        "video 9",
      ]);
      expect(media[1].mid).toBe(transceiver.mid);
      expect(["0", "v", "x"]).not.toContain(transceiver.mid);
    } finally {
      await closeAll(pc);
    }
  });

  test("予約済みの位置と空いている未対応 kind の位置を、2 本の transceiver がともに再利用する", async () => {
    // Arrange: [audio, 映像の停止位置を使った未対応 kind, 未対応 kind]
    const pc = createPeer();
    const other = { ...unknown, kind: "dragons", mid: "y" };
    await answerRemoteOffer(pc, bundled([audio, video, other]));
    await answerRemoteOffer(
      pc,
      buildRemoteSdp({
        sections: [audio, { ...video, port: 0 }, other],
        bundle: ["0", "y"],
      }),
    );
    await answerRemoteOffer(pc, bundled([audio, unknown, other]));

    try {
      // Act: 1 本目は停止位置を予約し、2 本目は予約を持たない
      pc.addTransceiver("video");
      pc.addTransceiver("audio");
      const offer = await pc.createOffer();

      // Assert: m-line は増えない
      expect(mLines(offer.sdp).map((m) => `${m.kind} ${m.port}`)).toEqual([
        "audio 9",
        "video 9",
        "audio 9",
      ]);
    } finally {
      await closeAll(pc);
    }
  });

  test.each([
    { kind: "video", answered: "video 9 new", transceivers: 2 },
    { kind: "audio", answered: "audio 9 new", transceivers: 2 },
    { kind: "application", answered: "application 9 new", transceivers: 1 },
    { kind: "dragons", answered: "dragons 0 new", transceivers: 1 },
  ])(
    "相手は拒否済みの位置を新しい MID の $kind で再利用できる",
    async ({ kind, answered, transceivers }) => {
      // Arrange
      const pc = createPeer();
      await answerRemoteOffer(pc, bundled([audio, unknown]));
      const before = transportState(pc);

      try {
        // Act
        const codec = kind === "video" ? ("VP8" as const) : undefined;
        const answer = await answerRemoteOffer(
          pc,
          bundled([audio, { kind, mid: "new", codec }]),
        );

        // Assert
        expect(summary(answer)).toEqual(["audio 9 0", answered]);
        expect(pc.getTransceivers()).toHaveLength(transceivers);
        expect(transportState(pc)).toEqual(before);
      } finally {
        await closeAll(pc);
      }
    },
  );
});

describe("issue 985: 取り消しと provisional", () => {
  test("rollback と offer の差し替えの後に余分な transceiver や transport が残らず、次の交渉が成功する", async () => {
    // Arrange
    const pc = createPeer();
    const offer = bundled([unknown, audio, video]);

    try {
      // Act: 適用して取り消す
      await pc.setRemoteDescription({ type: "offer", sdp: offer });
      await pc.setRemoteDescription({ type: "rollback" });

      // Assert
      expect(pc.getTransceivers()).toHaveLength(0);
      expect(pc.iceTransports).toHaveLength(0);

      // Act: 適用した offer を、未対応 m-line だけの offer に差し替え、さらに差し替える
      await pc.setRemoteDescription({ type: "offer", sdp: offer });
      await pc.setRemoteDescription({ type: "offer", sdp: bundled([unknown]) });

      // Assert: 前の offer のものは残らない
      expect(pc.getTransceivers()).toHaveLength(0);
      expect(pc.iceTransports).toHaveLength(0);

      // Act
      const answer = await answerRemoteOffer(pc, bundled([audio, unknown]));

      // Assert
      expect(summary(answer)).toEqual(["audio 9 0", "unicorns 0 x"]);
      expect(pc.getTransceivers()).toHaveLength(1);
      expect(pc.iceTransports).toHaveLength(1);
    } finally {
      await closeAll(pc);
    }
  });

  test("pranswer を経由しても拒否を保って接続し、次の交渉が成功する", async () => {
    // Arrange
    const { offerer, answerer } = createRenamedPair({ position: "first" });
    const toOfferer = () => ({
      type: answerer.localDescription!.type,
      sdp: renameKind(answerer.localDescription!.sdp, "unicorns", "video"),
    });

    try {
      // Act
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription({
        type: "offer",
        sdp: renameKind(offerer.localDescription!.sdp, "video", "unicorns"),
      });
      const { sdp } = await answerer.createAnswer();
      await answerer.setLocalDescription({ type: "pranswer", sdp });
      await offerer.setRemoteDescription(toOfferer());
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(toOfferer());
      await waitForConnected(offerer, answerer);

      // Assert
      expect(mLines(answerer.localDescription!.sdp)[0].port).toBe(0);
      expect(answerer.getTransceivers()).toHaveLength(1);
      expect(answerer.iceTransports).toHaveLength(1);

      // Act: もう一度交渉する
      const before = transportState(answerer);
      await negotiateRenamed(offerer, answerer);

      // Assert
      expect(transportState(answerer)).toEqual(before);
    } finally {
      await closeAll(offerer, answerer);
    }
  });
});

describe("issue 985: 未対応の BUNDLE tag の ICE 候補", () => {
  const candidates = [hostCandidate(1), hostCandidate(2)];
  const trickle = (index: number, sdpMid = "x") => ({
    candidate: `candidate:${hostCandidate(index)}`,
    sdpMid,
  });
  const remoteEnded = (pc: ReturnType<typeof createPeer>) =>
    pc.iceTransports.map((t) => t.connection.remoteCandidatesEnd);

  test.each([
    { name: "offer の SDP 内", inSdp: true, answered: false },
    { name: "answer 前の trickle", inSdp: false, answered: false },
    { name: "answer 後の trickle", inSdp: false, answered: true },
  ])(
    "未対応の BUNDLE tag に載る候補を共有 transport に渡す ($name)",
    async ({ inSdp, answered }) => {
      // Arrange
      const pc = createPeer();
      const sdp = bundled([
        inSdp ? { ...unknown, candidates, endOfCandidates: true } : unknown,
        audio,
      ]);

      try {
        // Act
        await pc.setRemoteDescription({ type: "offer", sdp });
        if (answered) await pc.setLocalDescription(await pc.createAnswer());
        if (!inSdp) {
          await pc.addIceCandidate(trickle(1));
          await pc.addIceCandidate(trickle(2));
          await pc.addIceCandidate({ candidate: "", sdpMid: "x" });
        }

        // Assert: 候補と end-of-candidates が音声の transport に届く
        expect(remotePorts(pc.iceTransports[0])).toEqual([40001, 40002]);
        expect(remoteEnded(pc)).toEqual([true]);
        // Assert: 候補は届いた m-line に記録し、終端は共有する m-line すべてに記録する
        const [x, a] = pc.remoteDescription!.sdp.split(/(?=^m=)/m).slice(1);
        expect(x.match(/^a=candidate:/gm)).toHaveLength(2);
        expect(a).not.toContain("a=candidate:");
        expect(x).toContain("a=end-of-candidates");
        expect(a).toContain("a=end-of-candidates");
      } finally {
        await closeAll(pc);
      }
    },
  );

  test.each([
    { name: "SDP 内", inSdp: true },
    { name: "trickle", inSdp: false },
  ])(
    "re-offer の保留中に届いた同じ世代の候補を使用中の transport に渡す ($name)",
    async ({ inSdp }) => {
      // Arrange
      const pc = createPeer();
      await answerRemoteOffer(pc, bundled([unknown, audio]));
      const [transport] = pc.iceTransports;

      try {
        // Act
        await pc.setRemoteDescription({
          type: "offer",
          sdp: bundled([
            { ...unknown, port: 5000, candidates: inSdp ? candidates : [] },
            audio,
          ]),
        });
        if (!inSdp) {
          await pc.addIceCandidate(trickle(1));
          await pc.addIceCandidate(trickle(2));
        }

        // Assert: answer を待たずに届く
        expect(remotePorts(transport)).toEqual([40001, 40002]);

        // Act
        await pc.setLocalDescription(await pc.createAnswer());

        // Assert: 確定しても同じ transport のまま (確定時の再配送は対応 kind の m-line と同じ)
        expect(pc.iceTransports.map(({ id }) => id)).toEqual([transport.id]);
        expect([...new Set(remotePorts(transport))]).toEqual([40001, 40002]);
      } finally {
        await closeAll(pc);
      }
    },
  );

  test("ICE restart の re-offer では、新しい世代の候補を answer の確定時に渡す", async () => {
    // Arrange
    const pc = createPeer();
    await answerRemoteOffer(pc, bundled([unknown, audio]));
    const [transport] = pc.iceTransports;
    const ufrag = "restarted";

    try {
      // Act: 候補の 1 つは SDP 内、1 つは trickle
      await pc.setRemoteDescription({
        type: "offer",
        sdp: bundled([
          { ...unknown, ufrag, candidates: [hostCandidate(1)] },
          { ...audio, ufrag },
        ]),
      });
      await pc.addIceCandidate(trickle(2));

      // Assert: 確定まで使用中の世代には混ぜない
      expect(remotePorts(transport)).toEqual([]);

      // Act
      await pc.setLocalDescription(await pc.createAnswer());

      // Assert
      expect(pc.iceTransports.map(({ id }) => id)).toEqual([transport.id]);
      expect(transport.connection.remoteUsername).toBe(ufrag);
      expect(remotePorts(transport)).toEqual([40001, 40002]);
    } finally {
      await closeAll(pc);
    }
  });

  test("tag と member が同じ候補を繰り返しても transport には 1 回だけ渡す", async () => {
    // Arrange
    const pc = createPeer();

    try {
      // Act: SDP 内の重複
      await pc.setRemoteDescription({
        type: "offer",
        sdp: bundled([
          { ...unknown, candidates },
          { ...audio, candidates },
        ]),
      });
      // Act: trickle の重複 (両方の順)
      await pc.addIceCandidate(trickle(3, "x"));
      await pc.addIceCandidate(trickle(3, "0"));
      await pc.addIceCandidate(trickle(4, "0"));
      await pc.addIceCandidate(trickle(4, "x"));

      // Assert
      expect(remotePorts(pc.iceTransports[0])).toEqual([
        40001, 40002, 40003, 40004,
      ]);
    } finally {
      await closeAll(pc);
    }
  });

  test.each([
    {
      name: "ufrag が違う",
      sections: [{ ...unknown, ufrag: "otherufrag" }, audio],
      bundle: ["x", "0"],
    },
    { name: "group 外", sections: [unknown, audio], bundle: ["0"] },
    { name: "単独", sections: [unknown], bundle: ["x"] },
  ])(
    "共有 transport のない候補は例外にせず記録だけする ($name)",
    async ({ sections, bundle }) => {
      // Arrange
      const pc = createPeer();
      await pc.setRemoteDescription({
        type: "offer",
        sdp: buildRemoteSdp({ sections, bundle }),
      });

      try {
        // Act
        await pc.addIceCandidate(trickle(1));
        await pc.addIceCandidate({ candidate: "", sdpMid: "x" });

        // Assert
        expect(pc.remoteDescription!.sdp).toContain("127.0.0.1 40001 typ host");
        expect(pc.iceTransports.flatMap(remotePorts)).toEqual([]);
        expect(remoteEnded(pc).some(Boolean)).toBe(false);
      } finally {
        await closeAll(pc);
      }
    },
  );
});

describe("issue 985: 大量の未対応 m-line", () => {
  test("未対応 m-line が 2000 個ある BUNDLE の offer と再 offer を短時間で処理する", async () => {
    // Arrange: 未対応 m-line を tag にし、末尾に音声を置く
    const pc = createPeer();
    const many = Array.from({ length: 2000 }, (_, i) => ({
      ...unknown,
      mid: `x${i}`,
    }));
    const offer = (port: number) =>
      bundled([{ ...many[0], port }, ...many.slice(1), audio]);

    try {
      // Act
      const started = performance.now();
      await answerRemoteOffer(pc, offer(9));
      const answer = await answerRemoteOffer(pc, offer(5000));
      const elapsed = performance.now() - started;

      // Assert: m-line 数の 3 乗に比例する処理なら数分かかる
      expect(bundleGroups(answer)).toEqual([["0"]]);
      expect(pc.iceTransports).toHaveLength(1);
      expect(elapsed).toBeLessThan(15_000);
    } finally {
      await closeAll(pc);
    }
  }, 60_000);
});

describe("issue 985: 不正な description のエラー名", () => {
  test.each([
    { type: "answer" as const, from: "video", to: "unicorns" },
    { type: "pranswer" as const, from: "video", to: "unicorns" },
    { type: "answer" as const, from: "audio", to: "video" },
  ])(
    "remote $type の kind が offer と違えば InvalidAccessError で拒否し、状態を変えない ($from → $to)",
    async ({ type, from, to }) => {
      // Arrange
      const offerer = createPeer();
      const answerer = createPeer();
      offerer.addTransceiver("audio");
      offerer.addTransceiver("video");
      await offerer.setLocalDescription(await offerer.createOffer());
      const sdp = await answerRemoteOffer(
        answerer,
        offerer.localDescription!.sdp,
      );
      const before = negotiationState(offerer);

      try {
        // Act
        const error = await errorNameOf(
          offerer.setRemoteDescription({
            type,
            sdp: renameKind(sdp, from, to),
          }),
        );

        // Assert
        expect(error).toBe("InvalidAccessError");
        expect(negotiationState(offerer)).toEqual(before);
        // Assert: 正しい answer は受け付ける
        await offerer.setRemoteDescription({ type: "answer", sdp });
        expect(offerer.signalingState).toBe("stable");
      } finally {
        await closeAll(offerer, answerer);
      }
    },
  );

  test("再掲した未対応 m-line を、別の kind や port 9 で答える remote answer を拒否する", async () => {
    // Arrange: 拒否済みの m-line を自分の offer で再掲する
    const pc = createPeer();
    await answerRemoteOffer(pc, bundled([audio, unknown]));
    await pc.setLocalDescription(await pc.createOffer());
    const before = negotiationState(pc);
    const answer = (section: RemoteSection) => ({
      type: "answer" as const,
      sdp: buildRemoteSdp({
        sections: [audio, section],
        bundle: ["0"],
        setup: "active",
      }),
    });

    try {
      // Act
      const renamed = await errorNameOf(
        pc.setRemoteDescription(
          answer({ ...unknown, kind: "dragons", port: 0 }),
        ),
      );
      const accepted = await errorNameOf(
        pc.setRemoteDescription(answer(unknown)),
      );

      // Assert
      expect(renamed).toBe("InvalidAccessError");
      expect(accepted).toBe("InvalidModificationError");
      expect(negotiationState(pc)).toEqual(before);
      await pc.setRemoteDescription(answer({ ...unknown, port: 0 }));
      expect(pc.signalingState).toBe("stable");
    } finally {
      await closeAll(pc);
    }
  });

  test("使用中の m-line を未対応 kind に変える offer を InvalidModificationError で拒否する", async () => {
    // Arrange
    const pc = createPeer();
    await answerRemoteOffer(pc, bundled([audio, video]));
    const before = negotiationState(pc);

    try {
      // Act
      const error = await errorNameOf(
        pc.setRemoteDescription({
          type: "offer",
          sdp: bundled([audio, { ...unknown, mid: "v" }]),
        }),
      );

      // Assert
      expect(error).toBe("InvalidModificationError");
      expect(negotiationState(pc)).toEqual(before);
    } finally {
      await closeAll(pc);
    }
  });

  test("kind を書き換えた local answer を InvalidModificationError で拒否する", async () => {
    // Arrange
    const pc = createPeer();
    await pc.setRemoteDescription({
      type: "offer",
      sdp: bundled([audio, unknown]),
    });
    const answer = await pc.createAnswer();
    const before = negotiationState(pc);

    try {
      // Act
      const error = await errorNameOf(
        pc.setLocalDescription({
          type: "answer",
          sdp: renameKind(answer.sdp, "unicorns", "dragons"),
        }),
      );

      // Assert
      expect(error).toBe("InvalidModificationError");
      expect(negotiationState(pc)).toEqual(before);
    } finally {
      await closeAll(pc);
    }
  });
});
