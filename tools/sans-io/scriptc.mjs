// scriptc build check for `// werift:sans-io` modules (Node.js 24+; CI runs it in
// .github/workflows/sans-io-scriptc.yml, which keys the npx cache by SCRIPTC_VERSION).
//
//   npm run sans-io:scriptc
//
// 1. runs the static check (check.mjs) and stops if it fails,
// 2. `scriptc coverage --tier static-only` on every marked file and facade entry
//    (no blocker in reached or unreached code, no crash),
// 3. checks that each package facade (scriptc/<pkg>.entry.mts) imports every
//    marked file with runtime exports and nothing unmarked,
// 4. `scriptc build --lib` smoke per package into os.tmpdir().
//
// scriptc is fetched with `npx --yes scriptc@SCRIPTC_VERSION` (about 550MB on the
// first run); it is intentionally not a devDependency.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSansIo,
  fileHasRuntimeExports,
  repositoryRoot,
  runtimeClosure,
} from "./check.mjs";

/**
 * scriptc version used for verification. Bump deliberately; diagnostics change between releases.
 * Keep this one-line form: sans-io-scriptc.yml reads it with sed for the npx cache key.
 */
export const SCRIPTC_VERSION = "0.6.0";

/** Node.js major version scriptc@SCRIPTC_VERSION needs. */
export const MIN_NODE_MAJOR = 24;
const facadeDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "scriptc",
);
const rel = (p) => path.relative(repositoryRoot, p).split(path.sep).join("/");

/** Package directory name (`packages/<pkg>/…`) of a repository file. */
const packageOf = (file) => rel(file).split("/")[1];

/** C identifier fragment for a package name (`ice-server` -> `ice_server`). */
const abiName = (pkg) => pkg.replace(/[^A-Za-z0-9]/g, "_");

