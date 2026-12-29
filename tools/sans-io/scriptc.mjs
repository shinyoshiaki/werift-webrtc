// scriptc build check for `// werift:sans-io` modules (Node.js 24+; CI runs it in
// .github/workflows/sans-io-scriptc.yml, which keys the npx cache by SCRIPTC_VERSION).
//
//   npm run sans-io:scriptc
//   npm run sans-io:scriptc -- --bisect <pkg>
//
// 1. runs the static check (check.mjs) and stops if it fails,
// 2. `scriptc coverage --tier static-only` on every marked file and facade entry
//    (no blocker in reached or unreached code, no crash),
// 3. checks that each package facade references every runtime export declared
//    in its marked files (or lists the export with a reason in
//    scriptc/<pkg>.allow.json), and that nothing unmarked is reached,
// 4. `scriptc build --lib` smoke per package into os.tmpdir(),
// 5. runs the facade exports marked `"run": true` in `<pkg>.exports.json` from
//    C, linked against that archive: code can pass 2 and 4 and still trap when
//    it runs (docs/design/sans-io-followup-plan.md 4). Such an export has no
//    parameters and returns "" when it behaves as in JavaScript, else what
//    went wrong. Without a C compiler the step is skipped with a message,
//    except in CI (`CI` set), where that is a failure.
//
// With `--bisect <pkg>`, binary-splits that package's facade exports through
// `scriptc build --lib --profile` to print a 1-minimal failing export set and
// its diagnostics.
//
// scriptc is fetched with `npx --yes scriptc@SCRIPTC_VERSION` (about 550MB on the
// first run); it is intentionally not a devDependency.

import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { checkSansIo, repositoryRoot, runtimeClosure } from "./check.mjs";

/**
 * scriptc version used for verification. Bump deliberately; diagnostics change between releases.
 * Keep this one-line form: sans-io-scriptc.yml reads it with sed for the npx cache key.
 */
export const SCRIPTC_VERSION = "0.6.0";

const TS_OPTIONS = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  lib: ["lib.esnext.d.ts"],
};

/** Node.js major version scriptc@SCRIPTC_VERSION needs. */
export const MIN_NODE_MAJOR = 24;
const facadeDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "scriptc",
);
const rel = (p) => path.relative(repositoryRoot, p).split(path.sep).join("/");

/** Package directory name (`packages/<pkg>/…`) of a repository file. */
const packageOf = (file, rootDir = repositoryRoot) =>
  path.relative(rootDir, file).split(path.sep)[1];

/** Repository-relative POSIX path. */
const relativeTo = (rootDir, file) =>
  path.relative(rootDir, file).split(path.sep).join("/");

/** C identifier fragment for a package name (`ice-server` -> `ice_server`). */
const abiName = (pkg) => pkg.replace(/[^A-Za-z0-9]/g, "_");

/**
 * Runs `npx --yes scriptc@SCRIPTC_VERSION <args>` in the repository root, with
 * `env` added to the environment (`SCRIPTC_TARGET` of a cross build).
 */
