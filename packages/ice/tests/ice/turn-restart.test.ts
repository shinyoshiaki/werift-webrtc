import { Candidate } from "../../src/candidate";
import type { Connection } from "../../src/ice";
import { CandidatePairState } from "../../src/iceBase";
import type { Protocol } from "../../src/types/model";
import { getHostAddresses } from "../../src/utils";
import {
  closeSocketForRequests,
  createConnectedRelayOnlyPair,
  createHeldUdpProxy,
  createLocalStunServer,
  createLocalTurnServer,
  createScriptedCheckHarness,
  createTestConnection,
  deliverLocalCandidates,
  exchangeIceCredentials,
  expectDataFlows,
  localRelayCandidates,
  localTurnOptions,
  proxiedTurnOptions,
  queueNominatingCheck,
  turnAllocations,
} from "../utils";

const turnRelays = (connection: Connection) =>
  (connection as unknown as { protocols: Protocol[] }).protocols.filter(
    (protocol) => protocol.localCandidate?.type === "relay",
  );

const localTurnHost = getHostAddresses(true, false)[0]!;

describe("TURN allocation across ICE restart", () => {
  test("restart replaces the TURN allocation so a dead one can recover", async () => {
    // Arrange: TURN 付きで一度 gather した connection を用意する
    const server = await createLocalTurnServer(localTurnHost);
    const connection = createTestConnection(true, localTurnOptions(server));
    try {
      await connection.gatherCandidates();
      const [previous] = turnAllocations(connection);
      const closePrevious = vi.spyOn(previous, "close");

      // Act: 設定を変えずに ICE restart して gather し直す
      await connection.restart();
      await connection.gatherCandidates();

      // Assert: 旧 allocation は閉じて外し、新しい allocation の relay 候補だけを新 generation で出す
      expect(closePrevious).toHaveBeenCalled();
      const allocations = turnAllocations(connection);
      expect(allocations).toHaveLength(1);
      expect(allocations[0]).not.toBe(previous);
      const relay = localRelayCandidates(connection);
      expect(relay).toHaveLength(1);
      expect(relay[0].ufrag).toBe(connection.localUsername);
    } finally {
      await connection.close();
      await server.close();
    }
  });

  test("restart after a TURN server change replaces the stale allocation", async () => {
    // Arrange: 旧 TURN server で gather 済みの connection と、新しい TURN server を用意する
    const oldServer = await createLocalTurnServer(localTurnHost);
    const newServer = await createLocalTurnServer(localTurnHost);
    const connection = createTestConnection(true, localTurnOptions(oldServer));
    try {
      await connection.gatherCandidates();
      const [stale] = turnAllocations(connection);
      const closeStale = vi.spyOn(stale, "close");

      // Act: 新しい TURN server を設定してから ICE restart し、gather し直す
      connection.setIceServers(localTurnOptions(newServer));
      await connection.restart();
      await connection.gatherCandidates();

      // Assert: 旧 allocation は閉じて外し、新しい server の allocation だけが relay candidate を出す
      expect(closeStale).toHaveBeenCalled();
      const allocations = turnAllocations(connection);
      expect(allocations).toHaveLength(1);
      expect(allocations[0]).not.toBe(stale);
      expect(allocations[0].turn.server).toEqual(newServer.address);
      expect(localRelayCandidates(connection)).toHaveLength(1);
    } finally {
      await connection.close();
      await oldServer.close();
      await newServer.close();
    }
  });

  test("restart after a TURN credential rotation allocates with the new credential", async () => {
    // Arrange: credential A / B の両方を受け付ける TURN server で、A を使って gather 済みの connection
    const server = await createLocalTurnServer(localTurnHost, {
      credentials: { "user-a": "pass-a", "user-b": "pass-b" },
    });
    const connection = createTestConnection(
      true,
      localTurnOptions(server, { username: "user-a", password: "pass-a" }),
    );
    try {
      await connection.gatherCandidates();
      const [stale] = turnAllocations(connection);
      const closeStale = vi.spyOn(stale, "close");
      const staleRelay = localRelayCandidates(connection)[0];
      const authenticatedBefore = server.authenticatedUsernames.length;

      // Act: credential B に差し替えてから ICE restart し、gather し直す
      connection.setIceServers(
        localTurnOptions(server, { username: "user-b", password: "pass-b" }),
      );
      await connection.restart();
      await connection.gatherCandidates();

      // Assert: restart 後の認証はすべて credential B で行われる
      const authenticatedAfter =
        server.authenticatedUsernames.slice(authenticatedBefore);
      expect(authenticatedAfter.length).toBeGreaterThan(0);
      expect(new Set(authenticatedAfter)).toEqual(new Set(["user-b"]));
      // Assert: credential A を使うのは、A の allocation を削除する Refresh だけ
      expect(server.deletionUsernames).toEqual(["user-a"]);
      // Assert: credential A の allocation は閉じられ、その relay 候補は新 generation に出ない
      expect(closeStale).toHaveBeenCalled();
      expect(turnAllocations(connection)).toHaveLength(1);
      expect(turnAllocations(connection)[0]).not.toBe(stale);
      const relay = localRelayCandidates(connection);
      expect(relay).toHaveLength(1);
      expect(relay[0].port).not.toBe(staleRelay.port);
      expect(relay[0].ufrag).toBe(connection.localUsername);
    } finally {
      await connection.close();
      await server.close();
    }
  });

  test("restart after TURN is replaced by STUN only advertises no relay candidate", async () => {
    // Arrange: TURN で gather 済みの connection と、置換先のローカル STUN server
    const turnServer = await createLocalTurnServer(localTurnHost);
    const stunServer = await createLocalStunServer(localTurnHost);
    const connection = createTestConnection(true, {
      ...localTurnOptions(turnServer),
      forceTurn: false,
    });
    try {
      await connection.gatherCandidates();
      const [stale] = turnAllocations(connection);
      const closeStale = vi.spyOn(stale, "close");

      // Act: TURN を外して STUN のみにし、ICE restart して gather し直す
      connection.setIceServers({ stunServer: stunServer.address! });
      await connection.restart();
      await connection.gatherCandidates();

      // Assert: TURN の server / credential は消え、STUN server が更新される
      expect(connection.turnServer).toBeUndefined();
      expect(connection.options.turnUsername).toBeUndefined();
      expect(connection.options.turnPassword).toBeUndefined();
      expect(connection.stunServer).toEqual(stunServer.address);
      // Assert: 旧 allocation は閉じられ、新 generation に relay 候補は出ない
      expect(closeStale).toHaveBeenCalled();
      expect(turnAllocations(connection)).toHaveLength(0);
      expect(localRelayCandidates(connection)).toHaveLength(0);
      expect(
        connection.localCandidates.some(
          (candidate) => candidate.type === "host",
        ),
      ).toBe(true);
    } finally {
      await connection.close();
      await turnServer.close();
      await stunServer.close();
    }
  });

  test("a relay-only restart whose new allocation completes after the peer's end-of-candidates nominates and carries data", async () => {
    // Arrange: relay-only で接続済みの pair。b の TURN 通信は proxy で止められる。
    const { a, b, proxy, close } = await createConnectedRelayOnlyPair();
    try {
      // Act: 両側を restart する。a は新しい allocation を済ませ、b の allocation は保留する。
      proxy.hold();
      await Promise.all([a.restart(), b.restart()]);
      await a.gatherCandidates();
      const gathering = b.gatherCandidates();
      exchangeIceCredentials(a, b);
      // Act: a の候補と end-of-candidates が、b のローカル候補より先に b へ届く。
      await deliverLocalCandidates(a, b, { endOfCandidates: true });
      b.onIceCandidate.subscribe((candidate) => {
        void a.addRemoteCandidate(Candidate.fromSdp(candidate.toSdp()));
      });
      const connecting = Promise.all([a.connect(), b.connect()]);
      // Act: 接続確認が始まってから b の allocation を完了させる。
      await new Promise((resolve) => setTimeout(resolve, 200));
      proxy.release();
      await gathering;
      await a.addRemoteCandidate(undefined);
      await connecting;

      // Assert: 両側が新 generation の relay pair を nominate する。
      for (const connection of [a, b]) {
        expect(connection.nominated?.localCandidate.type).toBe("relay");
        expect(connection.nominated?.localCandidate.ufrag).toBe(
          connection.localUsername,
        );
      }
      // Assert: relay 経由で双方向にデータが届く。
      const received = { ab: false, ba: false };
      a.onData.subscribe((data) => {
        if (data.toString() === "ba") received.ba = true;
      });
      b.onData.subscribe((data) => {
        if (data.toString() === "ab") received.ab = true;
      });
      for (let i = 0; i < 50 && !(received.ab && received.ba); i++) {
        await Promise.all([
          a.send(Buffer.from("ab")),
          b.send(Buffer.from("ba")),
        ]);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(received).toEqual({ ab: true, ba: true });
    } finally {
      await close();
    }
  }, 30000);

  test("a remote-only restart while the local generation gathers keeps that gathering and its relay candidate", async () => {
    // Arrange: TURN の allocation を proxy で保留したまま gather を始める。
    const server = await createLocalTurnServer(localTurnHost);
    const proxy = await createHeldUdpProxy(server.address!);
    const connection = createTestConnection(true, proxiedTurnOptions(proxy));
    try {
      const gathering = connection.gatherCandidates();
      connection.setRemoteParams({
        iceLite: false,
        usernameFragment: "pran",
        password: "pranswerpranswerpranswe",
      });

      // Act: 収集中に remote だけが資格情報を変える (pranswer と異なる final answer)。
      connection.restartRemote();
      connection.setRemoteParams({
        iceLite: false,
        usernameFragment: "fina",
        password: "finalanswerfinalanswerf",
      });
      proxy.release();
      await gathering;

      // Assert: local の収集は続き、relay 候補を出して完了する。
      expect(connection.localCandidatesEnd).toBe(true);
      expect(connection.localCandidates.map((c) => c.type)).toContain("relay");
    } finally {
      await connection.close();
      proxy.close();
      await server.close();
    }
  });

  test.each(["previous", "live"] as const)(
    "a nominating check of the %s generation that arrived on the replaced allocation starts no check there, and the restart connects",
    async (sender) => {
      // Arrange: relay-only で接続済みの pair を両側とも restart する。
      const { a, b, close } = await createConnectedRelayOnlyPair();
      try {
        const [replaced] = turnRelays(b);
        const previousUfrag = a.localUsername;
        await Promise.all([a.restart(), b.restart()]);
        await a.gatherCandidates();
        const relay = localRelayCandidates(a)[0]!;

        // Act: b が収集し直す前に、a の指名付き check が旧 allocation へ届く。
        const refused = closeSocketForRequests(replaced);
        queueNominatingCheck(b, {
          protocol: replaced,
          addr: [relay.host, relay.port],
          username: `${b.localUsername}:${
            sender === "live" ? a.localUsername : previousUfrag
          }`,
        });
        await b.gatherCandidates();
        exchangeIceCredentials(a, b);
        await deliverLocalCandidates(b, a, { endOfCandidates: true });
        // 今の世代の check なら、a の候補がなくても送信元から相手を学べる。
        if (sender === "previous") {
          await deliverLocalCandidates(a, b, { endOfCandidates: false });
        }
        await b.addRemoteCandidate(undefined);
        await Promise.all([a.connect(), b.connect()]);

        // Assert: 閉じた allocation では check せず、新しい allocation で接続する。
        expect(refused.total).toBe(0);
        expect(b.checkList.map((pair) => pair.protocol)).not.toContain(
          replaced,
        );
        expect(b.nominated?.protocol).toBe(turnRelays(b)[0]);
        await expectDataFlows(a, b, "after-restart");
      } finally {
        await close();
      }
    },
    30000,
  );

  test("a check on a socket that closed fails its nominated pair instead of starting again", async () => {
    // Arrange: 相手が指名した pair を controlled 側が check する直前に、ソケットだけが閉じる。
    const h = createScriptedCheckHarness({ reply: () => "success" });
    h.connection.iceControlling = false;
    const pair = h.addPair();
    pair.remoteNominated = true;
    const refused = closeSocketForRequests(h.protocol);

    // Act: check する。
    await h.check(pair).awaitable;
    await new Promise((resolve) => setImmediate(resolve));

    // Assert: 1 回で失敗し、同じソケットでやり直さない。
    expect(refused.total).toBe(1);
    expect(pair.state).toBe(CandidatePairState.FAILED);
    await h.connection.close();
  });

  test("toward an ICE-lite peer, a nomination on a socket that closed fails the pair and lets another be nominated", async () => {
    // Arrange: 通常の check は成功し、続く指名の前にソケットだけが閉じる。
    const h = createScriptedCheckHarness({
      remoteIsLite: true,
      reply: () => "success",
    });
    const pair = h.addPair();
    const refused = closeSocketForRequests(h.protocol, 1);

    // Act: check し、成功に続く指名まで進める。
    await h.check(pair).awaitable;

    // Assert: pair は失敗し、指名中のまま残らない。
    expect(refused.refused).toBe(1);
    expect(pair.state).toBe(CandidatePairState.FAILED);
    expect(h.nominating()).toBe(false);
    await h.connection.close();
  });
});
