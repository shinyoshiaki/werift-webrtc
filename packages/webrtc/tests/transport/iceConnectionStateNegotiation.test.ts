import { describe, expect, test } from "vitest";

import type { RTCPeerConnection } from "../../src";
import { rejectApplicationSection } from "../negotiation/harness/negotiationTransactionUtils";
import { waitUntil } from "../utils";
import {
  createLoopbackPeer,
  recordIceConnectionStates,
  recordLocalCandidates,
  sendOnGatheringEnd,
  waitForConnected,
  withoutBundle,
} from "./iceConnectionStateUtils";

// Gathering leaves the ICE state at "new", so what depends on it must not
// tell a transport that gathered from an untouched one by the ICE state.
describe.each(["blocking", "standard"] as const)(
  "candidates of a first negotiation that starts over (iceGatheringCompletion %s)",
  (iceGatheringCompletion) => {
    const config = { iceGatheringCompletion };

    test.each(["rollback", "remote offer"] as const)(
      "a description applied after a rollback announces its candidates and their end again (%s)",
      async (how) => {
        // Arrange: 最初の offer を適用し、候補収集を終えた peer と相手
        const pc = createLoopbackPeer(config);
        const peer = createLoopbackPeer(config);
        pc.createDataChannel("first");
        peer.createDataChannel("peer");
        const announced = recordLocalCandidates(pc);
        try {
          await pc.setLocalDescription(await pc.createOffer());
          await waitUntil(() => announced.ended, "the first gathering");
          expect(announced.ports.length).toBeGreaterThan(0);
          announced.reset();

          // Act: 明示的な rollback の後に offer、または相手の offer (暗黙の rollback) の後に answer を適用する
          if (how === "rollback") {
            await pc.setLocalDescription({ type: "rollback" } as never);
            await pc.setLocalDescription(await pc.createOffer());
          } else {
            await peer.setLocalDescription(await peer.createOffer());
            await pc.setRemoteDescription(peer.localDescription!);
            await pc.setLocalDescription(await pc.createAnswer());
          }
          await waitUntil(() => announced.ended, "the second gathering");

          // Assert: 新しい description に載る候補がすべて、適用後に改めて通知されている
          const described = [
            ...pc.localDescription!.sdp.matchAll(
              /^a=candidate:\S+ \d+ \S+ \d+ \S+ (\d+) /gm,
            ),
          ].map(([, port]) => Number(port));
          expect(described.length).toBeGreaterThan(0);
          expect(announced.ports).toEqual(expect.arrayContaining(described));
        } finally {
          await Promise.all([pc.close(), peer.close()]);
        }
      },
    );

    test("a first glare connects when each side signals its description at the end of gathering", async () => {
      // Arrange: null の候補通知を待って localDescription を送るアプリ同士。双方が offer を適用する
      const polite = createLoopbackPeer(config);
      const impolite = createLoopbackPeer(config);
      polite.createDataChannel("polite");
      impolite.createDataChannel("impolite");
      try {
        const politeOffer = sendOnGatheringEnd(polite);
        await polite.setLocalDescription(await polite.createOffer());
        await politeOffer;
        const impoliteOffer = sendOnGatheringEnd(impolite);
        await impolite.setLocalDescription(await impolite.createOffer());

        // Act: polite 側が相手の offer を受けて譲り、収集の完了を待って answer を送る
        await polite.setRemoteDescription(await impoliteOffer);
        const answer = sendOnGatheringEnd(polite);
        await polite.setLocalDescription(await polite.createAnswer());
        await impolite.setRemoteDescription(await answer);

        // Assert: 両側が接続する
        await waitForConnected(polite, impolite);
        expect(polite.iceConnectionState).toBe("connected");
        expect(impolite.iceConnectionState).toBe("connected");
      } finally {
        await Promise.all([polite.close(), impolite.close()]);
      }
    });
  },
);