export function runScriptc(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      "npx",
      ["--yes", `scriptc@${SCRIPTC_VERSION}`, ...args],
      {
        cwd: repositoryRoot,
        env: { ...process.env, ...env },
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

/** Resolves a TypeScript symbol through alias (`import` / re-export) chains. */
function unaliasSymbol(checker, symbol) {
  let current = symbol;
  const seen = new Set();
  while (
    current &&
    current.flags & ts.SymbolFlags.Alias &&
    !seen.has(current)
  ) {
    seen.add(current);
    const next = checker.getAliasedSymbol(current);
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function isRuntimeValueSymbol(checker, symbol) {
  return !!(unaliasSymbol(checker, symbol).flags & ts.SymbolFlags.Value);
}

/** Creates the TypeScript program used to resolve facade export references. */
export function createFacadeProgram({ entries, markedFiles }) {
  return ts.createProgram({
    rootNames: [...entries, ...markedFiles].map((file) => path.resolve(file)),
    options: TS_OPTIONS,
  });
}

/** Runtime exports declared in `sourceFile` (re-exports belong to their origin). */
function ownRuntimeExports(checker, sourceFile) {
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) return [];
  const exports = [];
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol = unaliasSymbol(checker, exported);
    if (!(symbol.flags & ts.SymbolFlags.Value)) continue;
    const declaredHere = (symbol.declarations ?? []).some(
      (declaration) => declaration.getSourceFile() === sourceFile,
    );
    if (declaredHere) exports.push({ name: exported.name, symbol });
  }
  return exports;
}

/**
 * Runtime symbols referenced by `entryFile` and, transitively, by declarations
 * in marked files reachable from those references.
 */
function collectReferencedSymbols(program, checker, entryFile, markedSet) {
  const refs = new Set();
  const stack = [];
  const seenSymbols = new Set();
  const seenNodes = new Set();
  const addSymbol = (symbol) => {
    const target = unaliasSymbol(checker, symbol);
    if (!(target.flags & ts.SymbolFlags.Value)) return;
    refs.add(target);
    if (
      !seenSymbols.has(target) &&
      (target.declarations ?? []).some((declaration) =>
        markedSet.has(path.resolve(declaration.getSourceFile().fileName)),
      )
    ) {
      stack.push(target);
    }
  };
  const visit = (node) => {
    if (!node || seenNodes.has(node)) return;
    seenNodes.add(node);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isExpressionWithTypeArguments(node)) {
      const heritage = node.parent;
      if (
        heritage &&
        ts.isHeritageClause(heritage) &&
        heritage.token === ts.SyntaxKind.ExtendsKeyword
      ) {
        visit(node.expression);
      }
      return;
    }
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const symbol =
        parent &&
        ts.isShorthandPropertyAssignment(parent) &&
        parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(parent)
          : checker.getSymbolAtLocation(node);
      if (symbol) addSymbol(symbol);
      return;
    }
    ts.forEachChild(node, visit);
  };
  const entrySf =
    program.getSourceFile(entryFile) ??
    program.getSourceFile(path.resolve(entryFile));
  if (!entrySf) return refs;
  ts.forEachChild(entrySf, visit);
  while (stack.length > 0) {
    const symbol = stack.pop();
    if (seenSymbols.has(symbol)) continue;
    seenSymbols.add(symbol);
    for (const declaration of symbol.declarations ?? []) {
      const file = path.resolve(declaration.getSourceFile().fileName);
      if (markedSet.has(file)) visit(declaration);
    }
  }
  return refs;
}

/**
 * Reads `<pkg>.allow.json`: a JSON object mapping
 * `"<repository-relative file>#<runtime export>"` to a non-empty reason.
 */
export function readExportAllowlist(allowlistFile, rootDir = repositoryRoot) {
  const entries = new Map();
  const problems = [];
  if (!allowlistFile || !existsSync(allowlistFile)) {
    return { entries, problems };
  }
  const allowlistRel = relativeTo(rootDir, allowlistFile);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(allowlistFile, "utf8"));
  } catch (error) {
    return {
      entries,
      problems: [`${allowlistRel}: invalid JSON (${error.message})`],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      entries,
      problems: [`${allowlistRel}: expected a JSON object of key -> reason`],
    };
  }
  for (const [key, reason] of Object.entries(parsed)) {
    if (typeof reason !== "string" || reason.trim() === "") {
      problems.push(
        `${allowlistRel}: allowlist entry ${JSON.stringify(key)} needs a non-empty reason string`,
      );
      continue;
    }
    entries.set(key, reason);
  }
  return { entries, problems };
}

/**
 * Facade checks:
 * - nothing unmarked is reached at runtime,
 * - every runtime export declared in a marked file of `pkg` is referenced by
 *   the package facade (directly or through marked declarations), unless the
 *   export has a reason in the package allowlist.
 */
