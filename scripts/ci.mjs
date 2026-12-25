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
 * start after a failed `build` (they would only test stale output): only the
 * build step is `required`; a failed import-test does not stop the tests.
 * Steps that never ran are listed as skipped in the summary. Steps that run
 * in parallel print their output as one block when they finish (with a
 * "still running" line every 30 s), so logs do not interleave. SIGINT and
 * SIGTERM are forwarded to the running steps' process groups. The run ends
 * with a per-step summary and the output tail of each failed step, and exits
 * 1 if any step failed or was skipped.
 * The scheduling lives in scripts/ci-scheduler.mjs (property-tested in
 * packages/pbt/tests/ciScheduler.test.ts).
 *
 * Usage:
 *   node ./scripts/ci.mjs           # full CI
 *   node ./scripts/ci.mjs --list    # print the plan, run nothing
 *
 * CI_LANES caps how many test lanes run at once (default: one lane per 4
 * CPUs, at least 1), so a small runner keeps a lighter load. CI_LANES=1 runs
 * the lanes one after another.
 */
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { report, runPlan, runStep } from "./ci-scheduler.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");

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
/**
 * Set for every step: the vitest configs of dtls and webrtc run more test
 * files in parallel under `npm run ci` than a local `npm test` does.
 */
const CI_ENV = { WERIFT_CI_PARALLEL: "1" };

/** @typedef {import("./ci-scheduler.mjs").Step} Step */

const readManifest = (dir) =>
  JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));

/** @returns {Step} `npm run <script>` at the repo root. */
const rootStep = (script) => ({ name: script, cwd: root, script, env: CI_ENV });

/** @returns {Step} The workspace's `test:ci` script, or `test` without one. */
function workspaceTestStep(dir) {
  const scripts = readManifest(dir).scripts ?? {};
  const script = scripts["test:ci"] ? "test:ci" : "test";
  if (!scripts[script]) {
    throw new Error(`${dir} has no test script`);
  }
  return { name: `${dir} ${script}`, cwd: join(root, dir), script, env: CI_ENV };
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
        // doc:check regenerates (deletes and rewrites) the doc directories
        // that lint:imports scans, so they run one after the other.
        [rootStep("lint:imports"), rootStep("doc:check")],
        [rootStep("type:all")],
        // Generated files and types of native/; needs no native toolchain.
        [rootStep("native:check")],
      ],
    },
    {
      title: "build",
      lanes: [
        [
          // The tests run against the build output: nothing after a failed
          // build runs. A failed import-test does not stop the tests.
          { ...rootStep("build"), required: true },
          workspaceTestStep(IMPORT_TEST),
        ],
      ],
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

/** Running steps' process groups, to forward SIGINT / SIGTERM to. */
const children = new Set();

const log = (text) => console.log(text);

function forwardSignals() {
  for (const [signal, number] of [
    ["SIGINT", 2],
    ["SIGTERM", 15],
  ]) {
    process.once(signal, () => {
      for (const child of children) {
        try {
          // Negative pid: the whole group (npm, vitest workers, browsers).
          process.kill(-child.pid, signal);
        } catch {
          // already gone
        }
      }
      console.error(`\nci: ${signal}, stopped the running steps`);
      process.exit(128 + number);
    });
  }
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
  forwardSignals();
  const started = Date.now();
  const results = await runPlan(plan, {
    runStep: (step, stream) => runStep(step, stream, { root, log, children }),
    log,
  });
  return report(results, Date.now() - started, log);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`ci: ${error.message}`);
  process.exitCode = 1;
}
