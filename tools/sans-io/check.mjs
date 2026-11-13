// Static checker for `// werift:sans-io` modules (see root AGENTS.md "Sans-I/O modules").
//
// It runs without scriptc and without a TypeScript runner: plain `node` plus the
// root `typescript` devDependency. It checks:
//   1. marker placement (line 1 only),
//   2. runtime import closure (marked files may only import marked files at runtime),
//   3. forbidden global APIs (timers, clocks, randomness, process, async, ...).
// Run as a CLI to check the whole repository; import the functions for tests.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/** Prefix that identifies a Sans-I/O module. Only line 1 counts. */
export const MARKER_PREFIX = "// werift:sans-io";

/** Full marker line shared by every marked file. */
export const MARKER_LINE =
  '// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").';

const MARKER_ANYWHERE = /^\s*\/\/\s*werift:sans-io\b/;

const FORBIDDEN_GLOBALS = new Map([
  ["setTimeout", "timer"],
  ["setInterval", "timer"],
  ["setImmediate", "timer"],
  ["clearTimeout", "timer"],
  ["clearInterval", "timer"],
  ["clearImmediate", "timer"],
  ["queueMicrotask", "microtask scheduling"],
  ["process", "process access"],
  ["performance", "clock"],
  ["fetch", "network I/O"],
  ["localStorage", "storage I/O"],
  ["globalThis", "global object access"],
  ["Promise", "asynchronous code"],
]);

const FORBIDDEN_MEMBERS = new Map([
  ["Math.random", "randomness"],
  ["Date.now", "clock"],
]);

const BARREL_BASENAMES = new Set(["index.ts", "sansio.ts"]);

/** Repository root (two levels above this file). */
export const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const toPosix = (p) => p.split(path.sep).join("/");

/** Lists `packages/<pkg>/src/**\/*.ts` (excluding `.d.ts`) under `rootDir`. */
export function listSourceFiles(rootDir) {
  const packagesDir = path.join(rootDir, "packages");
  if (!existsSync(packagesDir)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files.push(full);
      }
    }
  };
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const src = path.join(packagesDir, pkg.name, "src");
    if (existsSync(src) && statSync(src).isDirectory()) walk(src);
  }
  return files.sort();
}

/** True when line 1 of `text` is a Sans-I/O marker. */
export function hasMarker(text) {
  return text.split(/\r?\n/, 1)[0].startsWith(MARKER_PREFIX);
}

/** 1-based line numbers (other than line 1) that carry a marker comment. */
export function misplacedMarkerLines(text) {
  const lines = text.split(/\r?\n/);
  const result = [];
  for (let i = 1; i < lines.length; i++) {
    if (MARKER_ANYWHERE.test(lines[i])) result.push(i + 1);
  }
  return result;
}

/** A marked barrel is `index.ts` / `sansio.ts` / `imports/*.ts` that re-exports. */
export function isBarrelPath(file) {
  return (
    BARREL_BASENAMES.has(path.basename(file)) ||
    path.basename(path.dirname(file)) === "imports"
  );
}

function parse(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

const lineOf = (sf, node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

const allTypeOnly = (elements) =>
  elements.length > 0 && elements.every((e) => e.isTypeOnly);

/**
 * Module specifiers that are evaluated at runtime (`import type`, `export type`
 * and named imports/exports whose every specifier is `type` are excluded).
 * @returns {{ specifier: string, line: number, reexport: boolean }[]}
 */
export function runtimeModuleReferences(sf) {
  const refs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const clause = stmt.importClause;
      if (clause) {
        if (clause.isTypeOnly) continue;
        const named = clause.namedBindings;
        if (
          !clause.name &&
          named &&
          ts.isNamedImports(named) &&
          allTypeOnly(named.elements)
        ) {
          continue;
        }
      }
      refs.push({
        specifier: stmt.moduleSpecifier.text,
        line: lineOf(sf, stmt),
        reexport: false,
      });
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      if (clause && ts.isNamedExports(clause) && allTypeOnly(clause.elements)) {
        continue;
      }
      refs.push({
        specifier: stmt.moduleSpecifier.text,
        line: lineOf(sf, stmt),
        reexport: true,
      });
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      refs.push({
        specifier: stmt.moduleReference.expression.text,
        line: lineOf(sf, stmt),
        reexport: false,
      });
    }
  }
  return refs;
}

