import { afterEach, describe, expect, test, vi } from "vitest";

import type { RTCPeerConnection } from "../../src";
import { rejectApplicationSection } from "../negotiation/harness/negotiationTransactionUtils";
import {
  createLoopbackPeer,
  recordChannelMessages,
  recordIceConnectionStates,
  recordLocalCandidates,
  sendOnGatheringEnd,
  withoutBundle,
} from "./iceConnectionStateUtils";

/**
 * Acceptance test of ticket 90d66aa4: gathering local candidates alone used
 * to announce `iceConnectionState` "completed", so an offer nobody answered
 * looked connected. Now it stays "new" until the answer starts the checks and
 * is "connected" only with a selected pair, while the end of gathering is
 * still announced. Real sockets on 127.0.0.1 between two peers, no mocks.
 */
describe("acceptance: iceConnectionState reports the connection, not the gathering", () => {
  const peers: RTCPeerConnection[] = [];
  const createPair = (
    config: Parameters<typeof createLoopbackPeer>[0] = {},
  ) => {
    const pair = [createLoopbackPeer(config), createLoopbackPeer(config)];
    peers.push(...pair);
    return pair;
  };

  afterEach(async () => {
    await Promise.all(peers.splice(0).map((pc) => pc.close()));
  });

  test.each([
    { mode: "既定の設定", config: {} },
    {
      mode: "transport が複数",
      config: { bundlePolicy: "disable" } as const,
    },
  ])(
    "($mode) 7章: answer のない offer は候補収集を終えても new のまま、answer が届くと checking → connected と進みデータが届く",
    async ({ config }) => {
      // Arrange: audio と DataChannel を offer する側と、まだ応答しない相手
      const [offerer, answerer] = createPair(config);
      const records = [offerer, answerer].map(recordIceConnectionStates);
      const candidates = recordLocalCandidates(offerer);
      const messages = recordChannelMessages(answerer);
      offerer.addTransceiver("audio");
      const channel = offerer.createDataChannel("acceptance");

      // Act: offer を適用し、answer のないまま候補収集を終える
      await offerer.setLocalDescription(await offerer.createOffer());
      await vi.waitFor(
        () => expect(offerer.iceGatheringState).toBe("complete"),
        { timeout: 3000 },
      );

      // Assert: 収集の完了は通知されるが、接続状態は一度も動かない
      expect(candidates.ended).toBe(true);
      expect(offerer.iceConnectionState).toBe("new");
      expect(records[0].states).toEqual([]);

      // Act: 相手の answer を適用し、DataChannel が開いたら送る
      await answerer.setRemoteDescription(offerer.localDescription!);
      await answerer.setLocalDescription(await answerer.createAnswer());
      await offerer.setRemoteDescription(answerer.localDescription!);
      await vi.waitFor(() => expect(channel.readyState).toBe("open"), {
        timeout: 3000,
      });
      channel.send("hello");

      // Assert: 両側とも completed を挟まず、選択済みペアを得てから connected になり、データが届く
      const connected = { states: ["checking", "connected"], withoutPair: [] };
      await vi.waitFor(() => expect(records).toEqual([connected, connected]), {
        timeout: 3000,
      });
      await vi.waitFor(() => expect(messages).toEqual(["hello"]), {
        timeout: 3000,
      });
    },
  );

  test("(初回の glare) 6章: 収集を終えた offer を取り下げても、収集の完了が改めて通知され、接続してデータが届く", async () => {
    // Arrange: 収集の完了 (null の候補通知) を待って SDP を送るアプリ同士が、同時に offer する
    const [polite, impolite] = createPair();
    const messages = recordChannelMessages(polite);
    polite.createDataChannel("polite");
    const channel = impolite.createDataChannel("impolite");
    const offers = [polite, impolite].map(sendOnGatheringEnd);
    for (const pc of [polite, impolite]) {
      await pc.setLocalDescription(await pc.createOffer());
    }
    const [, impoliteOffer] = await Promise.all(offers);

    // Act: polite 側が自分の offer を取り下げ、収集の完了を待って answer を送る
    const answer = sendOnGatheringEnd(polite);
    await polite.setRemoteDescription(impoliteOffer);
    await polite.setLocalDescription(await polite.createAnswer());
    await impolite.setRemoteDescription(await answer);
    await vi.waitFor(() => expect(channel.readyState).toBe("open"), {
      timeout: 3000,
    });
    channel.send("hello");

    // Assert: 両側が connected になり、データが届く
    await vi.waitFor(() => expect(messages).toEqual(["hello"]), {
      timeout: 3000,
    });
    expect(polite.iceConnectionState).toBe("connected");
    expect(impolite.iceConnectionState).toBe("connected");
  });

  test("(一部を拒否する answer) 7章: 収集だけした transport は new のまま残り、接続した側の connected を妨げない", async () => {
    // Arrange: audio と DataChannel を別々の transport で offer し、相手は DataChannel を拒否する
    const [offerer, answerer] = createPair({ bundlePolicy: "disable" });
    const records = [offerer, answerer].map(recordIceConnectionStates);
    offerer.addTransceiver("audio");
    offerer.createDataChannel("rejected");
    await offerer.setLocalDescription(await offerer.createOffer());
    await answerer.setRemoteDescription(offerer.localDescription!);
    const { sdp } = await answerer.createAnswer();

    // Act: DataChannel を拒否する answer を適用する
    await answerer.setLocalDescription({
      type: "answer",
      sdp: withoutBundle(rejectApplicationSection(sdp)),
    });
    await offerer.setRemoteDescription(answerer.localDescription!);

    // Assert: 拒否された transport を待たず、両側とも checking → connected になる
    await vi.waitFor(
      () => {
        expect(records.map(({ states }) => states)).toEqual([
          ["checking", "connected"],
          ["checking", "connected"],
        ]);
        expect(offerer.connectionState).toBe("connected");
      },
      { timeout: 3000 },
    );
  });
});
