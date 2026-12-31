/**
 * Compare the CPU cost of use-cases.ts between two werift checkouts (and
 * libdatachannel): every round runs each side once, in a process of its own,
 * in alternating order, and the medians are compared.
 *
 * Every process gets the same fixed young generation (V8 flags). Left alone,
 * V8 grows it at a threshold of surviving bytes, so a few 100 KB of heap
 * decide whether a process ends with 13 or 25 MB, and that alone changes the
 * CPU of dc-small by about 25%: the result would show the heap size of a side
 * and not the cost of its code.
 *
 * Environment (the rest is passed on to use-cases.ts):
 *   BASE      checkout to compare against (`git worktree add --detach <dir>
 *             <rev>`, with its dependencies installed). Required.
 *   SCENARIOS comma separated. Default: all of use-cases.ts.
 *   ROUNDS    rounds per scenario. Default 5.
 *   PARALLEL  scenarios measured at the same time. Default 1. The sides of a
 *             scenario never overlap, but the values of parallel runs are
 *             higher, so compare only within one invocation.
 *   CONTROL=1 also measure BASE a second time ("base again"). Its difference
 *             from base is the noise: a smaller difference of "new" means
 *             nothing.
 *   SEMI_SPACE_MB  size of the young generation's semi-space. Default 16.
 *             0 leaves the size to V8, as in an application.
 *   NODE_DATACHANNEL  also measure libdatachannel (see use-cases.ts).
 *   SECS / WARMUP_SECS  default 8 / 8 (a shorter warmup measures code that is
 *             not optimized yet).
 *
 * Run (from this directory):
 *   BASE=/tmp/werift-base npm run compare
 */

import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const env = process.env;
const ALL = ["dc-small", "dc-bulk", "rtp", "sfu", "connect", "idle"];
const scenarios = env.SCENARIOS?.split(",") ?? ALL;
const rounds = Number(env.ROUNDS ?? 5);
const parallel = Number(env.PARALLEL ?? 1);
const semiSpaceMb = Number(env.SEMI_SPACE_MB ?? 16);
if (!env.BASE) throw new Error("set BASE to the checkout to compare against");

type Side = { name: string; env: Record<string, string> };
const sides: Side[] = [
  { name: "base", env: { SRC: resolve(env.BASE) } },
  { name: "new", env: { SRC: resolve(import.meta.dirname, "..") } },
];
if (env.CONTROL)
  sides.push({ name: "base again", env: { SRC: resolve(env.BASE) } });
if (env.NODE_DATACHANNEL)
  sides.push({ name: "libdatachannel", env: { IMPL: "libdatachannel" } });

/** dc-bulk is limited by throughput, so its cost is per MB. */
const metricOf = (scenario: string) =>
  scenario === "dc-bulk"
    ? { key: "cpuMsPerMB", unit: "ms/MB" }
    : {
        key: "cpuUsPerUnit",
        unit: scenario === "idle" ? "us/s/pair" : "us/unit",
      };

async function measure(scenario: string, side: Side) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      ...(semiSpaceMb > 0
        ? [
            `--min-semi-space-size=${semiSpaceMb}`,
            `--max-semi-space-size=${semiSpaceMb}`,
          ]
        : []),
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--import",
      join(import.meta.dirname, "../tools/node-ts/register.mjs"),
      join(import.meta.dirname, "use-cases.ts"),
    ],
    {
      cwd: import.meta.dirname,
      env: {
        ...env,
        SECS: env.SECS ?? "8",
        WARMUP_SECS: env.WARMUP_SECS ?? "8",
        ...side.env,
        SCENARIO: scenario,
        JSON: "1",
      },
    },
  );
  const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
  if (!(result.received > 0) && scenario !== "idle") {
    console.error(`${scenario} ${side.name}: nothing was received, skipped`);
    return undefined;
  }
  return result as Record<string, number>;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

const percent = (value: number, base: number) =>
  `${value >= base ? "+" : ""}${((value / base - 1) * 100).toFixed(1)}%`;

async function compare(scenario: string) {
  const { key, unit } = metricOf(scenario);
  const values = new Map(sides.map(({ name }) => [name, [] as number[]]));
  const mbps = new Map(sides.map(({ name }) => [name, [] as number[]]));
  for (let round = 0; round < rounds; round++) {
    for (const side of round % 2 ? [...sides].reverse() : sides) {
      const result = await measure(scenario, side);
      if (!result) continue;
      values.get(side.name)!.push(result[key]);
      mbps.get(side.name)!.push(result.mbps);
    }
  }
  const base = median(values.get("base")!);
  return sides.map(({ name }) => {
    const all = values.get(name)!;
    const value = median(all);
    return {
      scenario,
      side: name,
      unit,
      runs: all.length,
      median: Math.round(value * 100) / 100,
      "vs base": name === "base" ? "" : percent(value, base),
      min: Math.min(...all),
      max: Math.max(...all),
      Mbps: scenario === "dc-bulk" ? median(mbps.get(name)!) : undefined,
    };
  });
}

const waiting = [...scenarios];
const rows = new Map<string, Awaited<ReturnType<typeof compare>>>();
await Promise.all(
  Array.from({ length: Math.min(parallel, scenarios.length) }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift())
      rows.set(next, await compare(next));
  }),
);
console.table(scenarios.flatMap((scenario) => rows.get(scenario)!));
