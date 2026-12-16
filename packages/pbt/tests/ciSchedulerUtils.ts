import type { Phase, Result, Step } from "../../../scripts/ci-scheduler.mjs";
import type { SeededRandom } from "../src";

/** Arrange: 乱数から作る、失敗・必須・遅延を持つ偽のステップ。 */
export type FakeStep = Step & { fails: boolean; delay: number };

export type GeneratedPlan = { plan: Phase[]; steps: FakeStep[] };

/** Arrange: 1〜3 フェーズ、各 1〜4 レーン、各レーン 1〜3 ステップのランダムな plan。 */
export function generatePlan(random: SeededRandom): GeneratedPlan {
  const failRate = random.pick([0, 0.1, 0.4]);
  const requiredRate = random.pick([0, 0.2]);
  const steps: FakeStep[] = [];
  const plan: Phase[] = [];
  for (let p = 0; p < random.int(1, 4); p++) {
    const lanes = [...Array(random.int(1, 5))].map((_, l) =>
      [...Array(random.int(1, 4))].map((__, s) => {
        const step: FakeStep = {
          name: `p${p}l${l}s${s}`,
          cwd: "/",
          script: "x",
          required: random.chance(requiredRate),
          fails: random.chance(failRate),
          delay: random.int(0, 4),
        };
        steps.push(step);
        return step;
      }),
    );
    plan.push({
      title: `phase${p}`,
      lanes,
      limit: random.chance(0.3) ? undefined : random.int(1, lanes.length + 1),
    });
  }
  return { plan, steps };
}

/** Arrange: 開始順と同時実行数を記録する偽の runStep。 */
export function createFakeRunner() {
  const started: FakeStep[] = [];
  let running = 0;
  const peaks = new Map<string, number>();
  const phaseOf = new Map<FakeStep, string>();
  const currentByPhase = new Map<string, number>();
  const runStep = async (step: Step): Promise<Result> => {
    const fake = step as FakeStep;
    started.push(fake);
    const phase = phaseOf.get(fake) ?? "";
    running++;
    const now = (currentByPhase.get(phase) ?? 0) + 1;
    currentByPhase.set(phase, now);
    peaks.set(phase, Math.max(peaks.get(phase) ?? 0, now));
    await new Promise((resolve) => setTimeout(resolve, fake.delay));
    running--;
    currentByPhase.set(phase, (currentByPhase.get(phase) ?? 1) - 1);
    return {
      step,
      code: fake.fails ? 1 : 0,
      ms: fake.delay,
      output: `out ${step.name}\n`,
    };
  };
  return {
    runStep,
    started,
    peaks,
    /** 各 step がどのフェーズに属すかを登録する。 */
    register(plan: Phase[]) {
      for (const phase of plan) {
        for (const step of phase.lanes.flat()) {
          phaseOf.set(step as FakeStep, phase.title);
        }
      }
    },
  };
}