export function checkFacade({
  rootDir = repositoryRoot,
  pkg,
  entry,
  markedFiles,
  program,
  allowlistFile = path.join(facadeDir, `${pkg}.allow.json`),
}) {
  const problems = [];
  const markedSet = new Set(markedFiles.map((file) => path.resolve(file)));
  const entryAbs = path.resolve(entry);
  for (const file of runtimeClosure(entryAbs)) {
    if (file !== entryAbs && !markedSet.has(path.resolve(file))) {
      problems.push(
        `facade imports non-Sans-I/O module ${relativeTo(rootDir, file)} at runtime`,
      );
    }
  }
  const tsProgram =
    program ?? createFacadeProgram({ entries: [entryAbs], markedFiles });
  const checker = tsProgram.getTypeChecker();
  const refs = collectReferencedSymbols(
    tsProgram,
    checker,
    entryAbs,
    markedSet,
  );
  const allowlist = readExportAllowlist(allowlistFile, rootDir);
  problems.push(...allowlist.problems);
  const allowlistRel = relativeTo(rootDir, allowlistFile);
  const knownKeys = new Set();
  for (const file of markedFiles) {
    if (packageOf(file, rootDir) !== pkg) continue;
    const sourceFile = tsProgram.getSourceFile(path.resolve(file));
    if (!sourceFile) continue;
    const relFile = relativeTo(rootDir, file);
    for (const exported of ownRuntimeExports(checker, sourceFile)) {
      const key = `${relFile}#${exported.name}`;
      knownKeys.add(key);
      const referenced = refs.has(exported.symbol);
      const allowed = allowlist.entries.has(key);
      if (referenced && allowed) {
        problems.push(
          `${allowlistRel}: allowlist entry ${JSON.stringify(key)} is referenced by the facade; remove it`,
        );
        continue;
      }
      if (referenced || allowed) continue;
      problems.push(
        `facade does not reference runtime export \`${exported.name}\` of ${relFile} (call it from the facade or add a reason to ${allowlistRel})`,
      );
    }
  }
  for (const key of allowlist.entries.keys()) {
    if (!knownKeys.has(key)) {
      problems.push(
        `${allowlistRel}: allowlist entry ${JSON.stringify(key)} does not match a runtime export of packages/${pkg}/src`,
      );
    }
  }
  return problems;
}

/** Reads and validates a package facade's `<pkg>.exports.json`. */
export function readExportsList(pkg, exportsFile) {
  let exportsList;
  try {
    exportsList = JSON.parse(readFileSync(exportsFile, "utf8"));
  } catch (error) {
    return {
      exportsList: null,
      problems: [`${rel(exportsFile)}: invalid JSON (${error.message})`],
    };
  }
  if (!Array.isArray(exportsList)) {
    return {
      exportsList: null,
      problems: [`${rel(exportsFile)}: expected a JSON array of exports`],
    };
  }
  const prefix = `werift_${abiName(pkg)}_`;
  const problems = [];
  for (let index = 0; index < exportsList.length; index++) {
    const entry = exportsList[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(
        `${rel(exportsFile)}: export[${index}] must be an object with string \`export\` and \`symbol\``,
      );
      continue;
    }
    if (typeof entry.export !== "string" || entry.export.length === 0) {
      problems.push(
        `${rel(exportsFile)}: export[${index}] must have a non-empty string \`export\``,
      );
    }
    if (typeof entry.symbol !== "string" || entry.symbol.length === 0) {
      problems.push(
        `${rel(exportsFile)}: export[${index}] must have a non-empty string \`symbol\``,
      );
      continue;
    }
    if (!entry.symbol.startsWith(prefix)) {
      problems.push(
        `${rel(exportsFile)}: symbol ${entry.symbol} must start with ${prefix}`,
      );
    }
    if (
      entry.run !== undefined &&
      (entry.run !== true ||
        entry.returns !== "string" ||
        !Array.isArray(entry.params) ||
        entry.params.length > 0)
    ) {
      problems.push(
        `${rel(exportsFile)}: ${entry.symbol}: \`run\` must be true, on an export without parameters that returns a string`,
      );
    }
  }
  return { exportsList, problems };
}

/** Builds a profile for `exportsList` and returns it as a static archive. */
export async function buildFacadeProfile({
  pkg,
  entry,
  exportsList,
  outDir,
  runner = runScriptc,
}) {
  const prefix = `werift_${abiName(pkg)}_`;
  const profile = {
    profile_format: 1,
    name: `werift_${abiName(pkg)}`,
    emission: "llvm",
    entry,
    abi: {
      prefix,
      init_symbol: `${prefix}init`,
      sink_register_symbol: `${prefix}sink`,
      result_reset_symbol: `${prefix}reset`,
    },
    // `run` is ours (runFacadeChecks), not a field of the scriptc profile.
    exports: exportsList.map(({ run, ...entry }) => entry),
  };
  const profileFile = path.join(outDir, `${pkg}.profile.json`);
  const archive = path.join(outDir, `${pkg}.lib.a`);
  writeFileSync(profileFile, `${JSON.stringify(profile, null, 2)}\n`);
  if (existsSync(archive)) unlinkSync(archive);
  const result = await runner([
    "build",
    "--lib",
    "--profile",
    profileFile,
    "-o",
    archive,
  ]);
  const produced = existsSync(archive) && statSync(archive).size > 0;
  let problem = null;
  if (result.code !== 0) {
    problem = `scriptc build --lib failed (exit ${result.code ?? result.signal}):\n${stripNpmNoise(result.stdout + result.stderr)}`;
  } else if (!produced) {
    problem = `scriptc build --lib did not produce ${path.basename(archive)}`;
  }
  return {
    ok: problem === null,
    problems: problem ? [problem] : [],
    result,
    profileFile,
    archive,
  };
}

