#!/usr/bin/env node
/**
 * `npm run ci` orchestrator.
 *
 * `run-s lint:imports type:all doc:check build test` ran every step, and every
 * workspace's tests, one after another. This runs the same work, but:
 *
 * - the independent static checks run in parallel;
 * - import-test runs once, right after `build` and before the test lanes: it
 *   re-installs the root `node_modules`, so it must not overlap tests that
 *   read them;
 * - the workspace tests and the E2E suite run in parallel lanes (each lane
 *   is sequential, see TEST_LANES);
 * - a workspace's `test:ci` script is used instead of `test` when present, so
 *   CI skips work an earlier step already did (the `type` re-check after
 *   `type:all`, import-test's rebuild after `build`).
 *
 * Every step runs even if another one fails, except that the tests do not
 * start after a failed build (they would only test stale output). Steps that run in parallel
 * print their output as one block when they finish, so logs do not
 * interleave. The run ends with a per-step summary and the output tail of
 * each failed step, and exits 1 if any step failed.
 *
 * Usage:
 *   node ./scripts/ci.mjs           # full CI
 *   node ./scripts/ci.mjs --list    # print the plan, run nothing
 *
 * CI_LANES caps how many test lanes run at once (default: one lane per 4
 * CPUs, at least 1), so a small runner keeps a lighter load. CI_LANES=1 runs
 * the lanes one after another.
 */
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");

/** Output lines of a failed step repeated in the final report. */
const FAILURE_TAIL_LINES = 150;

/**
 * Test lanes: workspace directories, or ROOT_E2E for the root `e2e` script.
 * webrtc, the longest suite, gets a lane of its own; the others are spread
 * so the lanes take about as long (~150 s each on 16 CPUs). The browser harnesses (ice-server's chrome-e2e and e2e) share a
 * lane: both run the Playwright browser installer, which must not write the
 * same browsers directory twice at once on a fresh checkout. Every workspace
 * with a `test` script must be listed here or be IMPORT_TEST, so a new
 * package cannot silently drop out of CI.
 */
const ROOT_E2E = "e2e";
const TEST_LANES = [
  ["packages/webrtc"],
  [
    "packages/dtls",
    "packages/ice",
    "packages/rtp",
    "packages/sctp",
    "packages/common",
  ],
  ["packages/ice-server", ROOT_E2E, "packages/pbt"],
];
const IMPORT_TEST = "import-test";

/** @typedef {{ name: string, cwd: string, script: string }} Step */
/** @typedef {{ step: Step, code: number, ms: number, output: string }} Result */

const readManifest = (dir) =>
  JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

/** @returns {Step} `npm run <script>` at the repo root. */
const rootStep = (script) => ({ name: script, cwd: root, script });

/** @returns {Step} The workspace's `test:ci` script, or `test` without one. */
function workspaceTestStep(dir) {
  const scripts = readManifest(dir).scripts ?? {};
  const script = scripts["test:ci"] ? "test:ci" : "test";
  if (!scripts[script]) {
    throw new Error(`${dir} has no test script`);
  }
  return { name: `${dir} ${script}`, cwd: join(root, dir), script };
}

/** Workspaces (per the root `workspaces` globs) that have a `test` script. */
function workspacesWithTests() {
  const dirs = [];
  for (const pattern of readManifest(".").workspaces) {
    if (!pattern.endsWith("/*")) {
      dirs.push(pattern);
      continue;
    }
    const base = pattern.slice(0, -2);
    for (const entry of readdirSync(join(root, base), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory()) {
        dirs.push(`${base}/${entry.name}`);
      }
    }
  }
  return dirs.filter((dir) => {
    try {
      return Boolean(readManifest(dir).scripts?.test);
    } catch {
      return false;
    }
  });
}

function createPlan() {
  const listed = new Set([...TEST_LANES.flat(), IMPORT_TEST]);
  const missing = workspacesWithTests().filter((dir) => !listed.has(dir));
  if (missing.length > 0) {
    throw new Error(
      `workspaces with a test script missing from scripts/ci.mjs: ${missing.join(", ")}`,
    );
  }
  return [
    {
      title: "static checks",
      lanes: [
        [rootStep("lint:imports")],
        [rootStep("type:all")],
        [rootStep("doc:check")],
      ],
    },
    {
      title: "build",
      lanes: [[rootStep("build"), workspaceTestStep(IMPORT_TEST)]],
      // The tests run against the build output: stop here when it fails.
      required: true,
    },
    {
      title: "tests",
      lanes: TEST_LANES.map((lane) =>
        lane.map((entry) =>
          entry === ROOT_E2E ? rootStep("e2e") : workspaceTestStep(entry),
        ),
      ),
      limit: laneLimit(),
    },
  ];
}