/** Statements that are allowed inside a marked barrel besides re-exports. */
function isTypeOnlyStatement(stmt) {
  if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
    return true;
  }
  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    const named = clause.namedBindings;
    return (
      !clause.name &&
      !!named &&
      ts.isNamedImports(named) &&
      allTypeOnly(named.elements)
    );
  }
  if (ts.isExportDeclaration(stmt)) {
    if (stmt.isTypeOnly) return true;
    const clause = stmt.exportClause;
    return (
      !!clause && ts.isNamedExports(clause) && allTypeOnly(clause.elements)
    );
  }
  return false;
}

/** True if the file has at least one runtime re-export (`export … from`). */
function hasRuntimeReexport(sf) {
  return runtimeModuleReferences(sf).some((r) => r.reexport);
}

const hasModifier = (node, kind) =>
  !!ts.canHaveModifiers(node) &&
  !!ts.getModifiers(node)?.some((m) => m.kind === kind);

/** True if the module exports any runtime value (not just types). */
export function hasRuntimeExports(sf) {
  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt)) return true;
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      if (clause && ts.isNamedExports(clause) && allTypeOnly(clause.elements)) {
        continue;
      }
      return true;
    }
    if (!hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) continue;
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) continue;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      continue;
    }
    return true;
  }
  return false;
}

const RESOLVE_SUFFIXES = [".ts", ".mts", "/index.ts", "/index.mts"];

/**
 * Resolves a relative specifier to a TypeScript source file, or returns
 * `undefined` if nothing exists.
 */
export function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (/\.(m|c)?ts$/.test(base)) candidates.push(base);
  const stripped = base.replace(/\.(m|c)?js$/, "");
  for (const suffix of RESOLVE_SUFFIXES) candidates.push(stripped + suffix);
  return candidates.find((c) => existsSync(c) && statSync(c).isFile());
}

const isRelative = (s) => s === "." || s === ".." || /^\.\.?\//.test(s);

/**
 * Describes where a runtime import goes.
 * @returns {{ kind: "file", file: string } | { kind: "builtin" | "package" | "unresolved" }}
 */
export function classifySpecifier(fromFile, specifier) {
  if (isRelative(specifier)) {
    const file = resolveRelative(fromFile, specifier);
    return file ? { kind: "file", file } : { kind: "unresolved" };
  }
  if (specifier.startsWith("node:") || isBuiltin(specifier)) {
    return { kind: "builtin" };
  }
  return { kind: "package" };
}

const isGlobalOnly = (checker, sf, identifier) => {
  const symbol = checker.getSymbolAtLocation(identifier);
  if (!symbol || !symbol.declarations || symbol.declarations.length === 0) {
    return true;
  }
  return !symbol.declarations.some((d) => d.getSourceFile() === sf);
};

