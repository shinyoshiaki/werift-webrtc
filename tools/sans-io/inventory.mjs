// Inventory of the unmarked `packages/*/src` files (docs/design/sans-io-followup-plan.md 2.2 / 2.3).
//
//   npm run sans-io:inventory [-- --top <n>] [--json] [--coverage]
//
// 1. copies `packages/*/src` into os.tmpdir() and puts the marker on every
//    unmarked file of the copy,
// 2. runs the static check (`checkSansIo`) on the copy,
// 3. sorts the unmarked product files (everything but `packages/pbt`) into
//    - D: the file itself has a violation other than
//      "runtime import of non-Sans-I/O module",
//    - full barrels (`common/src/index.ts`, `<pkg>/src/imports/common.ts`),
//      counted apart from A–C,
//    - A: no D file in its runtime closure,
//    - B: the only D files in its runtime closure are
//      `common/src/{event,log,network,promise,transport}.ts`,
//    - C: the rest,
// 4. counts, for each D file ("root"), the unmarked product files whose runtime
//    closure contains it, the root itself included,
// 5. with `--coverage` (Node.js 24+), runs `scriptc coverage --tier static-only`
//    on the repository files of A and B and prints their error diagnostics.
//
// Only the exports of check.mjs are used; check.mjs itself is not changed.
// Without `--coverage` this runs on Node.js 22.18+.

import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSansIo,
  hasMarker,
  listSourceFiles,
  MARKER_LINE,
  repositoryRoot,
  runtimeClosure,
} from "./check.mjs";

/**
 * Prefix of the violation `checkSansIo` reports for a runtime import of an
 * unmarked file. Every other violation is the file's own (category D).
 * `inventory.test.mjs` pins this wording.
 */
export const NON_SANS_IO_IMPORT_PREFIX =
  "runtime import of non-Sans-I/O module";

/** Roots of category B: modules of werift-common that only the full barrels re-export. */
export const FULL_BARREL_ROOTS = [
  "packages/common/src/event.ts",
  "packages/common/src/log.ts",
  "packages/common/src/network.ts",
  "packages/common/src/promise.ts",
  "packages/common/src/transport.ts",
];

const toPosix = (p) => p.split(path.sep).join("/");

/** True for the full (unmarked, everything) barrels of werift-common. */
export const isFullBarrel = (rel) =>
  rel === "packages/common/src/index.ts" ||
  /^packages\/[^/]+\/src\/imports\/common\.ts$/.test(rel);

/** True for test-only sources that are not product code (`packages/pbt`). */
export const isTestOnly = (rel) => rel.startsWith("packages/pbt/");

/** Copies `rootDir/packages/*\/src` into `dest` (only `src`, keeping the layout). */
function copySources(rootDir, dest) {
  for (const file of listSourceFiles(rootDir)) {
    const rel = path.relative(rootDir, file);
    cpSync(file, path.join(dest, rel));
  }
}

/**
 * Sorts the unmarked files of `rootDir` into the categories above.
 * Paths in the result are repository-relative POSIX paths, sorted.
 * @param {{ rootDir?: string }} [options]
 */
export function takeInventory({ rootDir = repositoryRoot } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "werift-sans-io-inventory-"));
  try {
    copySources(rootDir, tmp);
    const files = listSourceFiles(tmp);
    const relOf = (file) => toPosix(path.relative(tmp, file));
    const unmarked = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (hasMarker(text)) continue;
      unmarked.push(file);
      writeFileSync(file, `${MARKER_LINE}\n\n${text}`);
    }

    const { violations } = checkSansIo({ rootDir: tmp });
    /** @type {Map<string, string[]>} own (non-import) violations per file */
    const ownViolations = new Map();
    for (const v of violations) {
      if (v.reason.startsWith(NON_SANS_IO_IMPORT_PREFIX)) continue;
      const list = ownViolations.get(v.file) ?? [];
      list.push(`${v.line}: ${v.reason}`);
      ownViolations.set(v.file, list);
    }

    const product = unmarked.filter((f) => !isTestOnly(relOf(f)));
    const categories = { A: [], B: [], C: [], D: [], fullBarrels: [] };
    /** @type {Map<string, number>} root -> unmarked product files reaching it */
    const rootCounts = new Map();
    const bRoots = new Set(FULL_BARREL_ROOTS);
    for (const file of product) {
      const rel = relOf(file);
      const reachedRoots = [...runtimeClosure(file)]
        .map(relOf)
        .filter((r) => ownViolations.has(r));
      for (const r of reachedRoots)
        rootCounts.set(r, (rootCounts.get(r) ?? 0) + 1);
      if (ownViolations.has(rel)) categories.D.push(rel);
      else if (isFullBarrel(rel)) categories.fullBarrels.push(rel);
      else if (reachedRoots.length === 0) categories.A.push(rel);
      else if (reachedRoots.every((r) => bRoots.has(r))) categories.B.push(rel);
      else categories.C.push(rel);
    }
    for (const list of Object.values(categories)) list.sort();

    const roots = [...rootCounts]
      .map(([file, count]) => ({ file, count }))
      .sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : 1));
    return {
      totalFiles: files.length,
      markedFiles: files.length - unmarked.length,
      unmarkedFiles: unmarked.length,
      testOnlyUnmarked: unmarked.length - product.length,
      productUnmarked: product.length,
      categories,
      ownViolations: Object.fromEntries(
        categories.D.map((rel) => [rel, ownViolations.get(rel)]),
      ),
      roots,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const options = { top: 15, json: false, coverage: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--coverage") options.coverage = true;
    else if (arg === "--top") {
      const raw = argv[++i];
      if (raw === undefined) {
        throw new Error("--top needs a non-negative integer, got no value");
      }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`--top needs a non-negative integer, got ${raw}`);
      }
      options.top = n;
    } else {
      throw new Error(
        `unknown option ${arg} (usage: sans-io:inventory [--top <n>] [--json] [--coverage])`,
      );
    }
  }
  return options;
}

