/**
 * NACK 再送の予算を Chrome 受信側で比べるシミュレーション（CI 対象外）。
 *
 * - Chrome: recvonly、NACK + RTX + transport-cc（Chrome 自身の NACK 再要求）
 * - werift: GCC。300 kbps の仮想ボトルネックに 2% のランダム損失を加える
 *
 * 実行: `cd e2e && npm run test:sim`
 */
import { peer, sleep } from "../../tests/fixture";

const LABEL = "sim_retransmission_budget_chrome";
/** まれに GCC の推定が容量を超え、リンクの列が埋まったまま終わる試行がある。少ないと平均がその有無で決まる。 */
const SEEDS = Array.from({ length: 24 }, (_, i) => i + 1);

const budgetWith = (priority: "media" | "retransmission") => ({
  retransmissionHistory: { minRetransmitIntervalRtt: 1 },
  retransmissionBudget: {
    bitrateRatio: 0.2,
    maxBitrateBps: 300_000,
    maxPacketAgeMs: 500,
    priority,
  },
});
const budgets: Record<string, object> = {
  "予算+RTT 1+期限・新規優先": budgetWith("media"),
  "予算+RTT 1+期限・再送優先": budgetWith("retransmission"),
};
const settings: Record<string, object> = { 未指定: {}, ...budgets };

async function connect(id: string, options: object) {
  const pc = new RTCPeerConnection();
  pc.addTransceiver("video", { direction: "recvonly" });
  pc.ontrack = ({ track }) => {
    // 合成 VP8 なので再生は期待しない。受信経路を動かすためだけに要素へつなぐ
    const video = document.createElement("video");
    video.srcObject = new MediaStream([track]);
    video.muted = true;
    void video.play().catch(() => {});
  };
  const offer = await peer.request(LABEL, {
    type: "init",
    payload: { id, ...options },
  });
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  while (pc.iceGatheringState !== "complete") await sleep(20);
  await peer.request(LABEL, {
    type: "answer",
    payload: { id, answer: pc.localDescription },
  });
  return pc;
}

describe("e2e/simulations/retransmission-budget-chrome", () => {
  it("狭帯域で、予算ありでも Chrome 受信側に再送が届き、新規メディアの送出遅延は未指定より長くならない", async () => {
    // Arrange
    if (!peer.connected) await new Promise<void>((r) => peer.on("open", r));
    const results: Record<string, any[]> = {};

    // Act: 設定ごとの接続を、同じシードで同時に走らせる
    for (const seed of SEEDS) {
      await Promise.all(
        Object.entries(settings).map(async ([name, options]) => {
          const id = `${name}-${seed}`;
          const pc = await connect(id, {
            ...options,
            seed,
            capacityBps: 300_000,
            maxQueueBytes: 12_000,
            sendBps: 330_000,
            lossRate: 0.02,
            warmupMs: 2000,
            measureMs: 8000,
          });
          const summary = await peer.request(LABEL, {
            type: "run",
            payload: { id },
          });
          let inbound: any;
          (await pc.getStats()).forEach((report) => {
            if (report.type === "inbound-rtp") inbound = report;
          });
          results[name] = [
            ...(results[name] ?? []),
            {
              ...summary,
              chrome: {
                packetsReceived: inbound?.packetsReceived,
                retransmittedPacketsReceived:
                  inbound?.retransmittedPacketsReceived,
                nackCount: inbound?.nackCount,
              },
            },
          ];
          await peer.request(LABEL, { type: "done", payload: { id } });
          pc.close();
        }),
      );
    }

    // 診断ログ (PR に載せる測定結果)
    console.log(`[retransmission-budget-chrome] ${JSON.stringify(results)}`);
    const all = Object.values(results).flat();
    const mean = (name: string, key: string) =>
      results[name].reduce((sum, r) => sum + r[key], 0) / SEEDS.length;

    console.log(
      [
        "| 設定 | 送出遅延 p50/p95 ms | p95 の中央値/最大 | 欠落 | 回復 500ms 内 | 回復 全体 | 復号可 200ms 内 | 復号可 500ms 内 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...Object.keys(settings).map((name) => {
          const p95 = results[name]
            .map((r) => r.delayP95)
            .sort((a, b) => a - b);
          const percent = (v: number) => `${(v * 100).toFixed(1)}%`;
          const recovery = (key: string) =>
            percent(mean(name, key) / mean(name, "lost"));
          return `| ${name} | ${mean(name, "delayP50").toFixed(0)} / ${mean(name, "delayP95").toFixed(0)} | ${p95[p95.length >> 1].toFixed(0)} / ${p95[p95.length - 1].toFixed(0)} | ${mean(name, "lost").toFixed(1)} | ${recovery("recoveredInTime")} | ${recovery("recovered")} | ${percent(mean(name, "framesIn200Ms"))} | ${percent(mean(name, "framesInTime"))} |`;
        }),
      ].join("\n"),
    );

    // Assert: どの接続でも Chrome が NACK を送り、RTX の再送を受け取っている (前提)
    for (const { chrome } of all) {
      expect(chrome.nackCount).toBeGreaterThan(0);
      expect(chrome.retransmittedPacketsReceived).toBeGreaterThan(0);
    }
    for (const name of Object.keys(budgets)) {
      // Assert: 予算ありの再送は「上限 × 時間 + 容量」以内 (上限は最大 300 kbps)
      for (const { budget } of results[name]) {
        expect(budget.allowedPackets).toBeGreaterThan(0);
        expect(budget.allowedBytes).toBeLessThanOrEqual((300_000 / 8) * 12);
      }
      // Assert: 新規メディアの p95 送出遅延は未指定より長くならない (計測の揺れ 1 フレーム分を許す)
      expect(mean(name, "delayP95"), name).toBeLessThanOrEqual(
        mean("未指定", "delayP95") + 34,
      );
    }
  }, 420_000);
});
