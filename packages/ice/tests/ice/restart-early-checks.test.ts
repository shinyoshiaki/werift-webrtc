import { IceRestartedError } from "../../src/exceptions";
import type { Connection } from "../../src/ice";
import { CandidatePairState } from "../../src/iceBase";
import {
  MAX_CARRIED_CHECKS,
  MAX_SET_ASIDE_GENERATIONS,
} from "../../src/provisional";
import {
  carriedCheckCount,
  checkNextGenerationBeforeAnswer,
  closedRelayProtocol,
  commitRestartWithoutCandidates,
  commitWithCarriedChecks,
  createPranswerCheckedBeforeFinalAnswer,
  createRenominatedBeforeAnswer,
  createRestartCheckedBeforeAnswer,
  expectDataFlows,
  injectStagedChecksFrom,
  interruptCarriedReplay,
  provisionalChecklistOf,
  settlesWithin,
  stagedCheckMessage,
  stagedChecks,
  stagedNominations,
  waitUntil,
} from "../utils";

describe("checks a staged ICE restart received before its answer", () => {
  test("the committed generation learns the peer from checks that arrived before the answer", async () => {
    // Arrange: b は a の staged ufrag への check を終え、再送せずに nomination を待つ。
    const { a, b, staged, bConnected } =
      await createRestartCheckedBeforeAnswer();
    try {
      // Act: a が候補を含まない answer で restart を commit し、接続確認を始める。
      await commitRestartWithoutCandidates(a, b, staged);
      await bConnected;

      // Assert: answer 前の check から相手を学び、新 generation で両側が nominate される。
      expect(a.localUsername).toBe(staged.usernameFragment);
      expect(a.nominated).toBeDefined();
      expect(a.nominated!.remoteCandidate.type).toBe("prflx");
      expect(b.nominated).toBeDefined();
      // Assert: 新しい selected pair でデータが双方向に流れ、引き継いだ check は残らない。
      await expectDataFlows(a, b, "after-restart-a-to-b");
      await expectDataFlows(b, a, "after-restart-b-to-a");
      expect(carriedCheckCount(a)).toBe(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a replacement offer does not carry the checks of the generation it replaced", async () => {
    // Arrange: b が check した staged generation を、別の ufrag の offer で置き換える。
    const { a, b } = await createRestartCheckedBeforeAnswer();
    const replacement = {
      usernameFragment: "rstA2",
      password: "restart-password-a-0001",
    };
    a.stageLocalCredentials(replacement.usernameFragment, replacement.password);
    try {
      // Act: 置き換えた generation を commit する。
      const connected = commitRestartWithoutCandidates(a, b, replacement);

      // Assert: 旧 ufrag 宛ての check は引き継がれず、使える pair がないので失敗する。
      await expect(connected).rejects.toThrow("ICE negotiation failed");
      expect(a.nominated).toBeUndefined();
      expect(carriedCheckCount(a)).toBe(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a rolled back generation's checks are not carried into a later restart", async () => {
    // Arrange: b が check した staged generation を rollback で破棄する。
    const { a, b, staged } = await createRestartCheckedBeforeAnswer();
    a.discardStagedLocalCredentials(staged.usernameFragment);
    try {
      // Act: staged を持たない restart を、同じ ufrag で commit しようとする。
      const connected = commitRestartWithoutCandidates(a, b, staged);

      // Assert: 破棄した generation の check は再生されない。
      await expect(connected).rejects.toThrow("ICE negotiation failed");
      expect(a.nominated).toBeUndefined();
      expect(carriedCheckCount(a)).toBe(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("checks from a remote ufrag other than the answer's are not replayed", async () => {
    // Arrange: b が staged ufrag への check を終えている。
    const { a, b, staged } = await createRestartCheckedBeforeAnswer();
    try {
      // Act: check の送信元とは別の remote ufrag を持つ answer で commit する。
      const connected = commitRestartWithoutCandidates(
        a,
        b,
        staged,
        "otherRemote",
      );

      // Assert: 別の remote generation の check は新しい checklist に入らない。
      await expect(connected).rejects.toThrow("ICE negotiation failed");
      expect(a.checkList).toHaveLength(0);
      expect(carriedCheckCount(a)).toBe(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("checks from another remote ufrag that filled the store first do not crowd out the answer's", async () => {
    // Arrange: 保存上限を超える別 ufrag の check が先に届いた後、b の正しい check が届く。
    const { a, b, staged, bConnected } = await createRestartCheckedBeforeAnswer(
      (a) => injectStagedChecksFrom(a, "rstA", "otherRemote", 64),
    );
    try {
      // Act: a が候補を含まない answer で restart を commit する。
      await commitRestartWithoutCandidates(a, b, staged);
      await bConnected;

      // Assert: 正しい ufrag の check が残り、接続できてデータが流れる。
      expect(a.nominated).toBeDefined();
      await expectDataFlows(a, b, "after-flood-a-to-b");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a plain check from the same path does not erase an earlier nomination", async () => {
    // Arrange: staged generation を持つ a に、同じ経路から nomination 付き→通常の順で check を届ける。
    const { a, b } = await createRestartCheckedBeforeAnswer((a) => {
      const port = () => 41000;
      injectStagedChecksFrom(a, "rstA", "peer", 1, {
        useCandidate: true,
        port,
      });
      injectStagedChecksFrom(a, "rstA", "peer", 1, { port });
    });
    try {
      // Act: 保存された、その経路の check を取り出す。
      const kept = stagedChecks(a).filter(
        ([m, addr]) =>
          addr[1] === 41000 &&
          (m.getAttributeValue("USERNAME") as string).endsWith(":peer"),
      );

      // Assert: 経路ごとに 1 件で、先に受けた USE-CANDIDATE が残っている。
      expect(kept).toHaveLength(1);
      expect(kept[0][0].attributesKeys).toContain("USE-CANDIDATE");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a check received on a TURN allocation the commit replaced still teaches the peer's address", async () => {
    // Arrange: relay allocation 経由で届いた check を持つ a。commit でその allocation は閉じられ、b の answer に候補はない。
    const { a, b, staged } = await createRestartCheckedBeforeAnswer();
    try {
      await commitWithCarriedChecks(a, b, staged, [
        [
          stagedCheckMessage(staged.usernameFragment, b.localUsername, {
            useCandidate: true,
          }),
          ["203.0.113.7", 45000],
          closedRelayProtocol(),
        ],
      ]);

      // Act: connect し、先行 check を再生する。
      a.connect().catch(() => {});

      // Assert: 閉じた relay には応答せず、相手のアドレスが prflx 候補として学習される。
      expect(
        a.remoteCandidates.some(
          (c) =>
            c.type === "prflx" && c.host === "203.0.113.7" && c.port === 45000,
        ),
      ).toBe(true);
      // Assert: 旧 relay 上の nomination は現行 pair に持ち越さない（相手が再度 nominate する）。
      expect(a.checkList.some((p) => p.remoteNominated)).toBe(false);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("checks kept for replaced staged generations stay within their bounds and go away with a restart", async () => {
    // Arrange: 接続済みの a。
    const { a, b } = await createRestartCheckedBeforeAnswer();
    try {
      // Act: 4 つの generation を順に stage し、それぞれに上限を超える 40 件の check を入れる。
      const stagedCounts: number[] = [];
      for (const ufrag of ["gen1", "gen2", "gen3", "gen4"]) {
        a.stageLocalCredentials(ufrag, `restart-password-${ufrag}-000`);
        injectStagedChecksFrom(a, ufrag, "peer", MAX_CARRIED_CHECKS + 8);
        stagedCounts.push(stagedChecks(a).length);
      }

      // Assert: stage 中の generation はそれぞれ MAX_CARRIED_CHECKS 件までしか持たない。
      expect(stagedCounts).toEqual(Array(4).fill(MAX_CARRIED_CHECKS));

      // Act: stage 中の generation を捨てる。
      a.discardStagedLocalCredentials("gen4");

      // Assert: 置き換えた generation は新しい順に MAX_SET_ASIDE_GENERATIONS 個まで、各 MAX_CARRIED_CHECKS 件まで残る。
      const kept = provisionalChecklistOf(a).setAside;
      expect(kept.map((g) => g.localUsername)).toEqual(["gen4", "gen3"]);
      expect(kept).toHaveLength(MAX_SET_ASIDE_GENERATIONS);
      for (const generation of kept) {
        expect(generation.receivedChecks).toHaveLength(MAX_CARRIED_CHECKS);
      }

      // Act: a が ICE restart する。
      await a.restart();

      // Assert: 残していた check はすべて捨てられる。
      expect(provisionalChecklistOf(a).setAside).toHaveLength(0);
      expect(carriedCheckCount(a)).toBe(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a TCP check on a closed TURN allocation learns a TCP candidate beside a UDP one at the same address", async () => {
    // Arrange: 同じアドレスの UDP と TCP の check が、閉じた relay allocation 経由で届いている。
    const { a, b, staged } = await createRestartCheckedBeforeAnswer();
    try {
      const message = stagedCheckMessage(
        staged.usernameFragment,
        b.localUsername,
      );
      await commitWithCarriedChecks(a, b, staged, [
        [message, ["203.0.113.8", 45000], closedRelayProtocol("udp")],
        [message, ["203.0.113.8", 45000], closedRelayProtocol("tcp")],
      ]);

      // Act: connect し、先行 check を再生する。
      a.connect().catch(() => {});

      // Assert: transport ごとに別の prflx 候補になり、TCP の候補には tcptype が付く。
      const learned = a.remoteCandidates.filter(
        (c) => c.host === "203.0.113.8" && c.port === 45000,
      );
      expect(learned.map((c) => c.transport.toLowerCase()).sort()).toEqual([
        "tcp",
        "udp",
      ]);
      expect(
        learned.find((c) => c.transport.toLowerCase() === "tcp")!.tcptype,
      ).toBeDefined();
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("staging the same generation again after another offer keeps the checks it received", async () => {
    // Arrange: b が a の staged generation (rstA) を check し、a はその check を保持している。
    const { a, b, staged, bConnected } =
      await createRestartCheckedBeforeAnswer();
    try {
      const received = stagedChecks(a).length;

      // Act: a は別の offer (rstB) を stage し、それを捨てて rstA を stage し直す (webrtc の discardUnappliedLocalRestart)。
      a.discardStagedLocalCredentials(staged.usernameFragment);
      a.stageLocalCredentials("rstB", "restart-password-b-0000");
      a.discardStagedLocalCredentials("rstB");
      a.stageLocalCredentials(staged.usernameFragment, staged.password);

      // Assert: 受け取っていた check は stage し直した generation に戻る。
      expect(received).toBeGreaterThan(0);
      expect(stagedChecks(a)).toHaveLength(received);

      // Act: a が候補を含まない answer で rstA を commit する。
      await commitRestartWithoutCandidates(a, b, staged);
      await bConnected;

      // Assert: 戻した check から相手を学び、新 generation で接続してデータが流れる。
      expect(a.nominated!.remoteCandidate.type).toBe("prflx");
      await expectDataFlows(a, b, "after-restage");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a renomination with a larger value on the same path replaces the stored nomination", async () => {
    // Arrange: answer 前に controlling peer が経路 A=1、B=2、A=3 の順で再指名する。
    const { a, b, paths } = await createRenominatedBeforeAnswer([
      { path: 0, value: 1 },
      { path: 1, value: 2 },
      { path: 0, value: 3 },
    ]);
    try {
      // Act: staged generation が保存した check の NOMINATION を経路ごとに取り出す。
      const stored = stagedNominations(a);
      const at = (path: number) =>
        stored.filter(
          (s) => s.addr[0] === paths[path][0] && s.addr[1] === paths[path][1],
        );

      // Assert: 経路ごとに 1 件で、A は最後に受けた大きい値 3、B は 2 が残る。
      expect(at(0).map((s) => s.nomination)).toEqual([3]);
      expect(at(1).map((s) => s.nomination)).toEqual([2]);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("a plain check or a smaller value after a nomination keeps the path's largest nomination", async () => {
    // Arrange: 同じ経路に NOMINATION 3 の後、値 0（通常の check）と 2 が届く。
    const { a, b, paths } = await createRenominatedBeforeAnswer([
      { path: 0, value: 3 },
      { path: 0, value: 0 },
      { path: 0, value: 2 },
    ]);
    try {
      // Act: 保存された、その経路の check を取り出す。
      const stored = stagedNominations(a).filter(
        (s) => s.addr[0] === paths[0][0] && s.addr[1] === paths[0][1],
      );

      // Assert: 最大の指名 3 が残り、後続の check で消えない。
      expect(stored.map((s) => s.nomination)).toEqual([3]);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test("after the commit the controlled agent selects the path the peer renominated last", async () => {
    // Arrange: answer 前に controlling peer が A=1、B=2、A=3 と再指名し、最後に A を選んでいる。
    const { a, b, staged, paths } = await createRenominatedBeforeAnswer([
      { path: 0, value: 1 },
      { path: 1, value: 2 },
      { path: 0, value: 3 },
    ]);
    try {
      // Act: a が候補を含まない answer で restart を commit し、先行 check を再生して接続する。
      await commitRestartWithoutCandidates(a, b, staged);
      // Act: 再生した両経路の triggered check が終わるまで待つ（先に成功した経路が一時的に選ばれうる）。
      // b の check が a の別のソケットにも届くと pair は 3 つになるので、数は問わない。
      await waitUntil(() =>
        paths.every(([, port]) =>
          a.checkList.some(
            (p) =>
              p.remoteAddr[1] === port &&
              p.state === CandidatePairState.SUCCEEDED,
          ),
        ),
      );

      // Assert: a は peer が最後に選んだ経路 A を選択する（B=2 で上書きされない）。
      expect(a.nominated).toBeDefined();
      expect(a.nominated!.remoteAddr).toEqual(paths[0]);
      expect(a.nominated!.remoteNomination).toBe(3);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);

  test.each(["restart", "restartRemote"] as const)(
    "a %s during the carried check replay leaves the next generation's early checks to it",
    async (interrupt) => {
      // Arrange / Act: carried check を再生中の connect() の途中で世代を終わらせる。
      const { a, b, outcome, earlyChecksDone } =
        await interruptCarriedReplay(interrupt);
      try {
        // Assert: 中断された connect() は restart で終わり、次世代の earlyChecksDone を立てない。
        expect(outcome).toBeInstanceOf(IceRestartedError);
        expect(earlyChecksDone).toBe(false);

        // Act: b が a の現在の資格情報へ restart して check し、a は b の新しい資格情報をまだ知らない。
        const { bConnected, queued } = await checkNextGenerationBeforeAnswer(
          a,
          b,
        );

        // Assert: 次世代の check は即座に処理されず、早期キューに保持される。
        expect(queued).toBeGreaterThan(0);
        expect(a.checkList).toHaveLength(0);

        // Act: a が候補を含まない b の answer を適用して接続する。
        a.remoteUsername = b.localUsername;
        a.remotePassword = b.localPassword;
        await a.addRemoteCandidate(undefined);
        await a.connect();
        await bConnected;

        // Assert: 保持した早期 check から相手を学び、新しい世代で接続してデータが流れる。
        expect(a.nominated).toBeDefined();
        expect(a.nominated!.remoteCandidate.type).toBe("prflx");
        await expectDataFlows(a, b, "after-interrupted-replay");
      } finally {
        await Promise.allSettled([a.close(), b.close()]);
      }
    },
    30000,
  );
});

describe("checks a restart negotiated with a pranswer received before its final answer", () => {
  const senders = (a: Connection) =>
    stagedChecks(a).map(
      ([message]) =>
        String(message.getAttributeValue("USERNAME")).split(":")[1],
    );

  test("the controlling agent reconnects on the provisional path from a final answer without candidates", async () => {
    vi.useRealTimers();
    // Arrange: pranswer の provisional checklist で a が経路を nominate し、b は以後 check を再送しない。
    const { a, b, provisional, commit } =
      await createPranswerCheckedBeforeFinalAnswer();
    try {
      // Act: a だけが候補なし (end-of-candidates のみ) の final answer を確定して接続確認を始める。
      const outcome = await settlesWithin(
        commit(a, { signalCandidates: false }),
        10_000,
      );

      // Assert: answer 前に受けた check から相手を学び直し、incomingCheckTimeout を待たずに接続する。
      expect(outcome).toBe("connected");
      expect(a.nominated!.remoteCandidate.type).toBe("prflx");
      // Assert: nominate したのは provisional で選んだ経路と同じ 5-tuple (nominationHint と整合する)。
      expect([
        a.nominated!.localCandidate.host,
        a.nominated!.localCandidate.port,
      ]).toEqual(provisional.local);
      expect(a.nominated!.remoteAddr).toEqual(provisional.remote);

      // Act: b も候補なしの final answer を確定する。
      await commit(b, { signalCandidates: false });

      // Assert: 両端が同じ 5-tuple を選び、データが双方向に流れる。
      expect(b.nominated!.remoteAddr).toEqual(provisional.local);
      expect([
        b.nominated!.localCandidate.host,
        b.nominated!.localCandidate.port,
      ]).toEqual(provisional.remote);
      await expectDataFlows(a, b, "after-final-answer-a-to-b");
      await expectDataFlows(b, a, "after-final-answer-b-to-a");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 40_000);

  test("the controlled agent selects the path the peer nominated in the pranswer checklist", async () => {
    vi.useRealTimers();
    // Arrange: pranswer の provisional checklist で b が a の nomination を受理し、a は以後 check を再送しない。
    const { a, b, provisional, commit } =
      await createPranswerCheckedBeforeFinalAnswer();
    try {
      // Act: controlled の b だけが候補なしの final answer を確定して接続確認を始める。
      const outcome = await settlesWithin(
        commit(b, { signalCandidates: false }),
        10_000,
      );

      // Assert: 引き継いだ USE-CANDIDATE の経路を選び、a が provisional で選んだ 5-tuple と一致する。
      expect(outcome).toBe("connected");
      expect(b.nominated!.remoteCandidate.type).toBe("prflx");
      expect(b.nominated!.remoteAddr).toEqual(provisional.local);
      expect([
        b.nominated!.localCandidate.host,
        b.nominated!.localCandidate.port,
      ]).toEqual(provisional.remote);

      // Act: a も候補なしの final answer を確定する。
      await commit(a, { signalCandidates: false });

      // Assert: a も同じ経路を nominate し、データが双方向に流れる。
      expect(a.nominated!.remoteAddr).toEqual(provisional.remote);
      await expectDataFlows(a, b, "after-controlled-commit-a-to-b");
      await expectDataFlows(b, a, "after-controlled-commit-b-to-a");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 40_000);

  test("the first pranswer keeps only its remote ufrag's checks and a replacement pranswer carries none", async () => {
    // Arrange: answer 前に別の ufrag ("other") と b から staged ufrag への check が届いている。
    const { a, b } = await createRestartCheckedBeforeAnswer((a) =>
      injectStagedChecksFrom(a, "rstA", "other", 3),
    );
    try {
      expect(senders(a)).toContain("other");

      // Act: b の資格情報を持つ pranswer を適用する。
      a.setProvisionalRemoteParams({
        usernameFragment: b.localUsername,
        password: b.localPassword,
      });

      // Assert: 保持するのは pranswer の remote ufrag から届いた check だけ。
      expect(senders(a).length).toBeGreaterThan(0);
      expect(new Set(senders(a))).toEqual(new Set([b.localUsername]));

      // Act: 同じ ufrag でパスワードだけ異なる置換 pranswer を適用する。
      a.setProvisionalRemoteParams({
        usernameFragment: b.localUsername,
        password: "replaced-password-b-00000",
      });

      // Assert: 置き換えられた資格情報で届いた check は commit に引き継がない。
      expect(stagedChecks(a)).toHaveLength(0);
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20000);
});