/** Identifier positions that name something instead of referencing a binding. */
function isNonReferencePosition(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return true;
  if (ts.isQualifiedName(parent) && parent.right === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (
    (ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (
    (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
    parent.propertyName === node
  ) {
    return true;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return true;
  }
  return false;
}

/**
 * Finds forbidden global API usage in one parsed file.
 * @returns {{ line: number, reason: string }[]}
 */
export function findForbiddenApis(sf, checker) {
  const problems = [];
  const report = (node, reason) =>
    problems.push({ line: lineOf(sf, node), reason });

  const visit = (node) => {
    if (
      (ts.isFunctionLike(node) || ts.isArrowFunction(node)) &&
      hasModifier(node, ts.SyntaxKind.AsyncKeyword)
    ) {
      report(node, "`async` function (Sans-I/O modules are synchronous)");
    } else if (ts.isAwaitExpression(node)) {
      report(node, "`await` (Sans-I/O modules are synchronous)");
    } else if (ts.isForOfStatement(node) && node.awaitModifier) {
      report(node, "`for await` (Sans-I/O modules are synchronous)");
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        report(node, "dynamic `import()`");
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        isGlobalOnly(checker, sf, node.expression)
      ) {
        report(node, "`require()`");
      }
    } else if (ts.isNewExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Date" &&
        (!node.arguments || node.arguments.length === 0) &&
        isGlobalOnly(checker, sf, node.expression)
      ) {
        report(node, "`new Date()` without arguments (clock)");
      }
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      // `Date.now` と `Date["now"]` / Date[`now`] を同じ扱いにする
      const member = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : undefined;
      if (ts.isIdentifier(node.expression) && member !== undefined) {
        const key = `${node.expression.text}.${member}`;
        const reason = FORBIDDEN_MEMBERS.get(key);
        if (reason && isGlobalOnly(checker, sf, node.expression)) {
          report(node, `\`${key}\` (${reason})`);
        }
      }
    } else if (ts.isIdentifier(node)) {
      const reason = FORBIDDEN_GLOBALS.get(node.text);
      if (
        reason &&
        !isNonReferencePosition(node) &&
        isGlobalOnly(checker, sf, node)
      ) {
        report(node, `global \`${node.text}\` (${reason})`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return problems;
}

/**
 * Checks every Sans-I/O module under `rootDir/packages/*\/src`.
 * @param {{ rootDir?: string }} [options]
 * @returns {{ markedFiles: string[], violations: { file: string, line: number, reason: string }[] }}
 */
export function checkSansIo({ rootDir = repositoryRoot } = {}) {
  const violations = [];
  const add = (file, line, reason) =>
    violations.push({
      file: toPosix(path.relative(rootDir, file)),
      line,
      reason,
    });

  const texts = new Map();
  const markedFiles = [];
  for (const file of listSourceFiles(rootDir)) {
    const text = readFileSync(file, "utf8");
    texts.set(file, text);
    for (const line of misplacedMarkerLines(text)) {
      add(file, line, "Sans-I/O marker must be on line 1");
    }
    if (hasMarker(text)) markedFiles.push(file);
  }
  const marked = new Set(markedFiles);

  const program = ts.createProgram({
    rootNames: markedFiles,
    options: {
      noResolve: true,
      types: [],
      lib: ["lib.esnext.d.ts"],
      target: ts.ScriptTarget.ESNext,
      skipLibCheck: true,
      noEmit: true,
    },
  });
  const checker = program.getTypeChecker();

  for (const file of markedFiles) {
    const sf = program.getSourceFile(file) ?? parse(file, texts.get(file));

    for (const ref of runtimeModuleReferences(sf)) {
      const target = classifySpecifier(file, ref.specifier);
      if (target.kind === "builtin") {
        add(
          file,
          ref.line,
          `runtime import of Node builtin "${ref.specifier}" (use \`import type\` or inject it)`,
        );
      } else if (target.kind === "package") {
        add(
          file,
          ref.line,
          `runtime import of external package "${ref.specifier}"`,
        );
      } else if (target.kind === "unresolved") {
        add(file, ref.line, `cannot resolve "${ref.specifier}"`);
      } else if (!marked.has(target.file)) {
        const rel = toPosix(path.relative(rootDir, target.file));
        add(
          file,
          ref.line,
          `runtime import of non-Sans-I/O module "${ref.specifier}" (${rel} has no marker)`,
        );
      }
    }

    if (isBarrelPath(file)) {
      for (const stmt of sf.statements) {
        if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) continue;
        if (isTypeOnlyStatement(stmt)) continue;
        add(
          file,
          lineOf(sf, stmt),
          "Sans-I/O barrel must only contain re-exports (`export … from`)",
        );
      }
    }

    for (const p of findForbiddenApis(sf, checker)) add(file, p.line, p.reason);
  }

  violations.sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1,
  );
  return { markedFiles, violations };
}

/**
 * Follows runtime imports from `entryFile` and returns every reachable local
 * TypeScript file (including the entry).
 */
export function runtimeClosure(entryFile) {
  const seen = new Set();
  const stack = [path.resolve(entryFile)];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const sf = parse(file, readFileSync(file, "utf8"));
    for (const ref of runtimeModuleReferences(sf)) {
      const target = classifySpecifier(file, ref.specifier);
      if (target.kind === "file") stack.push(target.file);
    }
  }
  return seen;
}

/** True if the source file at `file` exports runtime values. */
export function fileHasRuntimeExports(file) {
  return hasRuntimeExports(parse(file, readFileSync(file, "utf8")));
}

function main() {
  const started = performance.now();
  const { markedFiles, violations } = checkSansIo();
  const elapsed = ((performance.now() - started) / 1000).toFixed(2);
  if (process.argv.includes("--list")) {
    for (const f of markedFiles) {
      console.log(toPosix(path.relative(repositoryRoot, f)));
    }
  }
  for (const v of violations) console.error(`${v.file}:${v.line}: ${v.reason}`);
  if (violations.length > 0) {
    console.error(
      `sans-io:check: ${violations.length} violation(s) in ${markedFiles.length} marked file(s) (${elapsed}s)`,
    );
    process.exit(1);
  }
  console.log(
    `sans-io:check: ${markedFiles.length} marked file(s) OK (${elapsed}s)`,
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