/** Memory (bytes) and time (ms) one run check may use. */
const RUN_MEMORY_LIMIT = 2 * 1024 ** 3;
const RUN_TIMEOUT_MS = 30_000;

/** The C program that calls the export named by its argument. */
function runCheckSource(prefix, symbols) {
  return `#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>

void ${prefix}init(void);
void ${prefix}reset(void);
void ${prefix}sink(void (*)(void *, const uint8_t *, size_t, uint64_t), void *);
${symbols.map((symbol) => `void ${symbol}(uint8_t **, int64_t *);`).join("\n")}

static int trapped = 0;
static void on_trap(void *context, const uint8_t *message, size_t length,
                    uint64_t address) {
  (void)context;
  (void)address;
  trapped = 1;
  printf("trap: %.*s\\n", (int)length, (const char *)message);
  fflush(stdout);
}

int main(int argc, char **argv) {
  struct rlimit limit = {${RUN_MEMORY_LIMIT}UL, ${RUN_MEMORY_LIMIT}UL};
  uint8_t *out = NULL;
  int64_t length = 0;
  if (argc < 2) return 2;
  setrlimit(RLIMIT_AS, &limit);
  ${prefix}sink(on_trap, NULL);
  ${prefix}init();
${symbols
  .map(
    (symbol) =>
      `  if (!strcmp(argv[1], "${symbol}")) ${symbol}(&out, &length);`,
  )
  .join("\n")}
  if (trapped) return 3;
  if (length > 0) {
    printf("%.*s\\n", (int)length, (const char *)out);
    return 1;
  }
  ${prefix}reset();
  printf("ok\\n");
  return 0;
}
`;
}

/** Runs a program; never rejects. `code` is null when it could not start. */
function run(command, args, timeout) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          code: error
            ? typeof error.code === "number"
              ? error.code
              : null
            : 0,
          signal: error?.signal ?? null,
          killed: error?.killed ?? false,
          missing: error?.code === "ENOENT",
          // scriptc separates the parts of a trap with control characters.
          output: `${stdout}${stderr}`
            .replaceAll("\x01", "")
            .replaceAll("\x1f", " ")
            .trim(),
        }),
    );
  });
}

/** `CC` may name a wrapper or options too, as in make: "ccache gcc". */
export const splitCommand = (command) => command.trim().split(/\s+/);

/** The C compiler (`CC`, else `cc`), or null when there is none. */
export async function findCompiler(env = process.env) {
  const compiler = env.CC || "cc";
  const [command, ...args] = splitCommand(compiler);
  const { code } = await run(command, [...args, "--version"], 30_000);
  return code === 0 ? compiler : null;
}

/**
 * Links `archive` into a C program and calls the exports marked `run`, each in
 * a process of its own with a memory and a time limit. Returns a list of
 * problem strings.
 */
export async function runFacadeChecks({
  pkg,
  exportsList,
  archive,
  outDir,
  compiler,
  timeout = RUN_TIMEOUT_MS,
}) {
  const symbols = exportsList
    .filter((entry) => entry.run)
    .map((entry) => entry.symbol);
  if (symbols.length === 0) return [];
  const source = path.join(outDir, `${pkg}.run.c`);
  const program = path.join(outDir, `${pkg}.run`);
  writeFileSync(source, runCheckSource(`werift_${abiName(pkg)}_`, symbols));
  const [command, ...args] = splitCommand(compiler);
  const compiled = await run(
    command,
    [
      ...[...args, "-O1", "-o", program, source, archive],
      ...["-lm", "-lpthread", "-ldl"],
    ],
    120_000,
  );
  if (compiled.code !== 0) {
    return [`could not link the run checks:\n${compiled.output}`];
  }
  const problems = [];
  for (const symbol of symbols) {
    const result = await run(program, [symbol], timeout);
    // "ok" も確かめる: 何も呼ばれずに終わった実行を成功にしない
    if (result.code === 0 && result.output === "ok") continue;
    const how = result.killed
      ? `no result within ${timeout} ms`
      : result.signal
        ? `killed by ${result.signal}`
        : `exit ${result.code}`;
    problems.push(`${symbol} (${how}): ${result.output || "no output"}`);
  }
  return problems;
}

