import { afterEach, describe, expect, test, vi } from "vitest";

import { connectPeerConnections, negotiate } from "../utils";
import {
  createLoopbackPeer,
  createTransportsWithHeldGathering,
  recordIceConnectionStates,
  trickleBetween,
  waitForConnected,
  waitForGatheringComplete,
  withoutCandidates,
} from "./iceConnectionStateUtils";

// Invariant: gathering is reported by the gathering state only. The
// connection state leaves "new" when checks start and is connected /
// completed only with a selected pair.
describe("iceConnectionState and gathering", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("gathering that returns between start() and its connect() does not undo checking", async () => {
    // Arrange: 候補交換は済み、transport1 の gather だけがまだ戻っていないペア
    const { transport1, transport2, gathering, finishGathering } =
      await createTransportsWithHeldGathering();
    const states: string[] = [];
    transport1.onStateChange.subscribe((state) => {
      states.push(state);
    });
    const order: string[] = [];
    const connect = transport1.connection.connect.bind(transport1.connection);
    vi.spyOn(transport1.connection, "connect").mockImplementation(() => {
      order.push("connect");
      return connect();
    });
    const agentGathered = vi.mocked(
      (transport1.connection as any).gatherGeneration,
    ).mock.results[0].value as Promise<void>;
    void agentGathered.then(() => order.push("gathered"));
    try {
      // Act: gather の完了と start() を同じ同期区間で起こす
      finishGathering();
      const starting = transport1.start();
      await Promise.all([starting, transport2.start(), gathering]);

      // Assert: gather は connect() より先に戻ったが、checking から completed に戻らない
      expect(order).toEqual(["gathered", "connect"]);
      expect(states).toEqual(["checking", "connected"]);
    } finally {
      await Promise.all([transport1.stop(), transport2.stop()]);
    }
  });

  test("an offer without an answer stays new after gathering completes", async () => {
    // Arrange: DataChannel を持つ offer 側だけの peer
    const pc = createLoopbackPeer();
    const { states } = recordIceConnectionStates(pc);
    const gatheringStates: string[] = [];
    pc.iceGatheringStateChange.subscribe((state) => {
      gatheringStates.push(state);
    });
    try {
      pc.createDataChannel("unanswered");

      // Act: offer を適用し、answer を与えずに収集の完了を待つ
      await pc.setLocalDescription(await pc.createOffer());
      await waitForGatheringComplete(pc);

      // Assert: 収集の進捗は gathering 側にだけ表れ、接続状態は new のまま
      expect(gatheringStates).toEqual(["gathering", "complete"]);
      expect(states).toEqual([]);
      expect(pc.iceConnectionState).toBe("new");
      expect(pc.connectionState).toBe("new");

      // Assert: SDP には従来どおり候補と end-of-candidates が載る
      expect(pc.localDescription!.sdp).toContain("a=candidate:");
      expect(pc.localDescription!.sdp).toContain("a=end-of-candidates");
    } finally {
      await pc.close();
    }
  });

  test("offer / answer goes checking then connected on both sides", async () => {
    // Arrange: 接続前の offerer と answerer の状態を記録する
    const offerer = createLoopbackPeer();
    const answerer = createLoopbackPeer();
    const records = [offerer, answerer].map(recordIceConnectionStates);
    try {
      // Act: 通常の offer / answer で接続する
      await connectPeerConnections(offerer, answerer);

      // Assert: completed を経由せず、connected の時点で選択済みペアがある
      for (const { states, withoutPair } of records) {
        expect(states).toEqual(["checking", "connected"]);
        expect(withoutPair).toEqual([]);
      }
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("restartIce() gathers again without announcing completed", async () => {
    // Arrange: 接続済みのペア
    const offerer = createLoopbackPeer();
    const answerer = createLoopbackPeer();
    try {
      await connectPeerConnections(offerer, answerer);
      const records = [offerer, answerer].map(recordIceConnectionStates);
      const previous = offerer.iceTransports[0].connection.nominated;

      // Act: ICE restart を再ネゴシエーションする
      offerer.restartIce();
      await negotiate(offerer, answerer);
      await vi.waitFor(
        () => {
          for (const { states } of records) {
            expect(states.at(-1)).toBe("connected");
          }
        },
        { timeout: 10_000 },
      );

      // Assert: 再収集で completed は出ず、新しいペアで connected に戻る
      for (const { states, withoutPair } of records) {
        expect(states).not.toContain("completed");
        expect(states.filter((state) => state === "connected")).toHaveLength(1);
        expect(withoutPair).toEqual([]);
      }
      expect(offerer.iceTransports[0].connection.nominated).not.toBe(previous);
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("close() of an unanswered offer goes to closed only", async () => {
    // Arrange: answer が届かないまま収集を終えた peer
    const pc = createLoopbackPeer();
    const { states } = recordIceConnectionStates(pc);
    pc.createDataChannel("unanswered");
    await pc.setLocalDescription(await pc.createOffer());
    await waitForGatheringComplete(pc);

    // Act: answer を待っている peer を閉じる
    await pc.close();

    // Assert: closed になり、途中で connected / completed を通知しない
    expect(pc.iceConnectionState).toBe("closed");
    expect(states.filter((state) => state !== "closed")).toEqual([]);
  });

  test.each(["disable", "max-compat"] as const)(
    "several transports (bundlePolicy %s) stay new until the answer, then connect",
    async (bundlePolicy) => {
      // Arrange: audio と DataChannel が別 transport の offer
      const offerer = createLoopbackPeer({ bundlePolicy });
      const answerer = createLoopbackPeer({ bundlePolicy });
      const records = [offerer, answerer].map(recordIceConnectionStates);
      try {
        offerer.addTransceiver("audio");
        offerer.createDataChannel("several");

        // Act: answer なしで収集を終える
        await offerer.setLocalDescription(await offerer.createOffer());
        await waitForGatheringComplete(offerer);

        // Assert: どの transport も集約状態も new のまま
        expect(offerer.iceTransports.map(({ state }) => state)).toEqual([
          "new",
          "new",
        ]);
        expect(records[0].states).toEqual([]);

        // Act: answer を適用する
        await answerer.setRemoteDescription(offerer.localDescription!);
        await answerer.setLocalDescription(await answerer.createAnswer());
        await offerer.setRemoteDescription(answerer.localDescription!);
        await waitForConnected(offerer, answerer);

        // Assert: 全 transport が選択済みペアを持ってから connected になる
        for (const { states, withoutPair } of records) {
          expect(states).toEqual(["checking", "connected"]);
          expect(withoutPair).toEqual([]);
        }
      } finally {
        await Promise.all([offerer.close(), answerer.close()]);
      }
    },
  );

  test("Trickle ICE announces connected only with a selected pair", async () => {
    // Arrange: 候補を SDP に載せず、1 つずつ渡す
    const config = { iceGatheringCompletion: "standard" } as const;
    const offerer = createLoopbackPeer(config);
    const answerer = createLoopbackPeer(config);
    const records = [offerer, answerer].map(recordIceConnectionStates);
    const trickle = trickleBetween(offerer, answerer);
    try {
      offerer.createDataChannel("trickle");

      // Act: 候補なしの description を交換し、候補を後から届ける
      await offerer.setLocalDescription(await offerer.createOffer());
      await answerer.setRemoteDescription({
        type: "offer",
        sdp: withoutCandidates(offerer.localDescription!.sdp),
      });
      trickle.flush();
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription({
        type: "answer",
        sdp: withoutCandidates(answerer.localDescription!.sdp),
      });
      trickle.flush();
      await waitForConnected(offerer, answerer);

      // Assert: 候補はすべて受理され、選択済みペアを得てから connected になる
      expect(trickle.errors).toEqual([]);
      for (const { states, withoutPair } of records) {
        expect(states).toEqual(["checking", "connected"]);
        expect(withoutPair).toEqual([]);
      }
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });

  test("pranswer checks, first and on an ICE restart, announce connected only with a selected pair", async () => {
    // Arrange: 接続前の両 peer の状態を記録し、pranswer を挟む交渉を用意する
    const offerer = createLoopbackPeer();
    const answerer = createLoopbackPeer();
    const records = [offerer, answerer].map(recordIceConnectionStates);
    /** Act: pranswer を適用し、続けて同じ内容の最終 answer を適用する */
    const negotiateWithPranswer = async (iceRestart: boolean) => {
      await offerer.setLocalDescription(
        await offerer.createOffer({ iceRestart }),
      );
      await answerer.setRemoteDescription(offerer.localDescription!);
      const { sdp } = await answerer.createAnswer();
      await answerer.setLocalDescription({ type: "pranswer", sdp });
      const signalled = answerer.localDescription!.sdp;
      await offerer.setRemoteDescription({ type: "pranswer", sdp: signalled });
      await answerer.setLocalDescription({ type: "answer", sdp });
      await offerer.setRemoteDescription({ type: "answer", sdp: signalled });
    };
    try {
      offerer.createDataChannel("pranswer");

      // Act: 初回の pranswer → answer
      await negotiateWithPranswer(false);
      await waitForConnected(offerer, answerer);

      // Assert: 初回は checking → connected だけ
      for (const { states, withoutPair } of records) {
        expect(states).toEqual(["checking", "connected"]);
        expect(withoutPair).toEqual([]);
        states.length = 0;
      }

      // Act: ICE restart を pranswer → answer で行う
      await negotiateWithPranswer(true);
      await vi.waitFor(
        () => {
          for (const { states } of records) {
            expect(states.at(-1)).toBe("connected");
          }
        },
        { timeout: 10_000 },
      );

      // Assert: 仮の世代の check でも completed やペアなしの connected は出ない
      for (const { states, withoutPair } of records) {
        expect(states).not.toContain("completed");
        expect(withoutPair).toEqual([]);
      }
    } finally {
      await Promise.all([offerer.close(), answerer.close()]);
    }
  });
});