function laneLimit() {
  const fromEnv = Number.parseInt(process.env.CI_LANES ?? "", 10);
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return Math.max(1, Math.floor(availableParallelism() / 4));
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

/**
 * Run one step. With `stream` the output goes straight to the console;
 * otherwise it is buffered and printed as one block when the step ends.
 * @returns {Promise<Result>}
 */
function runStep(step, stream) {
  const started = Date.now();
  const label = `${relative(root, step.cwd) || "."}$ npm run ${step.script}`;
  console.log(`\n▶ start ${step.name} (${label})`);
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", step.script], {
      cwd: step.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    const onData = (chunk) => {
      chunks.push(chunk);
      if (stream) {
        process.stdout.write(chunk);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const finish = (code) => {
      const ms = Date.now() - started;
      const output = Buffer.concat(chunks).toString("utf8");
      if (!stream) {
        console.log(`\n──── output: ${step.name} ────`);
        process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      }
      const mark = code === 0 ? "✔" : "✘";
      console.log(`${mark} ${step.name} exit=${code} ${seconds(ms)}`);
      resolve({ step, code, ms, output });
    };
    child.on("error", (error) => {
      chunks.push(Buffer.from(`${error.stack ?? error}\n`));
      finish(1);
    });
    child.on("close", (code, signal) => finish(code ?? (signal ? 1 : 0)));
  });
}

/**
 * Run the lanes of one phase, at most `limit` at a time; the steps of a lane
 * run in order. A lone running lane streams its output.
 * @returns {Promise<Result[]>}
 */
async function runPhase(phase) {
  const limit = Math.min(phase.limit ?? phase.lanes.length, phase.lanes.length);
  const stream = limit === 1;
  console.log(
    `\n=== ${phase.title}: ${phase.lanes.length} lane(s), ${limit} at a time ===`,
  );
  const results = [];
  const queue = [...phase.lanes];
  const worker = async () => {
    for (let lane = queue.shift(); lane; lane = queue.shift()) {
      for (const step of lane) {
        const result = await runStep(step, stream);
        results.push(result);
        if (result.code !== 0 && phase.required) {
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  // Report in plan order, not completion order.
  const order = phase.lanes.flat();
  return results.sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step));
}

function report(results, totalMs) {
  const failed = results.filter((result) => result.code !== 0);
  for (const { step, output } of failed) {
    const tail = output.trimEnd().split("\n").slice(-FAILURE_TAIL_LINES);
    console.log(`\n──── failed: ${step.name} (last ${tail.length} lines) ────`);
    console.log(tail.join("\n"));
  }
  console.log("\n=== CI summary ===");
  for (const { step, code, ms } of results) {
    const mark = code === 0 ? "✔" : "✘";
    console.log(`${mark} ${seconds(ms).padStart(7)}  ${step.name}`);
  }
  console.log(
    `${failed.length === 0 ? "passed" : `${failed.length} step(s) failed`} in ${seconds(totalMs)}`,
  );
  return failed.length === 0 ? 0 : 1;
}

async function main() {
  const plan = createPlan();
  if (process.argv.includes("--list")) {
    for (const phase of plan) {
      console.log(
        `${phase.title} (${phase.limit ?? phase.lanes.length} at a time)`,
      );
      for (const lane of phase.lanes) {
        console.log(`  - ${lane.map((step) => step.name).join(" → ")}`);
      }
    }
    return 0;
  }
  const started = Date.now();
  const results = [];
  for (const phase of plan) {
    const phaseResults = await runPhase(phase);
    results.push(...phaseResults);
    if (phase.required && phaseResults.some((result) => result.code !== 0)) {
      console.log(`\n${phase.title} failed: skipping the remaining phases`);
      break;
    }
  }
  return report(results, Date.now() - started);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`ci: ${error.message}`);
  process.exitCode = 1;
}
