import { describe, expect, test } from "vitest";

import { CandidatePairState } from "../../src";

import {
  commitRestartWithoutCandidates,
  createLiteAgentWithUdpPeerAt,
  createPranswerCheckedBeforeFinalAnswer,
  createRestartCheckedBeforeAnswer,
  expectDataFlows,
  settlesWithin,
} from "../utils";

/**
 * Acceptance test of ticket bfc84a9e: after an ICE restart this agent
 * offered, a peer that checked the new ufrag before its answer arrived,
 * answers without candidates and never repeats a check that succeeded (as
 * Firefox does) still gets a selected pair on the new generation, and data
 * flows both ways. Real sockets between two agents; the peer's checks finish
 * before the answer is applied.
 */
describe("acceptance: a restart answered without candidates reconnects from the checks that came first", () => {
  test("9章: answer より先に届いた check だけで、新しい generation の両端が nominate されデータが流れる", async () => {
    // Arrange: b は a の staged ufrag への check を終え、以後は再送しない (Firefox の動き)。
    const { a, b, staged, bConnected } =
      await createRestartCheckedBeforeAnswer();
    try {
      // Assert: commit 前の前提。b から見て新しい ufrag への check は成功済みで、b はもう再送しない。
      expect(
        b.checkList.some((pair) => pair.state === CandidatePairState.SUCCEEDED),
      ).toBe(true);

      // Act: a が候補のない answer で restart を commit し、接続確認を始める。
      await commitRestartWithoutCandidates(a, b, staged);
      await bConnected;

      // Assert: 新しい ufrag の generation で、answer 前の check から学んだ経路が選ばれる。
      expect(a.localUsername).toBe(staged.usernameFragment);
      expect(a.nominated?.remoteCandidate.type).toBe("prflx");
      expect(b.nominated).toBeDefined();

      // Assert: 利用者から見える効果として、データが双方向に届く。
      await expectDataFlows(a, b, "after-restart-a-to-b");
      await expectDataFlows(b, a, "after-restart-b-to-a");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20_000);

  test("10.10 節: pranswer で check を始めた restart でも、候補のない final answer で同じ経路に再接続する", async () => {
    // Arrange: pranswer の provisional checklist で a が経路を選び、b は以後 check を再送しない。
    const { a, b, provisional, commit } =
      await createPranswerCheckedBeforeFinalAnswer();
    try {
      // Act: a だけが候補のない final answer を commit する。
      const outcome = await settlesWithin(
        commit(a, { signalCandidates: false }),
        10_000,
      );

      // Assert: incomingCheckTimeout を待たずに接続し、provisional で選んだ経路を使う。
      expect(outcome).toBe("connected");
      expect(a.nominated?.remoteAddr).toEqual(provisional.remote);

      // Act: b も候補のない final answer を commit する。
      await commit(b, { signalCandidates: false });

      // Assert: 両端が同じ 5-tuple を選び、データが双方向に届く。
      expect(b.nominated?.remoteAddr).toEqual(provisional.local);
      await expectDataFlows(a, b, "after-final-answer-a-to-b");
      await expectDataFlows(b, a, "after-final-answer-b-to-a");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 40_000);

  test("10.11 節: 別の offer の後に同じ generation を stage し直しても、届いていた check で再接続する", async () => {
    // Arrange: b が a の staged generation を check し終えている。
    const { a, b, staged, bConnected } =
      await createRestartCheckedBeforeAnswer();
    try {
      // Act: a は未適用の offer (rstB) を stage して捨て、元の generation を stage し直す (webrtc の discardUnappliedLocalRestart)。
      a.discardStagedLocalCredentials(staged.usernameFragment);
      a.stageLocalCredentials("rstB", "restart-password-b-0000");
      a.discardStagedLocalCredentials("rstB");
      a.stageLocalCredentials(staged.usernameFragment, staged.password);

      // Act: 元の generation を候補のない answer で commit する。
      await commitRestartWithoutCandidates(a, b, staged);
      await bConnected;

      // Assert: 届いていた check から相手を学び、データが届く。
      expect(a.nominated?.remoteCandidate.type).toBe("prflx");
      await expectDataFlows(a, b, "after-restage-a-to-b");
    } finally {
      await Promise.allSettled([a.close(), b.close()]);
    }
  }, 20_000);

  test("9.1 節: TCP socket に届いた check は、同じアドレスの UDP 候補と pair を組まない", () => {
    // Arrange: 相手の UDP 候補を知っている agent に、同じアドレスから TCP の check が届く。
    const { agent, checkOnTcp } = createLiteAgentWithUdpPeerAt([
      "198.51.100.7",
      5000,
    ]);

    // Act: TCP socket で check を受ける。
    checkOnTcp();

    // Assert: pair の remote candidate は TCP の prflx 候補で、UDP 候補とは組まない。
    expect(agent.checkList).toHaveLength(1);
    expect(agent.checkList[0].remoteCandidate.transport.toLowerCase()).toBe(
      "tcp",
    );
    expect(agent.checkList[0].remoteCandidate.type).toBe("prflx");
  });
});
