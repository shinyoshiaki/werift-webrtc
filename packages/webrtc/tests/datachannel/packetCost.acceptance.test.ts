import { describe, expect, test } from "vitest";

import { collectChannelMessages } from "../utils";
import { openChannelPair, recordPacketCost } from "./dataChannelFlowUtils";

/**
 * Acceptance test of ticket 1bf45505: small DataChannel messages used to cost
 * a cipher key conversion per packet and a UDP datagram of their own (SACKs
 * too); now keys are converted once and chunks share datagrams, while every
 * message still arrives unchanged. Real peer connections over UDP, with the
 * channel options of the robot in the ticket. The CPU % itself depends on the
 * host and is measured by `benchmark/datachannel-cpu.ts`, not here.
 */
describe("acceptance: small DataChannel messages cost less per packet", () => {
  const robotChannel = { ordered: false, maxRetransmits: 0 };
  const messages = (count: number) =>
    Array.from({ length: count }, (_, seq) =>
      JSON.stringify({ t: "drive", seq, pad: "x".repeat(70) }),
    );

  test.each([
    { mode: "DTLS 1.2", protocolVersions: ["1.2" as const] },
    { mode: "DTLS 1.3", protocolVersions: ["1.3" as const] },
  ])(
    "($mode) 完了条件 2・4: 1 件ずつの往復で、鍵の変換は 0 回、返信側の SACK は返信に同乗してデータグラムが減る",
    async ({ protocolVersions }) => {
      // Arrange: 受けたメッセージをそのまま返すロボット相当のチャネル
      const { local, remote, close } = await openChannelPair(robotChannel, {
        config: { dtls: { protocolVersions } },
      });
      remote.onMessage.subscribe((data) => remote.send(data));
      const sent = messages(50);
      const { cost, stop } = recordPacketCost();

      try {
        // Act: 返信を待ってから次を送る往復を繰り返す。
        const echoed: unknown[] = [];
        for (const message of sent) {
          const reply = local.onMessage.asPromise();
          local.send(message);
          echoed.push((await reply)[0]);
        }

        // Assert: すべての返信が、内容も順番も変わらずに届く。
        expect(echoed).toEqual(sent);
        // Assert: 往復の DATA (100 個) は暗号化されていて、鍵の変換は 1 回もない (変更前は暗号処理のたびに 1 回)。
        expect(cost.ciphers).toBeGreaterThanOrEqual(sent.length * 4);
        expect(cost.keyConversions).toBe(0);
        // Assert: 1 往復は約 3 データグラム (変更前は 4)。返信側の SACK だけが返信に同乗し、送信側は返信にすぐ SACK を返す。
        expect(cost.datagrams).toBeLessThan(sent.length * 3.5);
      } finally {
        stop();
        await close();
      }
    },
  );

  test("完了条件 4: 続けて送った小さいメッセージは、まとめて少ないデータグラムで届く", async () => {
    // Arrange: ロボットと同じ設定のチャネル
    const { local, remote, close } = await openChannelPair(robotChannel);
    const sent = messages(40);
    const received = collectChannelMessages(remote, sent.length);
    const { cost, stop } = recordPacketCost();

    try {
      // Act: 同じ tick で続けて送る。
      for (const message of sent) local.send(message);

      // Assert: 1 件も欠けず、内容も変わらずに届く。
      expect(await received).toEqual(sent);
      // Assert: データグラムは SACK を含めてもメッセージ数の半分以下 (変更前は 1 件に約 2 つ)。
      expect(cost.datagrams).toBeGreaterThan(0);
      expect(cost.datagrams).toBeLessThanOrEqual(sent.length / 2);
    } finally {
      stop();
      await close();
    }
  });
});