const CATEGORY_TITLES = {
  A: "A: runtime closure has no D file (only scriptc can block it)",
  B: "B: only D files in the closure are common/src/{event,log,network,promise,transport}.ts",
  fullBarrels:
    "full barrels (common/src/index.ts, <pkg>/src/imports/common.ts; not in A–C)",
  C: "C: no own violation, closure reaches another D file",
  D: "D: own violation",
};

function printText(result, { top, coverage }) {
  const { categories } = result;
  console.log(
    `packages/*/src: ${result.totalFiles} file(s), marked ${result.markedFiles}, unmarked ${result.unmarkedFiles} (test-only packages/pbt ${result.testOnlyUnmarked}), unmarked product files ${result.productUnmarked}`,
  );
  console.log(
    `A ${categories.A.length}, B ${categories.B.length} (+ full barrels ${categories.fullBarrels.length}), C ${categories.C.length}, D ${categories.D.length}`,
  );
  for (const key of ["A", "B", "fullBarrels", "C", "D"]) {
    console.log(`\n${CATEGORY_TITLES[key]} — ${categories[key].length}`);
    for (const rel of categories[key]) {
      const diags = coverage?.get(rel);
      console.log(
        `  ${rel}${diags ? ` (coverage errors: ${diags.length})` : ""}`,
      );
      for (const d of diags ?? []) console.log(`    ${d}`);
    }
  }
  console.log(
    `\nroots by unmarked product files reaching them (of ${result.productUnmarked}, the root itself included), top ${top}:`,
  );
  for (const { file, count } of result.roots.slice(0, top)) {
    console.log(`  ${String(count).padStart(4)}  ${file}`);
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`sans-io:inventory: ${error.message}`);
    process.exit(2);
  }
  // scriptc を使う部分は Node 24+ が要るので、--coverage のときだけ読み込む
  let scriptc;
  if (options.coverage) {
    scriptc = await import("./scriptc.mjs");
    const { MIN_NODE_MAJOR, SCRIPTC_VERSION } = scriptc;
    const major = Number(process.versions.node.split(".")[0]);
    if (major < MIN_NODE_MAJOR) {
      console.error(
        `sans-io:inventory --coverage requires Node.js ${MIN_NODE_MAJOR}+ (scriptc@${SCRIPTC_VERSION} needs it); current is ${process.version}. Run without --coverage or switch Node.js.`,
      );
      process.exit(1);
    }
  }

  const result = takeInventory();

  let coverageByFile;
  if (scriptc) {
    const targets = [...result.categories.A, ...result.categories.B];
    const limit = Math.max(1, Math.min(8, os.availableParallelism()));
    const problems = await scriptc.mapLimit(targets, limit, (rel) =>
      scriptc.coverage(path.join(repositoryRoot, rel)),
    );
    coverageByFile = new Map(targets.map((rel, i) => [rel, problems[i]]));
  }

  if (options.json) {
    const out = { ...result, roots: result.roots.slice(0, options.top) };
    if (coverageByFile) out.coverage = Object.fromEntries(coverageByFile);
    console.log(JSON.stringify(out, null, 2));
  } else {
    printText(result, { top: options.top, coverage: coverageByFile });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