describe("iceConnectionState with a rejected m-line", () => {
  const rows = (["max-compat", "disable"] as const).flatMap((bundlePolicy) =>
    [true, false].map((bundle) => ({ bundlePolicy, bundle })),
  );

  /** Arrange: audio と DataChannel の offer を適用した offerer と、それを受けた answerer。 */
  async function arrangeOffered(bundlePolicy: "max-compat" | "disable") {
    const offerer = createLoopbackPeer({ bundlePolicy });
    const answerer = createLoopbackPeer({ bundlePolicy });
    const [record, answererRecord] = [offerer, answerer].map(
      recordIceConnectionStates,
    );
    offerer.addTransceiver("audio");
    const channel = offerer.createDataChannel("rejected");
    await offerer.setLocalDescription(await offerer.createOffer());
    await answerer.setRemoteDescription(offerer.localDescription!);
    return { offerer, answerer, record, answererRecord, channel };
  }

  /** Act: answerer が DataChannel を拒否する answer (m=application 0) を適用し、その SDP を返す。 */
  async function answerRejecting(
    answerer: RTCPeerConnection,
    type: "answer" | "pranswer",
    bundle: boolean,
  ) {
    const { sdp } = await answerer.createAnswer();
    const rejected = rejectApplicationSection(sdp);
    await answerer.setLocalDescription({
      type,
      sdp: bundle
        ? rejected.replace(/^(a=group:BUNDLE \S+).*$/m, "$1")
        : withoutBundle(rejected),
    });
    return { type, sdp: answerer.localDescription!.sdp };
  }

  test.each(rows)(
    "a rejected m=application does not hold back connected ($bundlePolicy, BUNDLE line: $bundle)",
    async ({ bundlePolicy, bundle }) => {
      // Arrange: audio と DataChannel を offer した offerer
      const { offerer, answerer, record, answererRecord, channel } =
        await arrangeOffered(bundlePolicy);
      try {
        // Act: DataChannel を拒否する answer (m=application 0) を適用する
        await offerer.setRemoteDescription(
          await answerRejecting(answerer, "answer", bundle),
        );
        await waitForConnected(offerer, answerer);

        // Assert: 両側とも、拒否された transport を待たずに checking → connected になる
        expect(record.states).toEqual(["checking", "connected"]);
        expect(answererRecord.states).toEqual(["checking", "connected"]);

        // Act: 接続の切断と回復を ICE が通知する
        const audio = offerer.getTransceivers()[0].dtlsTransport.iceTransport;
        audio.connection.stateChanged.execute("disconnected");
        const disconnected = offerer.connectionState;
        audio.connection.stateChanged.execute("connected");

        // Assert: 拒否された transport は connectionState の回復も妨げない
        expect(disconnected).toBe("disconnected");
        expect(offerer.iceConnectionState).toBe("connected");
        expect(offerer.connectionState).toBe("connected");

        // Act: 改めて offer し、今度は DataChannel も受け入れる
        await offerer.setLocalDescription(await offerer.createOffer());
        await answerer.setRemoteDescription(offerer.localDescription!);
        await answerer.setLocalDescription(await answerer.createAnswer());
        await offerer.setRemoteDescription(answerer.localDescription!);

        // Assert: 拒否されていた DataChannel が開き、接続状態は connected に落ち着く
        await waitUntil(
          () => channel.readyState === "open",
          "the DataChannel did not open",
        );
        expect(offerer.iceConnectionState).toBe("connected");
        expect(offerer.connectionState).toBe("connected");
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  test("a pranswer that rejects m=application lets the accepted m-line reach connected", async () => {
    // Arrange: audio と DataChannel を offer した offerer
    const { offerer, answerer, record } = await arrangeOffered("max-compat");
    try {
      // Act: DataChannel を拒否する pranswer だけを適用する
      await offerer.setRemoteDescription(
        await answerRejecting(answerer, "pranswer", false),
      );
      await waitUntil(
        () => offerer.connectionState === "connected",
        "the offerer did not connect",
      );

      // Assert: 最終 answer を待たずに connected になる
      expect(record.states).toEqual(["checking", "connected"]);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("an answer that rejects everything leaves iceConnectionState new", async () => {
    // Arrange: DataChannel だけの offer
    const offerer = createLoopbackPeer();
    const answerer = createLoopbackPeer();
    const { states } = recordIceConnectionStates(offerer);
    offerer.createDataChannel("rejected");
    try {
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription(offerer.localDescription!);

      // Act: 唯一の m-line を拒否する answer を適用する
      await offerer.setRemoteDescription(
        await answerRejecting(answerer, "answer", false),
      );

      // Assert: 接続するものがないので new のまま
      expect(offerer.signalingState).toBe("stable");
      expect(offerer.iceConnectionState).toBe("new");
      expect(states).toEqual([]);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });
});

// stop() only reserves the rejection for a later offer: the answer still
// accepts the m-line, so both peers connect its transport.
describe("a transceiver stopped while the offer is pending", () => {
  const rows = (["max-bundle", "max-compat", "disable"] as const).flatMap(
    (bundlePolicy) =>
      [
        { kinds: ["audio"], stops: ["audio"] },
        { kinds: ["audio", "video"], stops: ["audio", "video"] },
        { kinds: ["audio", "video"], stops: ["audio"] },
      ].map((row) => ({ bundlePolicy, ...row })),
  );

  test.each(rows)(
    "a transceiver stopped before the answer still connects ($bundlePolicy, $kinds, stops $stops)",
    async ({ bundlePolicy, kinds, stops }) => {
      // Arrange: DataChannel を含まない offer を受けた answerer
      const offerer = createLoopbackPeer({ bundlePolicy });
      const answerer = createLoopbackPeer({ bundlePolicy });
      const records = [offerer, answerer].map(recordIceConnectionStates);
      for (const kind of kinds) {
        offerer.addTransceiver(kind as "audio" | "video");
      }
      try {
        await offerer.setLocalDescription(await offerer.createOffer());
        await answerer.setRemoteDescription(offerer.localDescription!);

        // Act: answer の作成前に transceiver を停止してから、answer を交換する
        for (const transceiver of answerer.getTransceivers()) {
          if (stops.includes(transceiver.kind)) transceiver.stop();
        }
        await answerer.setLocalDescription(await answerer.createAnswer());
        await offerer.setRemoteDescription(answerer.localDescription!);

        // Assert: answer はどの m-line も拒否していない (停止は次の offer で伝わる)
        expect(answerer.localDescription!.sdp).not.toMatch(/^m=\S+ 0 /m);
        // Assert: 停止した m-line の transport も含めて両側が接続する
        await waitForConnected(offerer, answerer);
        for (const [index, pc] of [offerer, answerer].entries()) {
          expect(records[index].states).toEqual(["checking", "connected"]);
          expect(
            pc.getTransceivers().map((t) => t.dtlsTransport.state),
          ).toEqual(kinds.map(() => "connected"));
        }
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  test.each(rows)(
    "a transceiver the offerer stopped before the answer still connects ($bundlePolicy, $kinds, stops $stops)",
    async ({ bundlePolicy, kinds, stops }) => {
      // Arrange: offer を適用し、answerer が全 m-line を受け入れた状態
      const offerer = createLoopbackPeer({ bundlePolicy });
      const answerer = createLoopbackPeer({ bundlePolicy });
      const records = [offerer, answerer].map(recordIceConnectionStates);
      for (const kind of kinds) {
        offerer.addTransceiver(kind as "audio" | "video");
      }
      try {
        await offerer.setLocalDescription(await offerer.createOffer());
        await answerer.setRemoteDescription(offerer.localDescription!);
        await answerer.setLocalDescription(await answerer.createAnswer());

        // Act: offerer が answer の適用前に transceiver を停止する
        const stopped = offerer
          .getTransceivers()
          .filter((t) => stops.includes(t.kind));
        for (const transceiver of stopped) transceiver.stop();
        await offerer.setRemoteDescription(answerer.localDescription!);

        // Assert: 停止はまだ交渉していないので、両側のすべての transport が接続する
        await waitForConnected(offerer, answerer);
        for (const [index, pc] of [offerer, answerer].entries()) {
          expect(records[index].states).toEqual(["checking", "connected"]);
          expect(
            pc.getTransceivers().map((t) => t.dtlsTransport.state),
          ).toEqual(kinds.map(() => "connected"));
        }

        // Act: 次の offer / answer で停止を交渉する
        await offerer.setLocalDescription(await offerer.createOffer());
        await answerer.setRemoteDescription(offerer.localDescription!);
        await answerer.setLocalDescription(await answerer.createAnswer());
        await offerer.setRemoteDescription(answerer.localDescription!);

        // Assert: 停止した m-line だけが port 0 になり、停止が確定する
        expect(
          offerer.localDescription!.sdp.match(/^m=\S+ 0 /gm) ?? [],
        ).toHaveLength(stops.length);
        expect(stopped.map((t) => t.currentDirection)).toEqual(
          stops.map(() => "stopped"),
        );
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );
});

// Gathering no longer moves the ICE state, so a transport without an m-line in
// the answer stays "new"; it must not hold the state of the session back.
describe("transports the session does not use", () => {
  /** Act: offerer の offer を answerer が受け、answer で確定する。 */
  async function negotiate(
    offerer: RTCPeerConnection,
    answerer: RTCPeerConnection,
    beforeAnswer = () => {},
  ) {
    await offerer.setLocalDescription(await offerer.createOffer());
    await answerer.setRemoteDescription(offerer.localDescription!);
    beforeAnswer();
    await answerer.setLocalDescription(await answerer.createAnswer());
    await offerer.setRemoteDescription(answerer.localDescription!);
  }

  const additions = {
    "audio and video": (pc: RTCPeerConnection) => {
      pc.addTransceiver("audio");
      pc.addTransceiver("video");
    },
    "a DataChannel": (pc: RTCPeerConnection) => {
      pc.createDataChannel("later");
    },
  };
  const rows = (["max-bundle", "max-compat", "disable"] as const).flatMap(
    (bundlePolicy) =>
      (["audio and video", "a DataChannel"] as const).flatMap((what) =>
        (["before the offer", "after the offer"] as const).map((when) => ({
          bundlePolicy,
          what,
          when,
          adds: `${what} ${when}`,
        })),
      ),
  );

  test.each(rows)(
    "what the answerer adds outside the offer does not hold back connected ($bundlePolicy, $adds)",
    async ({ bundlePolicy, what, when }) => {
      // Arrange: audio だけを offer する offerer と、それ以外も用意する answerer
      const offerer = createLoopbackPeer({ bundlePolicy });
      const answerer = createLoopbackPeer({ bundlePolicy });
      const records = [offerer, answerer].map(recordIceConnectionStates);
      offerer.addTransceiver("audio");
      const add = () => additions[what](answerer);
      try {
        // Act: offer の適用の前または後に追加してから、audio だけの交渉を確定する
        if (when === "before the offer") add();
        await negotiate(
          offerer,
          answerer,
          when === "after the offer" ? add : undefined,
        );
        await waitForConnected(offerer, answerer);

        // Assert: 交渉していない transport を待たず、両側とも checking → connected になる
        for (const { states } of records) {
          expect(states).toEqual(["checking", "connected"]);
        }

        // Act: answerer が追加したものを自分の offer で交渉する
        await negotiate(answerer, offerer);
        await waitUntil(
          () =>
            answerer.iceTransports.every(({ state }) => state === "connected"),
          "the added transports did not connect",
        );

        // Assert: 追加した transport もつながり、最後は両側とも connected になる
        await waitUntil(
          () =>
            [offerer, answerer].every(
              (pc) => pc.iceConnectionState === "connected",
            ),
          "iceConnectionState did not return to connected",
        );
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  /** Arrange: audio と DataChannel が別々の transport でつながった 2 つの peer。 */
  async function arrangeConnected() {
    const offerer = createLoopbackPeer({ bundlePolicy: "disable" });
    const answerer = createLoopbackPeer({ bundlePolicy: "disable" });
    offerer.addTransceiver("audio");
    offerer.createDataChannel("first");
    await negotiate(offerer, answerer);
    await waitForConnected(offerer, answerer);
    return { offerer, answerer, record: recordIceConnectionStates(offerer) };
  }

  test.each(["offer", "pranswer"] as const)(
    "a re-offer that adds a transport counts it as checking until it is rolled back after its %s",
    async (until) => {
      // Arrange: 接続済みの 2 つの peer
      const { offerer, answerer, record } = await arrangeConnected();
      try {
        // Act: video を足して re-offer する
        offerer.addTransceiver("video");
        await offerer.setLocalDescription(await offerer.createOffer());

        // Assert: 足した transport も集約に入る (W3C 4.3.4。Chrome も同じ)
        expect(offerer.iceConnectionState).toBe("checking");

        // Act: pranswer の行では pranswer まで進めてから rollback する
        if (until === "pranswer") {
          await answerer.setRemoteDescription(offerer.localDescription!);
          const { sdp } = await answerer.createAnswer();
          await answerer.setLocalDescription({ type: "pranswer", sdp });
          await offerer.setRemoteDescription(answerer.localDescription!);
        }
        await offerer.setLocalDescription({ type: "rollback" } as never);

        // Assert: 確定済みの session は接続したままで、connected に戻る
        expect(offerer.signalingState).toBe("stable");
        expect(offerer.iceConnectionState).toBe("connected");
        expect(offerer.connectionState).toBe("connected");
        expect(record.states).toEqual(["checking", "connected"]);
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  test("an accepted re-offer that adds a transport goes connected → checking → connected", async () => {
    // Arrange: 接続済みの 2 つの peer
    const { offerer, answerer, record } = await arrangeConnected();
    try {
      // Act: video を足して re-offer し、answer を適用して接続を待つ
      offerer.addTransceiver("video");
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription(offerer.localDescription!);
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(answerer.localDescription!);
      await waitUntil(
        () => offerer.iceConnectionState === "connected",
        "the added transport did not connect",
      );

      // Assert: checking を 1 回だけ経て connected に戻る
      expect(record.states).toEqual(["checking", "connected"]);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("connectionState recovers from disconnected while a re-offer that adds a transport is pending", async () => {
    // Arrange: re-offer の answer を待つ間に、接続済みの transport が disconnected になった offerer
    const { offerer, answerer } = await arrangeConnected();
    try {
      const [{ connection }] = offerer.iceTransports;
      offerer.addTransceiver("video");
      await offerer.setLocalDescription(await offerer.createOffer());
      connection.stateChanged.execute("disconnected");
      expect(offerer.connectionState).toBe("disconnected");

      // Act: その transport の接続が戻る
      connection.stateChanged.execute("connected");

      // Assert: session は回復し、足した transport だけが checking を保つ
      expect(offerer.iceConnectionState).toBe("checking");
      expect(offerer.connectionState).toBe("connected");
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("iceconnectionstatechange listeners that throw do not stop applying an answer", async () => {
    // Arrange: 接続済みの 2 つの peer。offerer の listener はどの登録方法でも例外を投げる
    const { offerer, answerer, record } = await arrangeConnected();
    const called = new Set<string>();
    const fail = (surface: string) => () => {
      called.add(surface);
      throw new Error(`${surface} failed`);
    };
    offerer.iceConnectionStateChange.subscribe(fail("Event"));
    offerer.oniceconnectionstatechange = fail("handler");
    offerer.addEventListener("iceconnectionstatechange", fail("listener"));
    try {
      // Act: video の transport を足す再交渉を行う (answer の適用で checking になる)
      offerer.addTransceiver("video");
      await negotiate(offerer, answerer);
      await waitUntil(
        () => offerer.iceConnectionState === "connected",
        "the added transport did not connect",
      );

      // Assert: 適用は成功し、すべての listener が呼ばれ、追加した transport もつながる
      expect(offerer.signalingState).toBe("stable");
      expect([...called].sort()).toEqual(["Event", "handler", "listener"]);
      expect(record.states).toEqual(["checking", "connected"]);
      expect(offerer.iceTransports.map(({ state }) => state)).toEqual([
        "connected",
        "connected",
        "connected",
      ]);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("a restarted transport of the session still counts as checking", async () => {
    // Arrange: 接続済みの 2 つの peer
    const { offerer, answerer, record } = await arrangeConnected();
    try {
      // Act: 2 つの transport のうち片方だけ ICE restart する
      offerer.iceTransports[0].restart();

      // Assert: 確定済みの m-line の transport が new に戻ったので checking になる
      expect(offerer.iceTransports.map(({ state }) => state)).toEqual([
        "new",
        "connected",
      ]);
      expect(record.states).toEqual(["checking"]);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });
});