/** Runs `npx --yes scriptc@SCRIPTC_VERSION <args>` in the repository root. */
export function runScriptc(args) {
  return new Promise((resolve) => {
    const child = spawn(
      "npx",
      ["--yes", `scriptc@${SCRIPTC_VERSION}`, ...args],
      {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    // npx が起動できない（PATH にない）と close の前に error が来るので、どちらか先の 1 回だけ返す
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on("error", (error) =>
      settle({
        code: null,
        signal: null,
        error,
        stdout,
        stderr: `${stderr}failed to start npx: ${error.message}\n`,
      }),
    );
    child.on("close", (code, signal) =>
      settle({ code, signal, stdout, stderr }),
    );
  });
}

/** Packages that have a facade file in `scriptc/` (`<pkg>.entry.mts` or `<pkg>.exports.json`). */
function facadePackagesOnDisk() {
  const pkgs = new Set();
  for (const name of readdirSync(facadeDir)) {
    const match = /^(.+)\.(entry\.mts|exports\.json)$/.exec(name);
    if (match) pkgs.add(match[1]);
  }
  return [...pkgs].sort();
}

/** Maps `items` through async `fn` with at most `limit` calls in flight. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
}

const stripNpmNoise = (text) =>
  text
    .split("\n")
    .filter((l) => !l.startsWith("npm warn") && l.trim() !== "")
    .join("\n");

/**
 * Runs static-only coverage on one file; returns a list of problem strings
 * (`<code> [<scope>] <file>:<line>: <message>` per error diagnostic).
 */
export async function coverage(file) {
  const result = await runScriptc([
    "coverage",
    "--tier",
    "static-only",
    "--fail-on",
    "blockers",
    "--print",
    "diagnostics",
    file,
  ]);
  const problems = [];
  if (result.signal || (result.code !== 0 && result.code !== 1)) {
    problems.push(`scriptc crashed (exit ${result.code ?? result.signal})`);
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    problems.push(
      `no diagnostics JSON: ${stripNpmNoise(result.stderr).slice(0, 2000)}`,
    );
    return problems;
  }
  for (const group of report.groups ?? []) {
    if (group.severity !== "error") continue;
    const at = group.primary
      ? `${rel(group.primary.file)}:${group.primary.line}`
      : "?";
    problems.push(`${group.code} [${group.scope}] ${at}: ${group.message}`);
  }
  if (result.code !== 0 && problems.length === 0) {
    problems.push(
      `coverage exited ${result.code} (success=${report.success}, phase=${report.phase})`,
    );
  }
  return problems;
}

/** Facade checks: every marked file with runtime exports is reached, nothing unmarked is. */
function checkFacade(pkg, entry, markedFiles) {
  const problems = [];
  const marked = new Set(markedFiles);
  const closure = runtimeClosure(entry);
  for (const file of closure) {
    if (file !== entry && !marked.has(file)) {
      problems.push(
        `facade imports non-Sans-I/O module ${rel(file)} at runtime`,
      );
    }
  }
  for (const file of markedFiles) {
    if (packageOf(file) !== pkg) continue;
    if (!closure.has(file) && fileHasRuntimeExports(file)) {
      problems.push(
        `facade does not import ${rel(file)} (it has runtime exports)`,
      );
    }
  }
  return problems;
}

/** Builds the facade as a static archive; returns a list of problem strings. */
async function libSmoke(pkg, entry, exportsFile, outDir) {
  const prefix = `werift_${abiName(pkg)}_`;
  let exportsList;
  try {
    exportsList = JSON.parse(readFileSync(exportsFile, "utf8"));
  } catch (error) {
    return [`${rel(exportsFile)}: invalid JSON (${error.message})`];
  }
  const problems = [];
  for (const e of exportsList) {
    if (!e.symbol.startsWith(prefix)) {
      problems.push(
        `${rel(exportsFile)}: symbol ${e.symbol} must start with ${prefix}`,
      );
    }
  }
  if (problems.length > 0) return problems;
  const profile = {
    profile_format: 1,
    name: `werift_${abiName(pkg)}`,
    emission: "llvm",
    entry,
    abi: {
      prefix,
      init_symbol: `${prefix}init`,
      sink_register_symbol: `${prefix}sink`,
    },
    exports: exportsList,
  };
  const profileFile = path.join(outDir, `${pkg}.profile.json`);
  const archive = path.join(outDir, `${pkg}.lib.a`);
  writeFileSync(profileFile, `${JSON.stringify(profile, null, 2)}\n`);
  const result = await runScriptc([
    "build",
    "--lib",
    "--profile",
    profileFile,
    "-o",
    archive,
  ]);
  if (result.code !== 0) {
    problems.push(
      `scriptc build --lib failed (exit ${result.code ?? result.signal}):\n${stripNpmNoise(result.stdout + result.stderr)}`,
    );
  } else if (!existsSync(archive) || statSync(archive).size === 0) {
    problems.push(
      `scriptc build --lib did not produce ${path.basename(archive)}`,
    );
  }
  return problems;
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < MIN_NODE_MAJOR) {
    console.error(
      `sans-io:scriptc requires Node.js ${MIN_NODE_MAJOR}+ (scriptc@${SCRIPTC_VERSION} needs it); current is ${process.version}. Switch Node.js and rerun.`,
    );
    process.exit(1);
  }

  // 1. 静的検査
  const { markedFiles, violations } = checkSansIo();
  if (violations.length > 0) {
    for (const v of violations)
      console.error(`${v.file}:${v.line}: ${v.reason}`);
    console.error(
      "sans-io:scriptc: static check failed; fix it first (npm run sans-io:check)",
    );
    process.exit(1);
  }

  const packages = [...new Set(markedFiles.map(packageOf))].sort();
  const failures = [];
  const fail = (scope, problems) => {
    for (const p of problems) failures.push(`${scope}: ${p}`);
  };

  // 3. facade の網羅（scriptc を呼ぶ前に安く判定する）
  const facades = [];
  for (const pkg of packages) {
    const entry = path.join(facadeDir, `${pkg}.entry.mts`);
    const exportsFile = path.join(facadeDir, `${pkg}.exports.json`);
    if (!existsSync(entry) || !existsSync(exportsFile)) {
      fail(pkg, [`missing ${rel(entry)} or ${rel(exportsFile)}`]);
      continue;
    }
    fail(rel(entry), checkFacade(pkg, entry, markedFiles));
    facades.push({ pkg, entry, exportsFile });
  }
  // マーカーのないパッケージに facade が残っていると、検査されずに古くなる
  for (const pkg of facadePackagesOnDisk()) {
    if (packages.includes(pkg)) continue;
    fail(`tools/sans-io/scriptc/${pkg}.*`, [
      `facade of a package without marked files; remove it or mark a file in packages/${pkg}/src`,
    ]);
  }

  // npx のキャッシュが空のとき並列起動が同時にインストールして競合しないよう、先に 1 回だけ直列に起動する
  const warmUp = await runScriptc(["--version"]);
  if (warmUp.code !== 0) {
    console.error(warmUp.stderr || warmUp.stdout);
    console.error(
      `sans-io:scriptc: could not start scriptc@${SCRIPTC_VERSION} (${warmUp.error ? warmUp.error.message : `npx exit ${warmUp.code ?? warmUp.signal}`})`,
    );
    process.exit(1);
  }

  // 2. coverage（マーカー付きファイルと facade エントリ）
  const targets = [...markedFiles, ...facades.map((f) => f.entry)];
  console.log(
    `sans-io:scriptc: scriptc@${SCRIPTC_VERSION} coverage --tier static-only on ${targets.length} file(s)…`,
  );
  const limit = Math.max(1, Math.min(8, os.availableParallelism()));
  const coverageResults = await mapLimit(targets, limit, coverage);
  targets.forEach((file, i) => fail(rel(file), coverageResults[i]));

  // 4. --lib smoke
  const outDir = mkdtempSync(path.join(os.tmpdir(), "werift-sans-io-scriptc-"));
  try {
    console.log(
      `sans-io:scriptc: scriptc build --lib for ${facades.map((f) => f.pkg).join(", ")}…`,
    );
    const libResults = await mapLimit(facades, limit, (f) =>
      libSmoke(f.pkg, f.entry, f.exportsFile, outDir),
    );
    facades.forEach((f, i) => fail(`${f.pkg} --lib`, libResults[i]));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    for (const f of failures) console.error(f);
    console.error(`sans-io:scriptc: ${failures.length} problem(s)`);
    process.exit(1);
  }
  console.log(
    `sans-io:scriptc: OK — ${markedFiles.length} marked file(s), coverage blockers 0, --lib archives: ${facades
      .map((f) => `${f.pkg}.lib.a`)
      .join(", ")}`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
