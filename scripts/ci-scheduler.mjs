/**
 * The scheduling core of `npm run ci` (scripts/ci.mjs): runs a plan of phases,
 * each a set of lanes of steps, and reports. It knows nothing about this
 * repository, so packages/pbt/tests/ciScheduler.test.ts can drive it with
 * generated plans and fake steps.
 *
 * @typedef {{
 *   name: string,
 *   cwd: string,
 *   script: string,
 *   command?: [string, string[]],
 *   env?: Record<string, string>,
 *   required?: boolean,
 * }} Step
 *   `required`: when this step fails, the rest of its lane and every later
 *   phase are skipped (and reported as skipped).
 *   `command`: spawn this instead of `npm run <script>` (tests).
 * @typedef {{
 *   step: Step,
 *   code: number,
 *   ms: number,
 *   output: string,
 *   skipped?: boolean,
 * }} Result
 * @typedef {{ title: string, lanes: Step[][], limit?: number }} Phase
 * @typedef {{
 *   runStep: (step: Step, stream: boolean) => Promise<Result>,
 *   log: (text: string) => void,
 *   heartbeatMs?: number,
 * }} Runtime
 */
import { spawn } from "node:child_process";
import { relative } from "node:path";

/** Output lines of a failed step repeated in the final report. */
const FAILURE_TAIL_LINES = 150;

export const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

/** @returns {Result} A step that did not run. */
const skippedResult = (step) => ({
  step,
  code: 1,
  ms: 0,
  output: "",
  skipped: true,
});

/**
 * Run one step as a child process. With `stream` the output goes straight to
 * the console; otherwise it is buffered and logged as one block when the step
 * ends. The returned promise resolves once, also when the spawn fails. The
 * child runs in its own process group and is added to `children` while it
 * runs, so the caller can forward a signal to the whole group.
 * @param {Step} step
 * @param {boolean} stream
 * @param {{ root: string, log: (text: string) => void, children?: Set<import("node:child_process").ChildProcess> }} context
 * @returns {Promise<Result>}
 */
export function runStep(step, stream, { root, log, children }) {
  const started = Date.now();
  const [command, args] = step.command ?? ["npm", ["run", step.script]];
  const label = `${relative(root, step.cwd) || "."}$ ${step.command ? [command, ...args].join(" ") : `npm run ${step.script}`}`;
  log(`\n▶ start ${step.name} (${label})`);
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      const ms = Date.now() - started;
      const output = Buffer.concat(chunks).toString("utf8");
      const mark = code === 0 ? "✔" : "✘";
      const block = stream
        ? ""
        : `\n──── output: ${step.name} ────\n${output.endsWith("\n") ? output : `${output}\n`}`;
      // One call per step, so the blocks of parallel steps never interleave.
      log(`${block}${mark} ${step.name} exit=${code} ${seconds(ms)}`);
      resolve({ step, code, ms, output });
    };
    let child;
    try {
      child = spawn(command, args, {
        cwd: step.cwd,
        env: { ...process.env, ...step.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      chunks.push(Buffer.from(`${error.stack ?? error}\n`));
      finish(1);
      return;
    }
    children?.add(child);
    const onData = (chunk) => {
      chunks.push(chunk);
      if (stream) {
        process.stdout.write(chunk);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      chunks.push(Buffer.from(`${error.stack ?? error}\n`));
      children?.delete(child);
      finish(1);
    });
    child.on("close", (code, signal) => {
      children?.delete(child);
      finish(code ?? (signal ? 1 : 0));
    });
  });
}

/**
 * Run the lanes of one phase, at most `limit` at a time; the steps of a lane
 * run in order. A lone running lane streams its output. After a failed
 * `required` step the rest of its lane is skipped.
 * @param {Phase} phase
 * @param {Runtime} runtime
 * @returns {Promise<Result[]>} In plan order; every step of the phase once.
 */
export async function runPhase(phase, { runStep: run, log, heartbeatMs = 30000 }) {
  const limit = Math.max(
    1,
    Math.min(phase.limit ?? phase.lanes.length, phase.lanes.length),
  );
  const stream = limit === 1;
  log(
    `\n=== ${phase.title}: ${phase.lanes.length} lane(s), ${limit} at a time ===`,
  );
  const results = new Map();
  const running = new Map();
  const beat =
    heartbeatMs > 0 && !stream
      ? setInterval(() => {
          const now = Date.now();
          log(
            `… still running: ${[...running]
              .map(([name, at]) => `${name} (${seconds(now - at)})`)
              .join(", ")}`,
          );
        }, heartbeatMs)
      : undefined;
  beat?.unref();
  const queue = [...phase.lanes];
  const worker = async () => {
    for (let lane = queue.shift(); lane; lane = queue.shift()) {
      let blocked = false;
      for (const step of lane) {
        if (blocked) {
          results.set(step, skippedResult(step));
          continue;
        }
        running.set(step.name, Date.now());
        let result;
        try {
          result = await run(step, stream);
        } finally {
          running.delete(step.name);
        }
        results.set(step, result);
        if (result.code !== 0 && step.required) {
          blocked = true;
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: limit }, worker));
  } finally {
    clearInterval(beat);
  }
  return phase.lanes.flat().map((step) => results.get(step));
}

/**
 * Run every phase in order. A failed `required` step skips the rest of its
 * lane and all later phases; they are returned as skipped results.
 * @param {Phase[]} plan
 * @param {Runtime} runtime
 * @returns {Promise<Result[]>}
 */
export async function runPlan(plan, runtime) {
  const results = [];
  let stopped = false;
  for (const phase of plan) {
    if (stopped) {
      results.push(...phase.lanes.flat().map(skippedResult));
      continue;
    }
    const phaseResults = await runPhase(phase, runtime);
    results.push(...phaseResults);
    if (
      phaseResults.some(
        (result) => result.code !== 0 && !result.skipped && result.step.required,
      )
    ) {
      runtime.log(
        `\n${phase.title} failed: skipping the remaining steps that need it`,
      );
      stopped = true;
    }
  }
  return results;
}

/**
 * Log the failed steps' output tails and the per-step summary.
 * @param {Result[]} results
 * @param {number} totalMs
 * @param {(text: string) => void} log
 * @returns {number} The exit code: 1 when a step failed or was skipped.
 */
export function report(results, totalMs, log) {
  const failed = results.filter((result) => result.code !== 0);
  const skipped = results.filter((result) => result.skipped);
  for (const { step, output, skipped: wasSkipped } of failed) {
    if (wasSkipped) {
      continue;
    }
    const tail = output.trimEnd().split("\n").slice(-FAILURE_TAIL_LINES);
    log(
      `\n──── failed: ${step.name} (last ${tail.length} lines) ────\n${tail.join("\n")}`,
    );
  }
  const lines = ["\n=== CI summary ==="];
  for (const { step, code, ms, skipped: wasSkipped } of results) {
    if (wasSkipped) {
      lines.push(`– skipped  ${step.name}`);
      continue;
    }
    lines.push(`${code === 0 ? "✔" : "✘"} ${seconds(ms).padStart(7)}  ${step.name}`);
  }
  const ran = failed.length - skipped.length;
  lines.push(
    failed.length === 0
      ? `passed in ${seconds(totalMs)}`
      : `${ran} step(s) failed${skipped.length ? `, ${skipped.length} skipped (not run)` : ""} in ${seconds(totalMs)}`,
  );
  log(lines.join("\n"));
  return failed.length === 0 ? 0 : 1;
}
