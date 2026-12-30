import { vi } from "vitest";
import type { RTCPeerConnection } from "../../src";
import { RTCIceGatherer, type RTCIceTransport } from "../../src/transport/ice";
import { createRewrittenOffer } from "../negotiation/harness/negotiationTransactionUtils";
import { closedTransportOutcomes } from "../pbt/leak/leakProbe";
import {
  activeResourceCount,
  applyLocalOffer,
  clearIceServersOf,
  createHeldTurnServer,
  createSilentStunServer,
  createTricklePair,
  createTricklePeer,
  delay,
  exchangeTrickle,
  failBeforeAnnouncing,
  gatheringComplete,
  hasEndOfCandidates,
  holdGatheringStart,
  holdNewTransportsGatheringEnd,
  iceTransportOf,
  sdpCandidateLines,
  sdpCandidateTypes,
  sdpMediaSection,
  sdpUfrags,
  trickleTo,
  waitFor,
  waitLikeReadme,
} from "./iceGatheringCompletionUtils";

describe("iceGatheringCompletion", () => {
  describe("standard: setLocalDescription() does not wait for slow servers", () => {
    test("resolves before any candidate while the TURN allocation and STUN query hang", async () => {
      // Arrange: 応答しない STUN と、datagram を保留する TURN を持つ peer
      const turn = await createHeldTurnServer();
      const stun = await createSilentStunServer();
      const peer = createTricklePeer({
        iceServers: [{ urls: stun.url }, turn.iceServer],
        iceStunGatherTimeout: 3,
      });
      try {
        // Act: offer を適用する (TURN / STUN は保留中)
        const elapsed = await applyLocalOffer(peer);

        // Assert: server も host candidate も待たずに resolve し、candidate の無い SDP で gathering 中
        expect(elapsed).toBeLessThan(2500);
        expect(peer.pc.iceGatheringState).toBe("gathering");
        const sdp = peer.pc.localDescription!.sdp;
        expect(sdpCandidateTypes(sdp)).toEqual([]);
        expect(hasEndOfCandidates(sdp)).toBe(false);
        expect(peer.trickled).toEqual([]);

        // Act: TURN の保留を解き、gathering の完了を待つ
        turn.release();
        await gatheringComplete(peer.pc);

        // Assert: host と relay が resolve 後に trickle され、最後に null が 1 回だけ来る
        const types = peer.trickled.map(({ type }) => type);
        expect(types.filter((type) => type === null)).toHaveLength(1);
        expect(types.at(-1)).toBeNull();
        expect([...types].slice(0, -1).sort()).toEqual(["host", "relay"]);
        expect(peer.trickled.every(({ afterResolve }) => afterResolve)).toBe(
          true,
        );
        const relay = peer.trickled.find(({ type }) => type === "relay")!;
        expect(relay.afterResolve).toBe(true);
        expect(relay.sdpMid).toBe("0");
        expect(relay.sdpMLineIndex).toBe(0);
        expect(relay.usernameFragment).toBe(sdpUfrags(sdp)[0]);
        // STUN は応答しないので 701 が gathering の終了前に出る
        expect(peer.errors.map(({ errorCode }) => errorCode)).toEqual([701]);
      } finally {
        await peer.pc.close();
        await turn.close();
        await stun.close();
      }
    });

    test("trickled candidates are added to localDescription", async () => {
      // Arrange: TURN を保留した peer で offer を適用済み
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({ iceServers: [turn.iceServer] });
      try {
        // host / relay の icecandidate を受けた時点の localDescription を記録する
        let afterHost = "";
        let afterRelay = "";
        peer.pc.onIceCandidate.subscribe((candidate) => {
          if (candidate?.candidate.includes(" typ host")) {
            afterHost = peer.pc.localDescription!.sdp;
          }
          if (candidate?.candidate.includes(" typ relay")) {
            afterRelay = peer.pc.localDescription!.sdp;
          }
        });
        await applyLocalOffer(peer);
        const before = peer.pc.localDescription!.sdp;
        await waitFor(() => afterHost !== "", "no host candidate trickled");

        // Act: relay を届かせ、gathering を完了させる
        turn.release();
        await gatheringComplete(peer.pc);
        const after = peer.pc.localDescription!.sdp;

        // Assert: host / relay は通知と同時に pending local description へ入り、end-of-candidates は最後に付く
        expect(sdpCandidateTypes(before)).toEqual([]);
        expect(sdpCandidateTypes(afterHost)).toEqual(["host"]);
        expect(sdpCandidateTypes(afterRelay).sort()).toEqual(["host", "relay"]);
        expect(hasEndOfCandidates(afterRelay)).toBe(false);
        expect(peer.pc.pendingLocalDescription!.sdp).toBe(after);
        expect(sdpCandidateTypes(after).sort()).toEqual(["host", "relay"]);
        expect(hasEndOfCandidates(after)).toBe(true);
        // 資格情報 / fingerprint / m-line は resolve 時点から変わらない
        const stable = (sdp: string) =>
          sdp
            .split("\r\n")
            .filter(
              (line) =>
                line.startsWith("a=ice-") ||
                line.startsWith("a=fingerprint") ||
                line.startsWith("a=setup") ||
                line.startsWith("m=") ||
                line.startsWith("a=mid") ||
                line.startsWith("a=group"),
            );
        expect(stable(after)).toEqual(stable(before));
        // 通知された候補はすべて SDP に入っている
        const lines = sdpCandidateLines(after);
        for (const { candidate } of peer.trickled.filter(({ type }) => type)) {
          expect(lines).toContain(`a=${candidate}`);
        }
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("without servers the host candidate and end-of-candidates follow the resolve", async () => {
      // Arrange: server の無い standard peer
      const peer = createTricklePeer();
      try {
        // Act: offer を適用する
        await applyLocalOffer(peer);

        // Assert: resolve 時点では gathering 中で、candidate はまだ無い (W3C)
        expect(peer.pc.iceGatheringState).toBe("gathering");
        expect(sdpCandidateTypes(peer.pc.localDescription!.sdp)).toEqual([]);
        expect(peer.trickled).toEqual([]);

        // Act: gathering の完了を待つ
        await gatheringComplete(peer.pc);

        // Assert: host と null が resolve 後に来て、SDP も完全になる
        expect(peer.trickled.map(({ type }) => type)).toEqual(["host", null]);
        expect(peer.trickled.every(({ afterResolve }) => afterResolve)).toBe(
          true,
        );
        expect(hasEndOfCandidates(peer.pc.localDescription!.sdp)).toBe(true);
      } finally {
        await peer.pc.close();
      }
    });

    test("relay-only policy: resolves with no candidate", async () => {
      // Arrange: relay だけを集める peer と保留した TURN
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        iceTransportPolicy: "relay",
      });
      try {
        // Act: offer を適用する
        await applyLocalOffer(peer);

        // Assert: host が無いので candidate 0 個、gathering 中
        expect(sdpCandidateTypes(peer.pc.localDescription!.sdp)).toEqual([]);
        expect(peer.pc.iceGatheringState).toBe("gathering");

        // Act: TURN を通す
        turn.release();
        await gatheringComplete(peer.pc);

        // Assert: relay と null が resolve 後に来る
        expect(peer.trickled.map(({ type }) => type)).toEqual(["relay", null]);
        expect(peer.trickled.every(({ afterResolve }) => afterResolve)).toBe(
          true,
        );
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });
  });

  describe("blocking (default) keeps the historical wait", () => {
    test.each([
      ["default", {}],
      ["explicit blocking", { iceGatheringCompletion: "blocking" as const }],
    ])("%s: the description is complete when it resolves", async (_, mode) => {
      // Arrange: 300 ms 後に保留を解く TURN を持つ peer
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        iceGatheringCompletion: undefined,
        ...mode,
      });
      try {
        const releasing = delay(300).then(() => turn.release());

        // Act: offer を適用する
        const elapsed = await applyLocalOffer(peer);
        await releasing;

        // Assert: TURN を待って resolve し、全候補と end-of-candidates を含み、候補はすべて resolve 前に出ている
        expect(elapsed).toBeGreaterThanOrEqual(250);
        const sdp = peer.pc.localDescription!.sdp;
        expect(sdpCandidateTypes(sdp).sort()).toEqual(["host", "relay"]);
        expect(hasEndOfCandidates(sdp)).toBe(true);
        expect(peer.pc.iceGatheringState).toBe("complete");
        expect(peer.trickled.map(({ type }) => type)).toEqual([
          "host",
          "relay",
          null,
        ]);
        expect(peer.trickled.some(({ afterResolve }) => afterResolve)).toBe(
          false,
        );
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });
  });

  describe("setConfiguration()", () => {
    test("a change applies from the next setLocalDescription()", async () => {
      // Arrange: blocking で始め、保留した TURN を持つ peer
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        iceGatheringCompletion: "blocking",
      });
      try {
        // Act: standard に切り替えてから offer を適用する
        peer.pc.setConfiguration({ iceGatheringCompletion: "standard" });
        await applyLocalOffer(peer);

        // Assert: 新しいモードで server を待たずに resolve する
        expect(peer.pc.iceGatheringState).toBe("gathering");
        expect(peer.pc.getConfiguration().iceGatheringCompletion).toBe(
          "standard",
        );
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("a change during setLocalDescription() does not affect it", async () => {
      // Arrange: standard の peer と保留した TURN
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({ iceServers: [turn.iceServer] });
      try {
        peer.pc.addTransceiver("audio");
        const applying = peer.pc.setLocalDescription(
          await peer.pc.createOffer(),
        );

        // Act: 呼び出しの後、適用が終わる前に blocking へ戻す
        peer.pc.setConfiguration({ iceGatheringCompletion: "blocking" });
        await applying;

        // Assert: 呼び出し開始時の standard のまま TURN を待たずに resolve した
        expect(peer.pc.iceGatheringState).toBe("gathering");
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("a change queued behind a pending setLocalDescription() does not affect the queued call", async () => {
      // Arrange: standard の peer、保留した TURN、先行 SLD
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({ iceServers: [turn.iceServer] });
      try {
        peer.pc.addTransceiver("audio");
        const first = peer.pc.setLocalDescription(await peer.pc.createOffer());
        let secondSettled = false;
        // 2 回目は standard のまま呼び出し開始 (先行操作の後ろで待つ)
        const second = peer.pc.setLocalDescription().then(() => {
          secondSettled = true;
        });

        // Act: 2 回目の呼び出し後、その実行前に blocking へ変更する
        peer.pc.setConfiguration({ iceGatheringCompletion: "blocking" });
        await first;
        await second;

        // Assert: 2 回目は呼び出し時の standard のまま、TURN (保留中) を待たずに resolve した
        expect(secondSettled).toBe(true);
        expect(peer.pc.iceGatheringState).toBe("gathering");
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("blocking after a standard setLocalDescription() waits for the gathering still running", async () => {
      // Arrange: standard の offer を適用済みで、TURN だけ保留中の peer
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({ iceServers: [turn.iceServer] });
      try {
        await applyLocalOffer(peer);
        expect(peer.pc.iceGatheringState).toBe("gathering");

        // Act: blocking に変更して次の offer を適用する (TURN は保留のまま)
        peer.pc.setConfiguration({ iceGatheringCompletion: "blocking" });
        let settled = false;
        const next = peer.pc.setLocalDescription().then(() => {
          settled = true;
        });
        await delay(300);

        // Assert: 進行中の収集 (TURN) が終わるまで resolve しない
        expect(settled).toBe(false);

        // Act: TURN を通す
        turn.release();
        await next;

        // Assert: relay を含んだ状態で resolve し、blocking の localDescription に relay が載る
        expect(sdpCandidateTypes(peer.pc.localDescription!.sdp).sort()).toEqual(
          ["host", "relay"],
        );
        expect(peer.pc.iceGatheringState).toBe("complete");
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });
  });

  describe("compatibility preset", () => {
    test("compatibility: standard sets standard unless iceGatheringCompletion is given", async () => {
      // Arrange: preset だけの peer、preset と blocking を明示した peer、何も指定しない peer
      const preset = createTricklePeer({
        compatibility: "standard",
        iceGatheringCompletion: undefined,
      });
      const explicit = createTricklePeer({
        compatibility: "standard",
        iceGatheringCompletion: "blocking",
      });
      const plain = createTricklePeer({ iceGatheringCompletion: undefined });
      try {
        // Act: それぞれの設定値を読む
        const modes = [preset, explicit, plain].map(
          ({ pc }) => pc.getConfiguration().iceGatheringCompletion,
        );

        // Assert: preset は standard、明示した値は preset より優先、既定は blocking
        expect(modes).toEqual(["standard", "blocking", "blocking"]);

        // Act: preset の peer で offer を適用する
        await applyLocalOffer(preset);

        // Assert: candidate を待たずに resolve している
        expect(preset.trickled).toEqual([]);
        expect(sdpCandidateTypes(preset.pc.localDescription!.sdp)).toEqual([]);

        // Act: setConfiguration() で blocking に変える (preset でも変更できる)
        preset.pc.setConfiguration({ iceGatheringCompletion: "blocking" });

        // Assert: 変更が反映される
        expect(preset.pc.getConfiguration().iceGatheringCompletion).toBe(
          "blocking",
        );
      } finally {
        await Promise.all(
          [preset, explicit, plain].map(({ pc }) => pc.close()),
        );
      }
    });
  });

  describe("operations chain", () => {
    test("the next operations do not wait for the gathering that trickles", async () => {
      // Arrange: offerer だけが保留した TURN を使う peer の組
      const pair = await createTricklePair();
      try {
        // Act: offer / answer を交換し、続けて addIceCandidate と次の createOffer を行う (TURN は保留のまま)
        await exchangeTrickle(pair);
        await waitFor(
          () => pair.answerer.trickled.some(({ type }) => type === "host"),
          "the answerer trickled no host candidate",
        );
        await pair.offerer.pc.addIceCandidate(
          pair.answerer.trickled.find(({ type }) => type === "host")!,
        );
        const next = await pair.offerer.pc.createOffer();

        // Assert: どれも TURN を待たずに完了し、offerer は gathering 中のまま stable になった
        expect(pair.offerer.pc.signalingState).toBe("stable");
        expect(pair.offerer.pc.iceGatheringState).toBe("gathering");
        expect(next.sdp).toContain("a=ice-ufrag:");

        // Act: TURN を通して gathering を完了させる
        pair.turn.release();
        await gatheringComplete(pair.offerer.pc);

        // Assert: 同じ候補は二度通知されず、current local description にも重複が無い
        const candidates = pair.offerer.trickled
          .filter(({ type }) => type)
          .map(({ candidate }) => candidate);
        expect(new Set(candidates).size).toBe(candidates.length);
        const lines = sdpCandidateLines(
          pair.offerer.pc.currentLocalDescription!.sdp,
        );
        expect(new Set(lines).size).toBe(lines.length);
        expect(sdpCandidateTypes(lines.join("\r\n")).sort()).toEqual([
          "host",
          "relay",
        ]);
        expect(
          pair.offerer.trickled.filter(({ type }) => type === null),
        ).toHaveLength(1);
      } finally {
        await pair.close();
      }
    });
  });

  describe("renegotiation", () => {
    test("a new BUNDLE owner transport trickles", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの組 (offerer だけが TURN を使う)
      const pair = await createTricklePair();
      const { offerer } = pair;
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        pair.turn.release();
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        // 次の allocation (分かれた transport の分) を保留する
        pair.turn.proxy.hold();
        const split = await createRewrittenOffer(offerer.pc, (sdp) =>
          sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
        );
        const before = offerer.trickled.length;

        // Act: MID 1 を BUNDLE から外した offer を適用する
        await offerer.pc.setLocalDescription(split);
        const atResolve = offerer.trickled.slice(before);
        const sdpAtResolve = offerer.pc.localDescription!.sdp;

        // Assert: 新しい transport の candidate は resolve 前に出ず (gathering 中に出た host は
        // 告知の時に出る)、null はまだ出ない
        expect(
          atResolve.every(
            ({ type, sdpMid }) => type === "host" && sdpMid === "1",
          ),
        ).toBe(true);
        const mid1 = sdpMediaSection(sdpAtResolve, "1");
        expect(sdpCandidateTypes(mid1).every((type) => type === "host")).toBe(
          true,
        );
        expect(hasEndOfCandidates(mid1)).toBe(false);

        // Act: 保留した allocation を通す
        pair.turn.release();
        await waitFor(
          () =>
            offerer.trickled.slice(before).some(({ type }) => type === null),
          "the new transport did not end its candidates",
        );

        // Assert: relay と null が MID 1 について 1 回ずつ後から出て、SDP にも入る
        expect(
          offerer.trickled
            .slice(before)
            .map(({ type, sdpMid }) => [type, sdpMid]),
        ).toEqual([
          ["host", "1"],
          ["relay", "1"],
          [null, undefined],
        ]);
        const mid1After = sdpMediaSection(
          offerer.pc.localDescription!.sdp,
          "1",
        );
        expect(sdpCandidateTypes(mid1After).sort()).toEqual(["host", "relay"]);
        expect(hasEndOfCandidates(mid1After)).toBe(true);
      } finally {
        await pair.close();
      }
    });
  });

  describe("connectivity over a relay trickled after the description", () => {
    test.each([["offerer"], ["answerer"]] as const)(
      "relay-only %s: connects once its relay candidate trickles",
      async (heldSide) => {
        // Arrange: held side は relay だけを使い、TURN を保留する
        const pair = await createTricklePair({
          heldSide,
          [heldSide]: { iceTransportPolicy: "relay" },
        });
        try {
          // Act: 候補の無い description で交換し、その後に TURN を通す
          await exchangeTrickle(pair);
          expect(sdpCandidateTypes(pair.held.pc.localDescription!.sdp)).toEqual(
            [],
          );
          pair.turn.release();

          // Assert: resolve 後に trickle した relay だけで両者が接続する
          await waitFor(
            () =>
              pair.offerer.pc.connectionState === "connected" &&
              pair.answerer.pc.connectionState === "connected",
            "peers did not connect over the trickled relay",
          );
          const relay = pair.held.trickled.find(
            ({ type }) => type === "relay",
          )!;
          expect(relay.afterResolve).toBe(true);
        } finally {
          await pair.close();
        }
      },
    );
  });

  describe("errors", () => {
    test("a validation error still rejects", async () => {
      // Arrange: standard の peer と、自分で作っていない offer
      const peer = createTricklePeer();
      const other = createTricklePeer();
      try {
        other.pc.addTransceiver("audio");
        const foreign = await other.pc.createOffer();

        // Act / Assert: 適用は InvalidModificationError で reject される
        await expect(peer.pc.setLocalDescription(foreign)).rejects.toThrow(
          expect.objectContaining({ name: "InvalidModificationError" }),
        );
        expect(peer.pc.signalingState).toBe("stable");
      } finally {
        await Promise.all([peer.pc.close(), other.pc.close()]);
      }
    });

    test("a TURN authentication failure is an icecandidateerror, not a rejection", async () => {
      // Arrange: 誤った資格情報で TURN を使う standard peer
      const turn = await createHeldTurnServer();
      turn.release();
      const peer = createTricklePeer({
        iceServers: [{ ...turn.iceServer, credential: "wrong" }],
      });
      try {
        // Act: offer を適用し、gathering の完了を待つ
        await applyLocalOffer(peer);
        await gatheringComplete(peer.pc);

        // Assert: TURN の 4xx が icecandidateerror で届き、gathering は完了する
        expect(peer.errors.length).toBeGreaterThan(0);
        expect(peer.errors[0].errorCode).toBeGreaterThanOrEqual(400);
        expect(peer.trickled.at(-1)!.type).toBeNull();
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("a TURN server whose name does not resolve does not hold the description", async () => {
      // Arrange: 解決できない名前の TURN を使う standard peer
      const peer = createTricklePeer({
        iceServers: [
          {
            urls: "turn:werift-unresolvable.invalid:3478?transport=udp",
            username: "user",
            credential: "pass",
          },
        ],
      });
      try {
        // Act: offer を適用し、gathering の完了を待つ
        const elapsed = await applyLocalOffer(peer);
        await gatheringComplete(peer.pc);

        // Assert: 名前解決 (上限あり) 以外は待たず、失敗は gathering の event として届く
        expect(elapsed).toBeLessThan(2500);
        expect(sdpCandidateTypes(peer.pc.localDescription!.sdp)).toEqual([
          "host",
        ]);
        expect(peer.errors.map(({ errorCode }) => errorCode)).toContain(701);
      } finally {
        await peer.pc.close();
      }
    });

    test("a failing ICE agent reports gathering-failed and setLocalDescription() resolves", async () => {
      // Arrange: gatherCandidates が失敗する agent を持つ standard peer
      const peer = createTricklePeer();
      peer.pc.addTransceiver("audio");
      const connection = iceTransportOf(peer.pc).connection;
      vi.spyOn(connection, "gatherCandidates").mockRejectedValue(
        new Error("boom"),
      );
      try {
        // Act: offer を適用する
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        await gatheringComplete(peer.pc);

        // Assert: reject せず gathering-failed が届き、gathering は完了扱いになる
        expect(peer.gatheringErrors).toContain("gathering-failed");
        expect(peer.trickled.at(-1)!.type).toBeNull();
      } finally {
        await peer.pc.close();
      }
    });
  });

  /**
   * {close, rollback, ICE restart} × {before the host candidates, waiting
   * for TURN} × {offerer, answerer}: the side that waits for TURN still
   * gathers ("standard") when the action happens.
   */
  describe("lifecycle matrix", () => {
    type Action = "close" | "rollback" | "restart";
    type Phase = "beforeHost" | "turnWait";
    type Side = "offerer" | "answerer";
    const cases: [Action, Phase, Side][] = [];
    for (const action of ["close", "rollback", "restart"] as const) {
      for (const phase of ["beforeHost", "turnWait"] as const) {
        for (const side of ["offerer", "answerer"] as const) {
          cases.push([action, phase, side]);
        }
      }
    }

    test.each(cases)("%s %s on the %s", async (action, phase, side) => {
      // Arrange: side だけが保留した TURN を使う peer の組 (UDP socket 数の基準を先に取る)
      const pair = await createTricklePair({ heldSide: side });
      const socketsBefore = activeResourceCount("UDPWrap");
      const { offerer, answerer, held } = pair;
      const other = side === "offerer" ? answerer : offerer;
      try {
        offerer.pc.createDataChannel("matrix");
        if (side === "answerer") {
          await offerer.pc.setLocalDescription(await offerer.pc.createOffer());
          await answerer.pc.setRemoteDescription(offerer.pc.localDescription!);
        }
        const releaseHost =
          phase === "beforeHost"
            ? holdGatheringStart(iceTransportOf(held.pc))
            : () => {};
        const local =
          side === "offerer"
            ? offerer.pc.createOffer()
            : answerer.pc.createAnswer();
        const applying = held.pc.setLocalDescription(await local);
        const applied = applying.then(() => held.markResolved());
        // close で reject されうる。結果は Assert で確かめる
        applied.catch(() => {});
        if (phase === "turnWait") await applied;
        const firstUfrag = iceTransportOf(held.pc).connection.localUsername;
        // 相手側へ description を渡す (適用が終わってから。offer を取り消す場合は渡さない)
        const signals = !(action === "rollback" && side === "offerer");
        const signalled = applied.then(async () => {
          if (!signals) return;
          if (side === "offerer") {
            await answerer.pc.setRemoteDescription(
              offerer.pc.localDescription!,
            );
            await answerer.pc.setLocalDescription(
              await answerer.pc.createAnswer(),
            );
            await offerer.pc.setRemoteDescription(
              answerer.pc.localDescription!,
            );
          } else {
            await offerer.pc.setRemoteDescription(
              answerer.pc.localDescription!,
            );
          }
        });
        signalled.catch(() => {});

        // Act: phase の時点で action を行う
        let afterAction = 0;
        let acting: Promise<unknown>;
        if (action === "close") {
          acting = held.pc.close();
          await acting;
          afterAction = held.trickled.length;
          releaseHost();
        } else if (action === "rollback") {
          acting = (async () => {
            if (side === "offerer") {
              // 初回 offer を取り消す (適用待ちの後ろに並ぶ)
              await held.pc.setLocalDescription({ type: "rollback" });
            } else {
              // answer の gathering 中に自分の offer を出して取り消す
              await applied;
              await held.pc.setLocalDescription(await held.pc.createOffer());
              await held.pc.setLocalDescription({ type: "rollback" });
            }
            afterAction = held.trickled.length;
          })();
          await delay(50);
          releaseHost();
          await acting;
        } else {
          acting = (async () => {
            await signalled;
            // offerer が restart offer を出し、answer まで交換する
            offerer.pc.restartIce();
            await offerer.pc.setLocalDescription(
              await offerer.pc.createOffer(),
            );
            await answerer.pc.setRemoteDescription(
              offerer.pc.localDescription!,
            );
            await answerer.pc.setLocalDescription(
              await answerer.pc.createAnswer(),
            );
            await offerer.pc.setRemoteDescription(
              answerer.pc.localDescription!,
            );
            afterAction = held.trickled.length;
          })();
          await delay(50);
          releaseHost();
          await acting;
        }
        // 保留した TURN を通し、残りの gathering を終わらせる
        pair.turn.release();
        const settled = await Promise.allSettled([applying, signalled]);
        // 取り消した初回 offer の gathering は transport ごと破棄され、完了を待つものがない
        const discarded = action === "rollback" && side === "offerer";
        if (action !== "close" && !discarded) await gatheringComplete(held.pc);
        await delay(100);

        // Assert: SLD の Promise は settle し、action ごとの世代の約束を守る
        if (action === "close") {
          // close() に追い越された適用は InvalidStateError で reject される (beforeHost)
          if (phase === "beforeHost") {
            expect(settled[0].status).toBe("rejected");
          }
        } else {
          expect(settled.map(({ status }) => status)).toEqual([
            "fulfilled",
            "fulfilled",
          ]);
        }
        const later = held.trickled.slice(afterAction);
        if (action === "close") {
          expect(held.pc.connectionState).toBe("closed");
          expect(later).toEqual([]);
        } else if (action === "rollback" && side === "offerer") {
          // 取り消した offer の候補 / null は出ない
          expect(later).toEqual([]);
          expect(held.pc.localDescription).toBeNull();
          // 次の offer が候補を集め直せるよう、未収集の transport に替わっている
          expect(iceTransportOf(held.pc).gatheringState).toBe("new");
        } else if (action === "rollback") {
          // answer の世代はそのまま続き、host / relay / null が 1 回ずつ出る
          // (host は resolve 後に trickle するので取り消しの前後どちらにも来うる)
          expect(held.trickled.map(({ type }) => type)).toEqual([
            "host",
            "relay",
            null,
          ]);
          expect(later.map(({ type }) => type).slice(-2)).toEqual([
            "relay",
            null,
          ]);
          expect(
            later.every(({ usernameFragment, type }) =>
              type === null ? true : usernameFragment === firstUfrag,
            ),
          ).toBe(true);
          const sdp = held.pc.currentLocalDescription!.sdp;
          expect(sdpCandidateTypes(sdp).sort()).toEqual(["host", "relay"]);
          expect(hasEndOfCandidates(sdp)).toBe(true);
        } else {
          // restart 後は新しい世代の候補だけが出て、新しい description に古い候補は混ざらない
          const sdp = held.pc.currentLocalDescription!.sdp;
          const ufrag = sdpUfrags(sdp)[0];
          expect(ufrag).not.toBe(firstUfrag);
          expect(
            later
              .filter(({ type }) => type !== null)
              .every(({ usernameFragment }) => usernameFragment === ufrag),
          ).toBe(true);
          expect(
            later.filter(({ type }) => type === null).length,
          ).toBeLessThanOrEqual(1);
          expect(
            sdpCandidateTypes(sdp).filter((t) => t === "relay").length,
          ).toBeLessThanOrEqual(1);
          for (const line of sdpCandidateLines(sdp)) {
            expect(line).not.toContain(`ufrag ${firstUfrag}`);
          }
        }
        // 701 は出ない (server は保留しただけ)
        expect(held.errors).toEqual([]);
        expect(other.pc.signalingState).not.toBe("closed");

        // Act: 両 peer を閉じる
        await Promise.allSettled([offerer.pc.close(), answerer.pc.close()]);
        await delay(100);

        // Assert: TURN allocation / socket は残らない
        expect(activeResourceCount("UDPWrap")).toBeLessThanOrEqual(
          socketsBefore,
        );
      } finally {
        await pair.close();
      }
    });
  });

  describe("end-of-candidates of several transports", () => {
    /** The ICE transports of `pc`. */
    const transportsOf = (pc: RTCPeerConnection) =>
      (
        pc as unknown as {
          secureManager: { iceTransports: RTCIceTransport[] };
        }
      ).secureManager.iceTransports;

    test("with two transports end-of-candidates comes once, after the last candidate", async () => {
      // Arrange: BUNDLE しない (max-compat) 2 つの audio と、保留した TURN を持つ standard の peer
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        bundlePolicy: "max-compat",
      });
      const statesAtEnd: string[] = [];
      const endEvents: unknown[] = [];
      peer.pc.addEventListener("icecandidate", (event) => {
        if (!(event as { candidate?: unknown }).candidate) {
          statesAtEnd.push(peer.pc.iceGatheringState);
          endEvents.push(event);
        }
      });
      peer.pc.onicecandidate = (event) => {
        if (!event.candidate) endEvents.push(event);
      };
      try {
        peer.pc.addTransceiver("audio");
        peer.pc.addTransceiver("audio");
        const offer = await peer.pc.createOffer();

        // Act: offer を適用する (TURN は保留中)
        await peer.pc.setLocalDescription(offer);
        peer.markResolved();

        // Assert: transport が 2 つあり、end-of-candidates はまだ出ていない
        expect(transportsOf(peer.pc)).toHaveLength(2);
        expect(peer.trickled.filter(({ type }) => type === null)).toEqual([]);

        // Act: TURN を通し、gathering の完了を待つ
        turn.release();
        await gatheringComplete(peer.pc);
        await waitFor(
          () => peer.trickled.some(({ type }) => type === null),
          "no end-of-candidates",
        );
        await delay(50);

        // Assert: relay は MID ごとに出て、null は全部の後に 1 回だけ、集約状態が complete のときに出る
        const types = peer.trickled.map(({ type }) => type);
        expect(types.filter((type) => type === null)).toHaveLength(1);
        expect(types.at(-1)).toBeNull();
        expect(
          peer.trickled
            .filter(({ type }) => type === "relay")
            .map(({ sdpMid }) => sdpMid)
            .sort(),
        ).toEqual(["0", "1"]);
        expect(statesAtEnd).toEqual(["complete"]);
        // Assert: onicecandidate と icecandidate の両方に、type 付きの従来の形で届く
        expect(endEvents).toEqual([
          { type: "icecandidate", candidate: undefined },
          { type: "icecandidate", candidate: undefined },
        ]);
        // Assert: 両方の m-line に a=end-of-candidates が付く
        const sdp = peer.pc.localDescription!.sdp;
        expect(hasEndOfCandidates(sdpMediaSection(sdp, "0"))).toBe(true);
        expect(hasEndOfCandidates(sdpMediaSection(sdp, "1"))).toBe(true);
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("a blocking transport that ends first does not end the candidates of a standard gathering", async () => {
      // Arrange: max-compat の peer で、standard の offer により MID 0 の transport が保留 TURN を収集中。
      // blocking に切り替え、server を使わない (先に収集を終える) MID 1 の transport を追加した offer を作る
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        bundlePolicy: "max-compat",
      });
      try {
        await applyLocalOffer(peer);
        const [first] = transportsOf(peer.pc);
        expect(peer.pc.iceGatheringState).toBe("gathering");
        peer.pc.setConfiguration({ iceGatheringCompletion: "blocking" });
        peer.pc.addTransceiver("audio");
        const offer = await peer.pc.createOffer();
        const second = transportsOf(peer.pc).find(
          (transport) => transport !== first,
        )!;
        clearIceServersOf(second);

        // Act: blocking で offer を適用し、MID 1 の収集が終わるまで待つ (MID 0 の TURN は保留のまま)
        let settled = false;
        const applying = peer.pc.setLocalDescription(offer).then(() => {
          settled = true;
        });
        await waitFor(
          () => second.gatheringState === "complete",
          "the second transport did not end its gathering",
        );
        await delay(100);

        // Assert: MID 1 の host は出たが、MID 0 が収集中なので end-of-candidates はまだ出ない
        expect(
          peer.trickled.some(
            ({ type, sdpMid }) => type === "host" && sdpMid === "1",
          ),
        ).toBe(true);
        expect(peer.trickled.filter(({ type }) => type === null)).toEqual([]);
        expect(settled).toBe(false);

        // Act: TURN を通し、setLocalDescription と収集の完了を待つ
        turn.release();
        await applying;
        await gatheringComplete(peer.pc);
        await delay(50);

        // Assert: MID 0 の relay の後に、null が 1 回だけ最後に出る
        const types = peer.trickled.map(({ type }) => type);
        expect(types.filter((type) => type === null)).toHaveLength(1);
        expect(types.at(-1)).toBeNull();
        expect(
          peer.trickled.some(
            ({ type, sdpMid }) => type === "relay" && sdpMid === "0",
          ),
        ).toBe(true);
        // Assert: 両方の m-line に a=end-of-candidates が付く
        const sdp = peer.pc.localDescription!.sdp;
        expect(hasEndOfCandidates(sdpMediaSection(sdp, "0"))).toBe(true);
        expect(hasEndOfCandidates(sdpMediaSection(sdp, "1"))).toBe(true);
      } finally {
        await peer.pc.close();
        await turn.close();
      }
    });

    test("the 701s of the gathering come before its end-of-candidates", async () => {
      // Arrange: BUNDLE しない (max-compat) 2 つの audio と、応答しない STUN を持つ standard の peer
      const stun = await createSilentStunServer();
      const peer = createTricklePeer({
        iceServers: [{ urls: stun.url }],
        iceStunGatherTimeout: 1,
        bundlePolicy: "max-compat",
      });
      const order: [string, string][] = [];
      peer.pc.addEventListener("icecandidateerror", (event) => {
        order.push([
          `701 ${(event as { url?: string }).url}`,
          peer.pc.iceGatheringState,
        ]);
      });
      peer.pc.addEventListener("icecandidate", (event) => {
        if (!(event as { candidate?: unknown }).candidate) {
          order.push(["null", peer.pc.iceGatheringState]);
        }
      });
      try {
        peer.pc.addTransceiver("audio");
        peer.pc.addTransceiver("audio");

        // Act: offer を適用し、STUN の待ちが切れて gathering が完了するのを待つ
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        expect(transportsOf(peer.pc)).toHaveLength(2);
        await gatheringComplete(peer.pc);
        await waitFor(
          () => order.some(([name]) => name === "null"),
          "no end-of-candidates",
        );
        await delay(50);

        // Assert: その URL の 701 が 1 回だけ null より先に出て、701 の handler は gathering、
        // null の handler は complete を見る
        expect(order).toEqual([
          [`701 ${stun.url}`, "gathering"],
          ["null", "complete"],
        ]);
      } finally {
        await peer.pc.close();
        await stun.close();
      }
    });

    test("a new BUNDLE owner that gathers longer than the others ends the candidates once", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの、server を持たない standard の組。
      // 次の offer で新しくできる transport は、gathering の終了を保留する
      const pair = await createTricklePair({ offerer: { iceServers: [] } });
      const { offerer } = pair;
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        const hold = holdNewTransportsGatheringEnd(transportsOf(offerer.pc));
        // ICE restart で既存の transport も集め直し、MID 1 を BUNDLE から外す
        const split = await createRewrittenOffer(
          offerer.pc,
          (sdp) => sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
          { iceRestart: true },
        );
        const before = offerer.trickled.length;
        try {
          // Act: offer を適用し、既存の transport の gathering が終わるのを待つ
          await offerer.pc.setLocalDescription(split);
          await gatheringComplete(offerer.pc);
          await delay(100);

          // Assert: 新しい transport がまだ集めているので end-of-candidates は出ない
          const atAggregateEnd = offerer.trickled.slice(before);
          expect(atAggregateEnd.filter(({ type }) => type === null)).toEqual(
            [],
          );
          expect(atAggregateEnd.map(({ sdpMid }) => sdpMid).sort()).toContain(
            "1",
          );

          // Act: 新しい transport の gathering を終わらせる
          hold.release();
          await waitFor(
            () =>
              offerer.trickled.slice(before).some(({ type }) => type === null),
            "no end-of-candidates",
          );
          await delay(50);

          // Assert: null は全部の後に 1 回だけ出る
          const types = offerer.trickled.slice(before).map(({ type }) => type);
          expect(types.filter((type) => type === null)).toHaveLength(1);
          expect(types.at(-1)).toBeNull();
        } finally {
          hold.restore();
        }
      } finally {
        await pair.close();
      }
    });

    test("the server outcomes the 701 judgment keeps hold no closed transport", async () => {
      // Arrange: 応答しない STUN を持つ standard の peer が gathering を終え、701 の判定に transport が記録される
      const stun = await createSilentStunServer();
      const peer = createTricklePeer({
        iceServers: [{ urls: stun.url }],
        iceStunGatherTimeout: 1,
      });
      try {
        peer.pc.addTransceiver("audio");
        await peer.pc.setLocalDescription();
        await gatheringComplete(peer.pc);
        expect(peer.errors.map(({ errorCode }) => errorCode)).toEqual([701]);

        // Act: transport を閉じる
        await peer.pc.close();

        // Assert: 判定の記録に閉じた transport が残らない
        expect(closedTransportOutcomes(peer.pc)).toBe(0);
      } finally {
        await peer.pc.close();
        await stun.close();
      }
    });

    test("a state-change handler that closes the connection fires no end-of-candidates", async () => {
      // Arrange: gathering が終わった状態変化の handler で接続を閉じる standard の peer
      const peer = createTricklePeer();
      const { pc } = peer;
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") void pc.close();
      };
      try {
        pc.addTransceiver("audio");

        // Act: offer を適用し、gathering を終わらせる
        await pc.setLocalDescription();
        await waitFor(
          () => pc.connectionState === "closed",
          "the handler did not close the connection",
        );
        await delay(100);

        // Assert: 閉じた接続は end-of-candidates の null を出さない
        expect(peer.trickled.map(({ type }) => type)).toContain("host");
        expect(peer.trickled.filter(({ type }) => type === null)).toEqual([]);
      } finally {
        await pc.close();
      }
    });

    test("a transport closed while its other sockets still gather ends its gathering", async () => {
      // Arrange: primary の gathering は終わったが、他の socket の srflx が残っている gatherer
      const gatherer = new RTCIceGatherer({});
      const connection = gatherer.connection;
      let endOthers!: () => void;
      const othersEnd = new Promise<void>((resolve) => {
        endOthers = resolve;
      });
      vi.spyOn(connection, "gatherCandidates").mockResolvedValue(undefined);
      vi.spyOn(connection, "waitForLocalCandidatesEnd").mockReturnValue(
        othersEnd,
      );
      const states: string[] = [];
      gatherer.onGatheringStateChange.subscribe((state) => states.push(state));
      await gatherer.gather({ until: "start" });
      await delay(10);
      expect(gatherer.gatheringState).toBe("gathering");

      // Act: transport を閉じ (stop / rollback での破棄)、残りの待ちが settle する
      await connection.close();
      endOthers();
      await delay(10);

      // Assert: 閉じた transport は "gathering" のまま残らず、"complete" に進む (候補の終了は出さない)
      expect(gatherer.gatheringState).toBe("complete");
      expect(states).toEqual(["gathering", "complete"]);
    });

    test.each(["legacy", "compatible"] as const)(
      "the README's non-trickle wait settles with bundleCandidates %s: first offer, renegotiation without a gathering, new BUNDLE owner",
      async (bundleCandidates) => {
        // Arrange: server を持たない standard の組 (bundleCandidates は両側同じ)
        const pair = await createTricklePair({
          offerer: { iceServers: [], bundleCandidates },
          answerer: { bundleCandidates },
        });
        const { offerer } = pair;
        try {
          offerer.pc.addTransceiver("audio");
          offerer.pc.addTransceiver("audio");

          // Act: 最初の offer を README の方法で待つ
          await offerer.pc.setLocalDescription();
          await waitLikeReadme(offerer.pc);

          // Assert: gathering の終わり (null) まで待った
          expect(offerer.trickled.at(-1)?.type).toBeNull();
          await pair.answerer.pc.setRemoteDescription(
            offerer.pc.localDescription!,
          );
          await pair.answerer.pc.setLocalDescription();
          await offerer.pc.setRemoteDescription(
            pair.answerer.pc.localDescription!,
          );

          // Act: gathering を始めない再ネゴ (BUNDLE に入る transceiver の追加)
          offerer.pc.addTransceiver("video");
          const nulls = offerer.trickled.filter(({ type }) => type === null);
          await offerer.pc.setLocalDescription();
          await waitLikeReadme(offerer.pc, 1_000);

          // Assert: null を待たずにすぐ終わる (null は出ない)
          expect(
            offerer.trickled.filter(({ type }) => type === null),
          ).toHaveLength(nulls.length);
          await offerer.pc.setLocalDescription({ type: "rollback" });

          // Act: MID 1 を BUNDLE から外し、新しい owner の gathering を保留する
          const hold = holdNewTransportsGatheringEnd(transportsOf(offerer.pc));
          try {
            const split = await createRewrittenOffer(offerer.pc, (sdp) =>
              sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
            );
            await offerer.pc.setLocalDescription(split);
            let settled = false;
            const waiting = waitLikeReadme(offerer.pc).then(() => {
              settled = true;
            });
            await delay(200);

            // Assert: 新しい owner が集めている間は待ち続ける
            expect(settled).toBe(false);

            // Act: 新しい owner の gathering を終わらせる
            hold.release();
            await waiting;

            // Assert: その m-line に a=end-of-candidates が付いてから終わる
            const mid1 = offerer.pc
              .localDescription!.sdp.split(/^m=/m)
              .find((section) => /^a=mid:1\r?$/m.test(section))!;
            expect(mid1).toMatch(/^a=end-of-candidates/m);
          } finally {
            hold.restore();
          }
        } finally {
          await pair.close();
        }
      },
    );

    test("a rollback and a commit release what a standard offer announced for a new BUNDLE owner", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの standard の組。新しい owner の gathering を保留する
      const pair = await createTricklePair({ offerer: { iceServers: [] } });
      const { offerer, answerer } = pair;
      const resources = () =>
        (
          offerer.pc as unknown as {
            negotiation: {
              resources: {
                trickling: Set<string>;
                heldGatheringEvents: Map<string, unknown[]>;
              };
            };
          }
        ).negotiation.resources;
      const sizes = () => [
        resources().trickling.size,
        resources().heldGatheringEvents.size,
      ];
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        const hold = holdNewTransportsGatheringEnd(transportsOf(offerer.pc));
        const split = () =>
          createRewrittenOffer(offerer.pc, (sdp) =>
            sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
          );
        try {
          // Act: MID 1 を BUNDLE から外した offer を、新しい owner が集めている間に適用する
          await offerer.pc.setLocalDescription(await split());

          // Assert: 告知した owner を trickle 中として持つ
          expect(sizes()).toEqual([1, 0]);

          // Act: rollback する
          await offerer.pc.setLocalDescription({ type: "rollback" });

          // Assert: 何も残らない
          expect(sizes()).toEqual([0, 0]);

          // Act: もう一度適用し、新しい owner の gathering を終えてから answer で commit する
          await offerer.pc.setLocalDescription(await split());
          hold.release();
          await answerer.pc.setRemoteDescription(offerer.pc.localDescription!);
          await answerer.pc.setLocalDescription();
          await offerer.pc.setRemoteDescription(answerer.pc.localDescription!);

          // Assert: commit でも何も残らない
          expect(sizes()).toEqual([0, 0]);
        } finally {
          hold.release();
          hold.restore();
        }
      } finally {
        await pair.close();
      }
    });

    test("iceGatheringState stays complete while a new BUNDLE owner gathers; its end-of-candidates marks the end", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの、server を持たない standard の組。
      // 次の offer で新しくできる transport は、gathering の終了を保留する
      const pair = await createTricklePair({ offerer: { iceServers: [] } });
      const { offerer } = pair;
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        const hold = holdNewTransportsGatheringEnd(transportsOf(offerer.pc));
        // ICE restart なしで MID 1 を BUNDLE から外す (MID 1 に新しい owner ができる)
        const split = await createRewrittenOffer(offerer.pc, (sdp) =>
          sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
        );
        const stateChanges: string[] = [];
        offerer.pc.iceGatheringStateChange.subscribe((state) => {
          stateChanges.push(state);
        });
        const before = offerer.trickled.length;
        try {
          // Act: 新しい owner が集めている間に offer を適用する
          await offerer.pc.setLocalDescription(split);
          await delay(100);

          // Assert: 集約の iceGatheringState は "complete" のままで状態変化も出ない。
          // 新しい owner の m-line には a=end-of-candidates がなく、null もまだ出ない
          // (非 trickle の peer は iceGatheringState では終わりを判断できない)
          expect(offerer.pc.iceGatheringState).toBe("complete");
          expect(stateChanges).toEqual([]);
          const mid1 = offerer.pc
            .localDescription!.sdp.split(/^m=/m)
            .find((section) => /^a=mid:1\r?$/m.test(section))!;
          expect(mid1).not.toMatch(/^a=end-of-candidates/m);
          expect(
            offerer.trickled.slice(before).filter(({ type }) => type === null),
          ).toEqual([]);

          // Act: 新しい owner の gathering を終わらせる
          hold.release();
          await waitFor(
            () =>
              offerer.trickled.slice(before).some(({ type }) => type === null),
            "no end-of-candidates",
          );

          // Assert: end-of-candidates の null が新しい owner の候補の後に 1 回出て、
          // その m-line に a=end-of-candidates が付く
          const trickled = offerer.trickled.slice(before);
          expect(trickled.some(({ sdpMid }) => sdpMid === "1")).toBe(true);
          expect(trickled.filter(({ type }) => type === null)).toHaveLength(1);
          expect(trickled.at(-1)!.type).toBeNull();
          const ended = offerer.pc
            .localDescription!.sdp.split(/^m=/m)
            .find((section) => /^a=mid:1\r?$/m.test(section))!;
          expect(ended).toMatch(/^a=end-of-candidates/m);
        } finally {
          hold.restore();
        }
      } finally {
        await pair.close();
      }
    });

    test("a state-change handler that throws does not lose the end-of-candidates", async () => {
      // Arrange: 状態変化のすべての面で例外を投げる handler を持つ standard の peer
      const peer = createTricklePeer();
      const { pc } = peer;
      const thrower = () => {
        if (pc.iceGatheringState === "complete") throw new Error("handler bug");
      };
      pc.iceGatheringStateChange.subscribe(thrower);
      pc.onicegatheringstatechange = thrower;
      pc.addEventListener("icegatheringstatechange", thrower);
      try {
        pc.addTransceiver("audio");

        // Act: offer を適用し、gathering の終了を待つ
        await pc.setLocalDescription();
        await waitFor(
          () => pc.iceGatheringState === "complete",
          "the gathering did not end",
        );
        await delay(100);

        // Assert: handler の例外があっても null は最後に 1 回出る
        const types = peer.trickled.map(({ type }) => type);
        expect(types.filter((type) => type === null)).toHaveLength(1);
        expect(types.at(-1)).toBeNull();
      } finally {
        await pc.close();
      }
    });

    test("the state change comes before the end-of-candidates on every surface", async () => {
      // Arrange: BUNDLE しない 2 つの audio と、保留した TURN を持つ standard の peer。
      // gathering の完了と end-of-candidates を、3 つの面それぞれで記録する
      const turn = await createHeldTurnServer();
      const peer = createTricklePeer({
        iceServers: [turn.iceServer],
        bundlePolicy: "max-compat",
      });
      const events: string[] = [];
      const pc = peer.pc;
      pc.iceGatheringStateChange.subscribe((state) => {
        if (state === "complete") events.push("state: iceGatheringStateChange");
      });
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") {
          events.push("state: onicegatheringstatechange");
        }
      };
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") {
          events.push("state: icegatheringstatechange");
        }
      });
      pc.onIceCandidate.subscribe((candidate) => {
        if (!candidate) events.push("null: onIceCandidate");
      });
      pc.onicecandidate = ({ candidate }) => {
        if (!candidate) events.push("null: onicecandidate");
      };
      pc.addEventListener("icecandidate", (event) => {
        if (!(event as { candidate?: unknown }).candidate) {
          events.push("null: icecandidate");
        }
      });
      try {
        pc.addTransceiver("audio");
        pc.addTransceiver("audio");
        await pc.setLocalDescription(await pc.createOffer());

        // Act: TURN を通し、両方の transport の gathering を終わらせる
        turn.release();
        await waitFor(
          () => events.some((event) => event.startsWith("null")),
          "no end-of-candidates",
        );
        await delay(50);

        // Assert: complete への状態変化が 3 つの面すべてで先に届き、その後で null が 1 回ずつ届く
        expect(events).toEqual([
          "state: iceGatheringStateChange",
          "state: onicegatheringstatechange",
          "state: icegatheringstatechange",
          "null: onIceCandidate",
          "null: onicecandidate",
          "null: icecandidate",
        ]);
      } finally {
        await pc.close();
        await turn.close();
      }
    });

    test("blocking keeps one end-of-candidates per transport, all before it resolves", async () => {
      // Arrange: BUNDLE しない 2 つの audio を持つ blocking の peer (server なし)
      const peer = createTricklePeer({
        iceGatheringCompletion: "blocking",
        bundlePolicy: "max-compat",
      });
      try {
        peer.pc.addTransceiver("audio");
        peer.pc.addTransceiver("audio");

        // Act: offer を適用する
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        peer.markResolved();

        // Assert: 従来どおり transport ごとの null が resolve 前に出る
        expect(transportsOf(peer.pc)).toHaveLength(2);
        expect(peer.trickled.filter(({ type }) => type === null)).toHaveLength(
          2,
        );
        expect(peer.trickled.some(({ afterResolve }) => afterResolve)).toBe(
          false,
        );
      } finally {
        await peer.pc.close();
      }
    });
  });

  describe("gathering events of a new BUNDLE owner transport", () => {
    test.each([
      ["standard", true],
      ["blocking", false],
    ] as const)(
      "%s: the events it had before its offer was applied are reported: %s",
      async (mode, reported) => {
        // Arrange: 2 つの audio を BUNDLE で交渉済みの組。次の offer の新しい transport は、
        // 告知される直前 (イベントを保留している間) に失敗を報告する
        const pair = await createTricklePair();
        const { offerer } = pair;
        try {
          offerer.pc.addTransceiver("audio");
          offerer.pc.addTransceiver("audio");
          pair.turn.release();
          await exchangeTrickle(pair);
          await gatheringComplete(offerer.pc);
          offerer.pc.setConfiguration({ iceGatheringCompletion: mode });
          const split = await createRewrittenOffer(offerer.pc, (sdp) =>
            sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
          );
          const errorsBefore = offerer.errors.length;
          const gatheringErrorsBefore = offerer.gatheringErrors.length;
          failBeforeAnnouncing(offerer.pc);

          // Act: MID 1 を BUNDLE から外した offer を適用する
          await offerer.pc.setLocalDescription(split);
          await gatheringComplete(offerer.pc);

          // Assert: standard は保留した icecandidateerror と onIceGatheringError を告知の時に 1 回ずつ出し、
          // blocking は従来どおり出さない (告知前の pending-only transport のイベントは捨てる)
          const errors = offerer.errors
            .slice(errorsBefore)
            .map(({ errorCode, url }) => [errorCode, url]);
          const gatheringErrors = offerer.gatheringErrors.slice(
            gatheringErrorsBefore,
          );
          expect(errors).toEqual(
            reported ? [[401, "turn:failing.example:3478?transport=udp"]] : [],
          );
          expect(gatheringErrors).toEqual(reported ? ["gathering-failed"] : []);
        } finally {
          await pair.close();
        }
      },
    );
  });

  describe("701 of a new BUNDLE owner transport", () => {
    test("a server it does not reach after the offer announced it fires one 701 at the end of the gathering", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの、応答しない STUN を使う standard の組
      const stun = await createSilentStunServer();
      const pair = await createTricklePair({
        offerer: { iceServers: [{ urls: stun.url }], iceStunGatherTimeout: 1 },
      });
      const { offerer } = pair;
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        pair.turn.release();
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        const split = await createRewrittenOffer(offerer.pc, (sdp) =>
          sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
        );
        const before = offerer.errors.length;
        const statesAt701: string[] = [];
        offerer.pc.addEventListener("icecandidateerror", () => {
          statesAt701.push(offerer.pc.iceGatheringState);
        });

        // Act: MID 1 を BUNDLE から外した offer を適用し (新しい transport が告知され trickle する)、
        // gathering の完了を待つ
        await offerer.pc.setLocalDescription(split);
        const errorsAtResolve = offerer.errors.length - before;
        const ended = offerer.trickled.length;
        await waitFor(
          () => offerer.trickled.slice(ended).some(({ type }) => type === null),
          "the new transport did not end its candidates",
        );
        await delay(50);

        // Assert: resolve の時点では 701 は出ていない
        expect(errorsAtResolve).toBe(0);
        // Assert: 告知の後で STUN の待ちが切れ、その URL の 701 が新しい transport の終了時に 1 回だけ出る
        expect(
          offerer.errors
            .slice(before)
            .map(({ errorCode, url }) => [errorCode, url]),
        ).toEqual([[701, stun.url]]);
        // Assert: ほかの 701 と同じく、handler からは gathering 中に見える
        expect(statesAt701).toEqual(["gathering"]);
      } finally {
        await pair.close();
        await stun.close();
      }
    });

    test("a 701 held until the offer announced it fires then, after the gathering ended", async () => {
      // Arrange: 2 つの audio を BUNDLE で交渉済みの、server を持たない standard の組。
      // 新しい transport は告知の直前 (イベントを保留している間) に 701 を報告する
      const pair = await createTricklePair({ offerer: { iceServers: [] } });
      const { offerer } = pair;
      try {
        offerer.pc.addTransceiver("audio");
        offerer.pc.addTransceiver("audio");
        pair.turn.release();
        await exchangeTrickle(pair);
        await gatheringComplete(offerer.pc);
        const split = await createRewrittenOffer(offerer.pc, (sdp) =>
          sdp.replace(/^a=group:BUNDLE 0 1/m, "a=group:BUNDLE 0"),
        );
        const before = offerer.errors.length;
        const url = "stun:unreached.example:3478";
        const statesAt701: string[] = [];
        offerer.pc.addEventListener("icecandidateerror", () => {
          statesAt701.push(offerer.pc.iceGatheringState);
        });
        const { statesAtAnnounce } = failBeforeAnnouncing(offerer.pc, {
          errorCode: 701,
          url,
          gatheringError: false,
        });

        // Act: MID 1 を BUNDLE から外した offer を適用する
        await offerer.pc.setLocalDescription(split);
        await delay(50);

        // Assert: 告知の時点で gathering は終わっていて、保留した 701 はそのとき 1 回だけ出る
        expect(statesAtAnnounce).toEqual(["complete"]);
        expect(
          offerer.errors
            .slice(before)
            .map(({ errorCode, url }) => [errorCode, url]),
        ).toEqual([[701, url]]);
        // Assert: 告知の時に出る 701 も、handler からは gathering 中に見える
        expect(statesAt701).toEqual(["gathering"]);
      } finally {
        await pair.close();
      }
    });
  });

  test("an agent whose gatherCandidates throws synchronously does not stop the next transport", async () => {
    // Arrange: BUNDLE しない 2 つの transport のうち、最初の ICE agent の gatherCandidates が同期で throw する
    const peer = createTricklePeer({ bundlePolicy: "max-compat" });
    try {
      peer.pc.addTransceiver("audio");
      peer.pc.addTransceiver("audio");
      const connection = iceTransportOf(peer.pc).connection as unknown as {
        gatherCandidates: () => Promise<void>;
      };
      connection.gatherCandidates = () => {
        throw new Error("gatherCandidates failed synchronously");
      };

      // Act: offer を適用し、gathering の完了を待つ
      await peer.pc.setLocalDescription(await peer.pc.createOffer());
      await gatheringComplete(peer.pc);

      // Assert: setLocalDescription() は resolve し、最初の transport は gathering-failed、
      // 次の transport は host 候補と end-of-candidates を持つ
      expect(peer.gatheringErrors).toContain("gathering-failed");
      const sdp = peer.pc.localDescription!.sdp;
      expect(sdpCandidateTypes(sdpMediaSection(sdp, "1"))).toEqual(["host"]);
      expect(hasEndOfCandidates(sdpMediaSection(sdp, "1"))).toBe(true);
      expect(peer.trickled.at(-1)!.type).toBeNull();
    } finally {
      await peer.pc.close();
    }
  });
});

