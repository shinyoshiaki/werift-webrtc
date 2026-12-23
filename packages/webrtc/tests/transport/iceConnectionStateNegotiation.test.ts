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
// accepts the m-line (inactive), so the offerer waits for its transport.
describe("a transceiver the answerer stopped before its answer", () => {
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
});
