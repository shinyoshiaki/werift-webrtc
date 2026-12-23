import { describe, expect, test } from "vitest";

import { report, runPlan, runStep } from "../../../scripts/ci-scheduler.mjs";
import { propertyOptions, propertySeeds, seededRandom } from "../src";
import {
  createFakeRunner,
  type FakeStep,
  generatePlan,
} from "./ciSchedulerUtils";

/**
 * scripts/ci-scheduler.mjs (`npm run ci` のスケジューラ) の性質:
 * - 終了コードは「失敗ステップがある」ことと同値
 * - 全ステップは実行されたか skipped と記録されたかのどちらかで、ちょうど 1 件
 * - 同一レーンの順序と、フェーズ内の同時実行数 <= limit
 * - required ステップが失敗すると、同レーンの残りと後続フェーズは実行されず skipped
 * - 出力ブロックは 1 回の log にまとまる / spawn 失敗でも結果は 1 件
 * seed: WERIFT_PBT_CI_SCHEDULER_SEED / _SEEDS / _STEPS (steps 未使用)。
 */
const property = propertySeeds("WERIFT_PBT_CI_SCHEDULER", { seeds: 60 });

describe("ci scheduler", propertyOptions(), () => {
  test.each(property.cases)(
    property.title(
      "runPlan keeps every step once, in lane order, within limit",
    ),
    async ({ seed }) => {
      // Arrange: ランダムな plan と偽の runner。
      const { plan, steps } = generatePlan(seededRandom(seed));
      const runner = createFakeRunner();
      runner.register(plan);
      const logs: string[] = [];

      // Act: plan を実行して報告する。
      const results = await runPlan(plan, {
        runStep: runner.runStep,
        log: (text) => logs.push(text),
        heartbeatMs: 0,
      });
      const code = report(results, 1, (text) => logs.push(text));

      // Assert: 全ステップがちょうど 1 件ずつ結果に載る (消えない、重複しない)。
      expect(results.map((r) => r.step).sort(byName)).toEqual(
        [...steps].sort(byName),
      );
      // Assert: 実行されたステップは 1 回だけ開始し、skipped は開始していない。
      const skipped = results.filter((r) => r.skipped).map((r) => r.step);
      expect(new Set(runner.started).size).toBe(runner.started.length);
      expect(runner.started.length + skipped.length).toBe(steps.length);
      for (const step of skipped) {
        expect(runner.started).not.toContain(step);
      }
      // Assert: 終了コードは「失敗したステップがある」ことと同値。
      const executedFailure = results.some((r) => !r.skipped && r.code !== 0);
      expect(code).toBe(executedFailure ? 1 : 0);
      // Assert: skipped は失敗の後にしか発生しない。
      if (skipped.length > 0) expect(executedFailure).toBe(true);

      for (const phase of plan) {
        // Assert: 同一レーンは順序通りに開始する (開始順の部分列がレーンの接頭辞)。
        for (const lane of phase.lanes) {
          const order = runner.started.filter((s) => lane.includes(s));
          expect(order).toEqual(lane.slice(0, order.length));
        }
        // Assert: フェーズ内の同時実行数は limit 以下。
        const limit = Math.min(
          phase.limit ?? phase.lanes.length,
          phase.lanes.length,
        );
        expect(runner.peaks.get(phase.title) ?? 0).toBeLessThanOrEqual(limit);
      }
      // Assert: summary は skipped を列挙する。
      const summary = logs[logs.length - 1];
      for (const step of skipped) {
        expect(summary).toContain(`skipped  ${step.name}`);
      }
    },
  );

  test.each(property.cases)(
    property.title(
      "a failed required step skips its lane's rest and later phases",
    ),
    async ({ seed }) => {
      // Arrange: ランダムな plan。
      const { plan } = generatePlan(seededRandom(seed));
      const runner = createFakeRunner();
      runner.register(plan);

      // Act: 実行する。
      const results = await runPlan(plan, {
        runStep: runner.runStep,
        log: () => {},
        heartbeatMs: 0,
      });
      const byStep = new Map(results.map((r) => [r.step as FakeStep, r]));

      // Assert: required の失敗があれば同レーンの後続と後続フェーズは skipped、
      // なければ全ステップが実行される。
      let stopped = false;
      for (const phase of plan) {
        let phaseFailedRequired = false;
        for (const lane of phase.lanes) {
          let blocked = false;
          for (const step of lane) {
            const result = byStep.get(step as FakeStep);
            expect(result?.skipped === true).toBe(stopped || blocked);
            if (!result?.skipped && result?.code !== 0 && step.required) {
              blocked = true;
              phaseFailedRequired = true;
            }
          }
        }
        stopped ||= phaseFailedRequired;
      }
    },
  );

  test("runStep logs each step's output as one block and settles once on a spawn failure", async () => {
    // Arrange: 出力行数の異なる並列ステップと、起動できないコマンド。
    const random = seededRandom(7);
    const node = process.execPath;
    const steps = [...Array(6)].map((_, i) => ({
      name: `s${i}`,
      cwd: "/",
      script: "x",
      command: [
        node,
        [
          "-e",
          `for (let i = 0; i < ${random.int(1, 40)}; i++) console.log("s${i} line " + i); process.exit(${i === 3 ? 2 : 0})`,
        ],
      ] as [string, string[]],
    }));
    const missing = {
      name: "missing",
      cwd: "/",
      script: "x",
      command: ["definitely-not-a-command-xyz", []] as [string, string[]],
    };
    const logs: string[] = [];
    const context = { root: "/", log: (text: string) => logs.push(text) };

    // Act: 全て同時に実行する (stream なし)。
    const results = await Promise.all(
      [...steps, missing].map((step) => runStep(step, false, context)),
    );

    // Assert: 結果は 1 ステップに 1 件、終了コードは期待通り。
    expect(results.map((r) => r.code)).toEqual([0, 0, 0, 2, 0, 0, 1]);
    // Assert: exit 行は各ステップちょうど 1 回 (spawn 失敗でも二重にならない)。
    for (const step of [...steps, missing]) {
      expect(logs.filter((l) => l.includes(`${step.name} exit=`))).toHaveLength(
        1,
      );
    }
    // Assert: 出力ブロックは 1 回の log に全行が入り、他ステップの行と交錯しない。
    for (const step of steps) {
      const block = logs.find((l) => l.includes(`output: ${step.name} ────`));
      const lines =
        block?.split("\n").filter((l) => l.includes(" line ")) ?? [];
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((l) => l.startsWith("s"))).toBe(true);
    }
  });
});

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name);
