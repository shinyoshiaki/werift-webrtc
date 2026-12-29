// Compares the per-packet times of two checkouts over many code layouts.
//
//   npm run native:bench:layouts -- <baseline checkout> [example] [seconds] [example arguments]
//   npm run native:bench:layouts -- /tmp/base bench_turn 60 calling-thread
//
// One linked binary against another says little about a few percent: where the
// linker happens to put a function changes the time of the same instructions
// (docs/design/sans-io-followup-plan.md 8.2). So every side is
// linked LAYOUTS times with its sections in another order, all of them run in
// turns, and the medians over the layouts are compared. Both sides run the
// example of this checkout.
//
// Builds without optional features, so the current side has no SCTP. Needs
// cargo and lld. The baseline is a `git worktree` with node_modules.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "./schema.mjs";

const LAYOUTS = 12;
const USAGE =
  "usage: native:bench:layouts -- <baseline checkout> [example] [seconds] [example arguments]";

export function parseLayoutArgs(argv) {
  const [baseline, example = "bench_turn", seconds = "120", ...args] = argv;
  if (!baseline || !/^[a-z_]+$/.test(example) || !(Number(seconds) > 0)) {
    throw new Error(USAGE);
  }
  return {
    baseline: path.resolve(baseline),
    example,
    seconds: Number(seconds),
    args,
  };
}

/** The rows of a benchmark table: a name, then one time per column. */
export function parseTable(text) {
  return text.split("\n").flatMap((line) => {
    const match = /^(.*?\S)((?:\s+\d+\.\d+)+)\s*$/.exec(line);
    if (!match) return [];
    return [
      { name: match[1], times: match[2].trim().split(/\s+/).map(Number) },
    ];
  });
}

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[half]
    : (sorted[half - 1] + sorted[half]) / 2;
};

/**
 * `runs`: `{ side, layout, table }` of every process. The fastest run stands
 * for a layout, because other load on the host only ever adds time.
 */
export function summarize(runs) {
  const best = new Map();
  for (const { side, layout, table } of runs) {
    for (const { name, times } of table) {
      times.forEach((time, column) => {
        const key = JSON.stringify([name, column]);
        const sides = best.get(key) ?? {
          baseline: new Map(),
          current: new Map(),
        };
        best.set(key, sides);
        const known = sides[side].get(layout) ?? Number.POSITIVE_INFINITY;
        sides[side].set(layout, Math.min(known, time));
      });
    }
  }
  return [...best].map(([key, sides]) => {
    const [name, column] = JSON.parse(key);
    const of = (side) => {
      const times = [...sides[side].values()];
      return {
        median: median(times),
        min: Math.min(...times),
        max: Math.max(...times),
      };
    };
    const [baseline, current] = [of("baseline"), of("current")];
    const ratio = current.median / baseline.median;
    return { name, column, baseline, current, ratio };
  });
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} failed (exit ${code}):\n${stderr}`));
    });
  });
}

/** Builds the archive of `root` and links `example` once per layout. */
async function linkLayouts(root, side, example, outDir) {
  await run("node", ["tools/native/build.mjs"], root);
  const rust = path.join(root, "native/rust");
  const target = path.join(rust, "target");
  // Under a name of its own: the baseline keeps its example as it is.
  const name = `layouts_${example}`;
  const source = path.join(rust, "examples", `${name}.rs`);
  copyFileSync(
    path.join(repositoryRoot, "native/rust/examples", `${example}.rs`),
    source,
  );
  const binaries = [];
  try {
    for (let layout = 1; layout <= LAYOUTS; layout++) {
      await run(
        "cargo",
        [
          ...["rustc", "--release", "--locked", "--target-dir", target],
          ...["--example", name, "--", "-C", "link-arg=-fuse-ld=lld"],
          ...["-C", `link-arg=-Wl,--shuffle-sections=.text*=${layout}`],
        ],
        rust,
      );
      const file = path.join(outDir, `${example}-${side}-${layout}`);
      copyFileSync(path.join(target, "release/examples", name), file);
      binaries.push({ side, layout, file });
    }
  } finally {
    rmSync(source);
  }
  return binaries;
}

const shuffled = (items) =>
  items
    .map((item) => [Math.random(), item])
    .sort(([a], [b]) => a - b)
    .map(([, item]) => item);

async function main() {
  const { baseline, example, seconds, args } = parseLayoutArgs(
    process.argv.slice(2),
  );
  if (!existsSync(path.join(baseline, "tools/native/build.mjs"))) {
    throw new Error(`${baseline} is not a checkout with native/`);
  }
  const outDir = path.join(repositoryRoot, "native/build/layouts");
  mkdirSync(outDir, { recursive: true });
  // Both to their end: a side that fails must not end the process before the
  // other one removed its copy of the example.
  const linked = await Promise.allSettled([
    linkLayouts(baseline, "baseline", example, outDir),
    linkLayouts(repositoryRoot, "current", example, outDir),
  ]);
  const binaries = linked.flatMap((side) => {
    if (side.status === "rejected") throw side.reason;
    return side.value;
  });

  const runs = [];
  const queue = [];
  let active = 0;
  const end = Date.now() + seconds * 1000;
  const worker = async () => {
    // Every binary runs at least once, however short `seconds` is.
    while (runs.length + active < binaries.length || Date.now() < end) {
      if (queue.length === 0) queue.push(...shuffled(binaries));
      const { side, layout, file } = queue.pop();
      active++;
      const table = parseTable(await run(file, args, repositoryRoot));
      active--;
      runs.push({ side, layout, table });
    }
  };
  // A few at a time: more would compete for the cores they are measured on.
  const workers = Math.max(1, os.availableParallelism() >> 2);
  await Promise.all(Array.from({ length: workers }, worker));

  console.log(
    `${example}: ${LAYOUTS} layouts per side, ${runs.length} runs, median (min-max) of the layouts`,
  );
  const cell = ({ median: middle, min, max }) =>
    `${middle.toFixed(3)} (${min.toFixed(2)}-${max.toFixed(2)})`.padStart(22);
  console.log(
    `${"".padEnd(42)}${"baseline".padStart(22)}${"current".padStart(22)}   ratio`,
  );
  for (const row of summarize(runs)) {
    const label = `${row.name} [${row.column + 1}]`.padEnd(42);
    console.log(
      `${label}${cell(row.baseline)}${cell(row.current)}   ${row.ratio.toFixed(3)}`,
    );
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await main();
  } catch (error) {
    console.error(`native:bench:layouts: ${error.message}`);
    process.exit(1);
  }
}
