import {
  createConnectedPair,
  createInterfaceBoundConnection,
  exchangeGeneration,
  inviteAccept,
  recordConnectionStates,
  restartGeneration,
} from "../utils";

// Invariant: gathering never moves `Connection.state`. Only the outcome of
// the connectivity checks does, so "connected" always has a selected pair.
describe("Connection.state while gathering", () => {
  test("gathering without a remote peer announces no state", async () => {
    // Arrange: 相手のいない connection
    const connection = createInterfaceBoundConnection(true, {
      udp4: "127.0.0.1",
    });
    const states = recordConnectionStates(connection);
    try {
      // Act: 候補収集を最後まで終える
      await connection.gatherCandidates();
      await connection.waitForLocalCandidatesEnd();

      // Assert: 収集の完了は localCandidatesEnd だけに表れ、state は動かない
      expect(connection.localCandidatesEnd).toBe(true);
      expect(connection.localCandidates.length).toBeGreaterThan(0);
      expect(states).toEqual([]);
      expect(connection.state).toBe("new");
    } finally {
      await connection.close();
    }
  });

  test("a connection after gathering announces only connected, with a selected pair", async () => {
    // Arrange: 双方が収集を終え、候補と認証情報を交換した connection
    const interfaces = { udp4: "127.0.0.1" };
    const a = createInterfaceBoundConnection(true, interfaces);
    const b = createInterfaceBoundConnection(false, interfaces);
    const states = [a, b].map(recordConnectionStates);
    const selectedAtConnected: boolean[] = [];
    for (const connection of [a, b]) {
      connection.stateChanged.subscribe((state) => {
        if (state === "connected") {
          selectedAtConnected.push(!!connection.nominated);
        }
      });
    }
    try {
      await inviteAccept(a, b);

      // Act: 接続する
      await Promise.all([a.connect(), b.connect()]);

      // Assert: 通知は connected だけで、その時点で選択済みペアがある
      expect(states).toEqual([["connected"], ["connected"]]);
      expect(selectedAtConnected).toEqual([true, true]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  test.each(["local", "remote"] as const)(
    "gathering after a %s restart announces no state until the new checks connect",
    async (end) => {
      // Arrange: 接続済みのペア
      const { a, b } = await createConnectedPair();
      const states = [a, b].map(recordConnectionStates);
      try {
        // Act: ICE restart して新しい世代の候補を収集する
        await restartGeneration(a, b, end);
        await Promise.all([
          a.waitForLocalCandidatesEnd(),
          b.waitForLocalCandidatesEnd(),
        ]);

        // Assert: 収集が終わっても new のままで、何も通知されない
        expect(states).toEqual([[], []]);
        expect([a.state, b.state]).toEqual(["new", "new"]);

        // Act: 新しい世代で接続し直す
        exchangeGeneration(a, b);
        await Promise.all([a.connect(), b.connect()]);

        // Assert: 新しい世代の通知も connected だけ
        expect(states).toEqual([["connected"], ["connected"]]);
        expect(a.nominated).toBeDefined();
        expect(b.nominated).toBeDefined();
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    },
  );
});