describe("RTCIceGatherer.gather", () => {
  function gathererWithHeldAgentGathering() {
    const gatherer = new RTCIceGatherer({});
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const gathering = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    vi.spyOn(gatherer.connection, "gatherCandidates").mockReturnValue(
      gathering,
    );
    const errors: string[] = [];
    gatherer.onGatheringError = ({ reason }) => errors.push(reason);
    return { gatherer, finish, fail, errors };
  }

  test("gather() until start resolves once the gathering started and never rejects", async () => {
    // Arrange: agent の gathering が終わらない gatherer
    const { gatherer, fail, errors } = gathererWithHeldAgentGathering();

    // Act: start まで待つ
    await gatherer.gather({ until: "start" });

    // Assert: candidate を待たずに resolve し、gathering 中
    expect(gatherer.gatheringState).toBe("gathering");

    // Act: gathering が失敗する
    fail(new Error("socket error"));
    await delay(10);

    // Assert: reject せず、失敗は gathering-failed として報告され、gathering は終わる
    expect(errors).toEqual(["gathering-failed"]);
    expect(gatherer.gatheringState).toBe("complete");
    await gatherer.connection.close();
  });

  test("gather() until complete joins a gathering a start call began", async () => {
    // Arrange: start で始めた、終わらない gathering
    const { gatherer, finish } = gathererWithHeldAgentGathering();
    await gatherer.gather({ until: "start" });

    // Act: complete で同じ gathering を待つ
    let settled = false;
    const joining = gatherer.gather().then(() => {
      settled = true;
    });
    await delay(50);

    // Assert: gathering が終わるまで resolve しない
    expect(settled).toBe(false);

    // Act: gathering が終わる
    finish();

    // Assert: その終わりで resolve する
    await joining;
    expect(settled).toBe(true);
    await gatherer.connection.close();
  });

  test("gather() until complete rejects when the gathering it starts fails", async () => {
    // Arrange: agent の gathering が失敗する gatherer
    const { gatherer, fail } = gathererWithHeldAgentGathering();

    // Act: complete で gathering を始め、失敗させる
    const gathering = gatherer.gather();
    fail(new Error("socket error"));

    // Assert: その失敗で reject する
    await expect(gathering).rejects.toThrow("socket error");
    await gatherer.connection.close();
  });

  test("gather() on a gathering that already ended resolves at once", async () => {
    // Arrange: gathering を終えた gatherer
    const { gatherer, finish } = gathererWithHeldAgentGathering();
    finish();
    await gatherer.gather();
    const calls = vi.mocked(gatherer.connection.gatherCandidates).mock.calls
      .length;

    // Act / Assert: もう一度呼ぶとすぐ resolve し、gathering をやり直さない
    await expect(gatherer.gather()).resolves.toBeUndefined();
    expect(
      vi.mocked(gatherer.connection.gatherCandidates).mock.calls,
    ).toHaveLength(calls);
    await gatherer.connection.close();
  });
});