/**
 * Builds the facade as a static archive and runs its run checks (when there is
 * a `compiler`); returns the problem strings of both.
 */
async function libSmoke(pkg, entry, exportsFile, outDir, compiler) {
  const { exportsList, problems } = readExportsList(pkg, exportsFile);
  if (problems.length > 0 || !exportsList) return { built: problems, ran: [] };
  const { archive, problems: built } = await buildFacadeProfile({
    pkg,
    entry,
    exportsList,
    outDir,
  });
  const ran =
    built.length === 0 && compiler
      ? await runFacadeChecks({ pkg, exportsList, archive, outDir, compiler })
      : [];
  return { built, ran };
}

/**
 * Finds a 1-minimal failing subset of `items` by splitting the export list and
 * then removing chunks (ddmin). `probe(subset)` returns `{ ok, ... }` and
 * should be monotonic (a failing subset stays failing in a superset), as
 * `scriptc build --lib` is for extra exports.
 */
export async function findMinimalFailingExports(items, probe) {
  if (items.length === 0) return { minimal: [], failure: null, builds: 0 };
  const cache = new Map();
  let builds = 0;
  const keyOf = (subset) =>
    subset
      .map((item) =>
        typeof item === "string"
          ? item
          : (item.symbol ?? item.export ?? JSON.stringify(item)),
      )
      .join("\u0000");
  const test = async (subset) => {
    const key = keyOf(subset);
    if (cache.has(key)) return cache.get(key);
    builds++;
    const result = await probe(subset);
    cache.set(key, result);
    return result;
  };
  const full = await test(items);
  if (full.ok) return { minimal: [], failure: null, builds };

  let current = items.slice();
  let currentResult = full;
  // 2 分探索: 片方の半分が落ちるならその半分に絞る
  while (current.length > 1) {
    const mid = Math.floor(current.length / 2);
    const left = current.slice(0, mid);
    const right = current.slice(mid);
    const leftResult = await test(left);
    if (!leftResult.ok) {
      current = left;
      currentResult = leftResult;
      continue;
    }
    const rightResult = await test(right);
    if (!rightResult.ok) {
      current = right;
      currentResult = rightResult;
      continue;
    }
    break;
  }
  // 両半分が単独で通る組み合わせ依存に備え、チャンクを除いて 1-minimal にする
  let chunks = 2;
  while (current.length > 1) {
    const chunkSize = Math.ceil(current.length / chunks);
    let reduced = false;
    for (let start = 0; start < current.length; start += chunkSize) {
      const chunk = new Set(current.slice(start, start + chunkSize));
      const complement = current.filter((item) => !chunk.has(item));
      if (complement.length === 0) continue;
      const result = await test(complement);
      if (!result.ok) {
        current = complement;
        currentResult = result;
        chunks = Math.max(2, chunks - 1);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (chunks >= current.length) break;
      chunks = Math.min(current.length, chunks * 2);
    }
  }
  return { minimal: current, failure: currentResult, builds };
}

/** Parses `sans-io:scriptc` arguments. */
export function parseScriptcArgs(argv) {
  const options = { bisect: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bisect") {
      const pkg = argv[++i];
      if (!pkg || pkg.startsWith("--")) {
        throw new Error("--bisect needs a package name");
      }
      options.bisect = pkg;
    } else if (arg.startsWith("--bisect=")) {
      const pkg = arg.slice("--bisect=".length);
      if (!pkg) throw new Error("--bisect needs a package name");
      options.bisect = pkg;
    } else {
      throw new Error(
        `unknown option ${arg} (usage: sans-io:scriptc [--bisect <pkg>])`,
      );
    }
  }
  return options;
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < MIN_NODE_MAJOR) {
    console.error(
      `sans-io:scriptc requires Node.js ${MIN_NODE_MAJOR}+ (scriptc@${SCRIPTC_VERSION} needs it); current is ${process.version}. Switch Node.js and rerun.`,
    );
    process.exit(1);
  }
  let options;
  try {
    options = parseScriptcArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`sans-io:scriptc: ${error.message}`);
    process.exit(2);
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

  const packages = [
    ...new Set(markedFiles.map((file) => packageOf(file))),
  ].sort();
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
    facades.push({ pkg, entry, exportsFile });
  }
  const facadeProgram = createFacadeProgram({
    entries: facades.map((facade) => facade.entry),
    markedFiles,
  });
  for (const facade of facades) {
    const allowlistFile = path.join(facadeDir, `${facade.pkg}.allow.json`);
    fail(
      rel(facade.entry),
      checkFacade({
        pkg: facade.pkg,
        entry: facade.entry,
        markedFiles,
        program: facadeProgram,
        allowlistFile,
      }),
    );
  }
  // マーカーのないパッケージに facade が残っていると、検査されずに古くなる
  for (const pkg of facadePackagesOnDisk()) {
    if (packages.includes(pkg)) continue;
    fail(`tools/sans-io/scriptc/${pkg}.*`, [
      `facade of a package without marked files; remove it or mark a file in packages/${pkg}/src`,
    ]);
  }

  if (options.bisect) {
    const pkg = options.bisect;
    const facade = facades.find((candidate) => candidate.pkg === pkg);
    if (!facade) {
      console.error(
        `sans-io:scriptc --bisect: no facade for package ${pkg} (packages: ${packages.join(", ")})`,
      );
      process.exit(2);
    }
    if (failures.length > 0) {
      for (const failure of failures) console.error(failure);
      console.error(
        `sans-io:scriptc --bisect: fix ${failures.length} facade/static check problem(s) first`,
      );
      process.exit(1);
    }
    const { exportsList, problems } = readExportsList(pkg, facade.exportsFile);
    if (problems.length > 0 || !exportsList) {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
    const outDir = mkdtempSync(
      path.join(os.tmpdir(), "werift-sans-io-scriptc-bisect-"),
    );
    try {
      const outcome = await findMinimalFailingExports(exportsList, (subset) =>
        buildFacadeProfile({
          pkg,
          entry: facade.entry,
          exportsList: subset,
          outDir,
        }),
      );
      if (!outcome.failure) {
        console.log(
          `sans-io:scriptc --bisect ${pkg}: OK — all ${exportsList.length} export(s) build in ${outcome.builds} build(s)`,
        );
        return;
      }
      console.log(
        `sans-io:scriptc --bisect ${pkg}: ${outcome.builds} build(s), minimal failing export(s): ${outcome.minimal.map((entry) => entry.export).join(", ")}`,
      );
      for (const problem of outcome.failure.problems) {
        console.error(problem);
      }
      process.exitCode = 1;
      return;
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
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

  // 4. --lib smoke と 5. C からの実行
  const compiler = await findCompiler();
  if (!compiler) {
    const message =
      "no C compiler (cc, or the one in CC): the run checks of the facades cannot run";
    if (process.env.CI) fail("run checks", [message]);
    else console.warn(`sans-io:scriptc: SKIPPED — ${message}`);
  }
  const outDir = mkdtempSync(path.join(os.tmpdir(), "werift-sans-io-scriptc-"));
  try {
    console.log(
      `sans-io:scriptc: scriptc build --lib for ${facades.map((f) => f.pkg).join(", ")}…`,
    );
    const libResults = await mapLimit(facades, limit, (f) =>
      libSmoke(f.pkg, f.entry, f.exportsFile, outDir, compiler),
    );
    facades.forEach((f, i) => {
      fail(`${f.pkg} --lib`, libResults[i].built);
      fail(`${f.pkg} run`, libResults[i].ran);
    });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    for (const f of failures) console.error(f);
    console.error(`sans-io:scriptc: ${failures.length} problem(s)`);
    process.exit(1);
  }
  console.log(
    `sans-io:scriptc: OK — ${markedFiles.length} marked file(s), coverage blockers 0, run checks ${compiler ? "OK" : "SKIPPED"}, --lib archives: ${facades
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
