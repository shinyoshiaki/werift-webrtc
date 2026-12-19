// Static checker for `// werift:sans-io` modules (see root AGENTS.md "Sans-I/O modules").
//
// The marker condition is "buildable with the pinned scriptc `--lib`"
// (`npm run sans-io:scriptc`, the authority). This check is the fast CI guard
// that runs without scriptc and without a TypeScript runner: plain `node` plus
// the root `typescript` devDependency. It checks:
//   1. marker placement (line 1 only),
//   2. runtime import closure (marked files may only import marked files at
//      runtime; the only Node builtin allowed is the randomness, HMAC, hash
//      and `timingSafeEqual` subset of `crypto` / `node:crypto`, see
//      LIB_JUDGED_CRYPTO_EXPORTS),
//   3. forbidden global APIs (timers, process, I/O, logging, async, dynamic
//      code, ...).
//
// Time and randomness (`Date`, `Math.random`, `performance`, Web `crypto`,
// `crypto.randomBytes`) and the pure HMAC / hash computations of `crypto`
// (`createHmac`, `createHash`, `timingSafeEqual`) are deliberately not rejected
// here: whether a file that reads the clock or the random source, or computes
// an HMAC or a hash, may carry the marker is decided by the pinned scriptc
// `--lib` build alone.
// Dynamic code and reflection (`eval`, `Function`, `Reflect`, `.constructor`,
// `__proto__`) are rejected, because they could reach any global. Building a
// property name at runtime on an arbitrary object (`o["con" + "structor"]`) is
// out of reach of a static check; review and the scriptc static-only coverage
// are the net for that.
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

export const FORBIDDEN_GLOBALS = new Map([
  ["setTimeout", "timer"],
  ["setInterval", "timer"],
  ["setImmediate", "timer"],
  ["clearTimeout", "timer"],
  ["clearInterval", "timer"],
  ["clearImmediate", "timer"],
  ["queueMicrotask", "microtask scheduling"],
  ["process", "process access"],
  ["Intl", "locale access"],
  ["console", "logging"],
  ["fetch", "network I/O"],
  ["WebSocket", "network I/O"],
  ["XMLHttpRequest", "network I/O"],
  ["localStorage", "storage I/O"],
  ["sessionStorage", "storage I/O"],
  ["indexedDB", "storage I/O"],
  ["navigator", "environment access"],
  ["__dirname", "file system path"],
  ["__filename", "file system path"],
  ["MessageChannel", "asynchronous messaging"],
  ["BroadcastChannel", "asynchronous messaging"],
  ["Worker", "threads"],
  ["Atomics", "blocking wait"],
  ["Event", "event notification"],
  ["EventTarget", "event notification"],
  ["AbortController", "event notification"],
  ["AbortSignal", "timer"],
  ["WeakRef", "garbage-collector timing"],
  ["FinalizationRegistry", "asynchronous callbacks"],
  ["Reflect", "reflection can reach any global"],
  ["globalThis", "global object access"],
  ["global", "global object access"],
  ["self", "global object access"],
  ["window", "global object access"],
  ["eval", "dynamic code"],
  ["Function", "dynamic code"],
  ["Promise", "asynchronous code"],
]);

/** Forbidden globals that are reported even when they only appear in types. */
const FORBIDDEN_IN_TYPES = new Set(["Promise"]);

/**
 * Runtime exports of `crypto` / `node:crypto` that only produce random values.
 */
export const RANDOM_CRYPTO_EXPORTS = new Set([
  "randomBytes",
  "randomFillSync",
  "randomInt",
  "randomUUID",
  "getRandomValues",
]);

/**
 * Runtime exports of `crypto` / `node:crypto` that compute an HMAC or a hash,
 * or compare digests in constant time. They are pure computations without
 * I/O, time or state, and the pinned scriptc `--lib` lowers them.
 */
export const HMAC_HASH_CRYPTO_EXPORTS = new Set([
  "createHash",
  "createHmac",
  "timingSafeEqual",
]);

/**
 * The only builtin exports a marked file may import at runtime (as named
 * imports of `crypto` / `node:crypto`): randomness plus HMAC / hash. Whether
 * the file qualifies is decided by the scriptc `--lib` build. Cipher
 * (`createCipheriv` / `createDecipheriv`), signature, key (ECDH, key objects,
 * key generation), `X509Certificate`, `hkdfSync` and `pbkdf2*` stay forbidden
 * (inject a provider instead), as do namespace / default imports and
 * re-exports of `crypto`.
 */
export const LIB_JUDGED_CRYPTO_EXPORTS = new Set([
  ...RANDOM_CRYPTO_EXPORTS,
  ...HMAC_HASH_CRYPTO_EXPORTS,
]);

const CRYPTO_SPECIFIERS = new Set(["crypto", "node:crypto"]);

const BARREL_BASENAMES = new Set(["index.ts", "sansio.ts"]);

/** Repository root (two levels above this file). */
export const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const toPosix = (p) => p.split(path.sep).join("/");

/** TypeScript source extensions the check scans (declaration files are skipped). */
const SOURCE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx"];
const isSourceFile = (name) =>
  SOURCE_EXTENSIONS.some((ext) => name.endsWith(ext)) &&
  !/\.d\.[mc]?ts$/.test(name);

/** Lists `packages/<pkg>/src/**` TypeScript sources (`.ts` / `.mts` / `.cts` / `.tsx`, not `.d.*ts`) under `rootDir`. */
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
      } else if (isSourceFile(entry.name)) {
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

/**
 * True when line 1 of `text` (after an optional BOM) is a Sans-I/O marker: the
 * prefix followed by the end of the line or whitespace, so `// werift:sans-iox`
 * is not a marker.
 */
export function hasMarker(text) {
  const first = text.split(/\r?\n/, 1)[0].replace(/^\uFEFF/, "");
  if (!first.startsWith(MARKER_PREFIX)) return false;
  const next = first.charAt(MARKER_PREFIX.length);
  return next === "" || /\s/.test(next);
}

/** True when line 1 looks like a marker but is not one (`//werift:sans-io`, ...). */
export function isMalformedMarkerLine(text) {
  const first = text.split(/\r?\n/, 1)[0].replace(/^\uFEFF/, "");
  return MARKER_ANYWHERE.test(first) && !hasMarker(text);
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

/** ScriptKind for a source file, by extension (`.tsx` parses JSX). */
const scriptKindOf = (file) =>
  file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;

function parse(file, text) {
  return ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(file),
  );
}

const lineOf = (sf, node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

const allTypeOnly = (elements) =>
  elements.length > 0 && elements.every((e) => e.isTypeOnly);

/**
 * Module specifiers that are evaluated at runtime (`import type`, `export type`
 * and named imports/exports whose every specifier is `type` are excluded).
 * @returns {{ specifier: string, line: number, reexport: boolean, names?: string[] }[]}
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
      const named = clause?.namedBindings;
      refs.push({
        specifier: stmt.moduleSpecifier.text,
        line: lineOf(sf, stmt),
        reexport: false,
        // Imported names (`propertyName` of `{ a as b }`) when the import is
        // only named bindings; undefined for default / namespace / side-effect.
        names:
          clause && !clause.name && named && ts.isNamedImports(named)
            ? named.elements
                .filter((e) => !e.isTypeOnly)
                .map((e) => (e.propertyName ?? e.name).text)
            : undefined,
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

/**
 * `import { randomBytes, createHmac } from "crypto"` style named import of
 * {@link LIB_JUDGED_CRYPTO_EXPORTS} only.
 */
export const isLibJudgedCryptoImport = (ref) =>
  !ref.reexport &&
  CRYPTO_SPECIFIERS.has(ref.specifier) &&
  Array.isArray(ref.names) &&
  ref.names.length > 0 &&
  ref.names.every((n) => LIB_JUDGED_CRYPTO_EXPORTS.has(n));

const RESOLVE_SUFFIXES = [
  ".ts",
  ".mts",
  ".cts",
  ".tsx",
  "/index.ts",
  "/index.mts",
  "/index.tsx",
];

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

// `declare const process: any` binds nothing at runtime, so an ambient
// declaration still refers to the real global.
const isAmbient = (declaration) =>
  (declaration.flags & ts.NodeFlags.Ambient) !== 0;

/**
 * The value an identifier refers to. `getSymbolAtLocation` returns the
 * property for `{ setTimeout }` and the export alias for `export { process }`,
 * both declared in this file, so those positions resolve to the referenced
 * value instead (undefined for an undeclared global).
 */
function valueSymbolOf(checker, identifier) {
  const parent = identifier.parent;
  if (parent && ts.isShorthandPropertyAssignment(parent)) {
    return checker.getShorthandAssignmentValueSymbol(parent);
  }
  if (parent && ts.isExportSpecifier(parent)) {
    return checker.getExportSpecifierLocalTargetSymbol(parent);
  }
  return checker.getSymbolAtLocation(identifier);
}

const isGlobalOnly = (checker, sf, identifier) => {
  const symbol = valueSymbolOf(checker, identifier);
  if (!symbol || !symbol.declarations || symbol.declarations.length === 0) {
    return true;
  }
  return !symbol.declarations.some(
    (d) => d.getSourceFile() === sf && !isAmbient(d),
  );
};

/** True for identifiers that only name a type (`date: Date`, `typeof Math`). */
function isInTypePosition(node) {
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent;
    if (
      ts.isExpressionWithTypeArguments(parent) &&
      ts.isHeritageClause(parent.parent)
    ) {
      // `class X extends Date` evaluates `Date`; `implements` does not.
      return !(
        parent.parent.token === ts.SyntaxKind.ExtendsKeyword &&
        ts.isClassLike(parent.parent.parent)
      );
    }
    if (ts.isTypeNode(parent)) return true;
    if (ts.isStatement(parent) || ts.isSourceFile(parent)) return false;
  }
  return false;
}

/** Text of a key expression fixed at compile time (`"x"`, `` `x` ``, `("x")`). */
function staticKeyText(expression) {
  let e = expression;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)
    ? e.text
    : undefined;
}

/** `x.name` / `x["name"]` / x[`name`] → "name"; other computed keys → undefined. */
const staticMemberName = (node) =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text
    : staticKeyText(node.argumentExpression);

/**
 * Name of a property key: `a`, `"a"`, `["a"]` / `` [`a`] `` → "a"; a computed
 * key that is not fixed at compile time → undefined.
 */
function propertyKeyName(key) {
  if (ts.isIdentifier(key) || ts.isPrivateIdentifier(key)) return key.text;
  if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return key.text;
  if (ts.isComputedPropertyName(key)) return staticKeyText(key.expression);
  return undefined;
}

/**
 * True for an object / array literal that is the target of a destructuring
 * assignment (`({ constructor: F } = x)`, `for ({ a } of xs)`), where its
 * property names are reads of the assigned value.
 */
function isDestructuringAssignmentTarget(node) {
  let child = node;
  let parent = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) {
    child = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.left === child
  ) {
    return true;
  }
  if (
    (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
    parent.initializer === child
  ) {
    return true;
  }
  // ネストしたパターン: { a: { constructor: F } } = x / [{ constructor: F }] = x
  if (ts.isPropertyAssignment(parent) && parent.initializer === child) {
    return isDestructuringAssignmentTarget(parent.parent);
  }
  if (ts.isArrayLiteralExpression(parent)) {
    return isDestructuringAssignmentTarget(parent);
  }
  if (ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) {
    return isDestructuringAssignmentTarget(parent.parent);
  }
  return false;
}

/** Property name a destructuring element reads, if it is fixed at compile time. */
function destructuredKeyName(node) {
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    return propertyKeyName(node.propertyName ?? node.name);
  }
  if (
    (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    isDestructuringAssignmentTarget(node.parent)
  ) {
    return propertyKeyName(node.name);
  }
  return undefined;
}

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
  if (ts.isImportSpecifier(parent) && parent.propertyName === node) {
    return true;
  }
  if (ts.isExportSpecifier(parent)) {
    // `export { a as b } from "m"` は他のモジュールの名前。`export { a as b }` は
    // `a` だけがこのファイルの値の参照で、`b` は公開名
    if (parent.parent.parent.moduleSpecifier) return true;
    return (parent.propertyName ?? parent.name) !== node;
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
    } else if (ts.isMetaProperty(node)) {
      if (node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        report(node, "`import.meta` (module environment)");
      }
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        report(node, "dynamic `import()`");
      } else if (
        ts.isIdentifier(callee) &&
        callee.text === "require" &&
        isGlobalOnly(checker, sf, callee)
      ) {
        report(node, "`require()`");
      }
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node) ||
      ts.isBindingElement(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node)
    ) {
      // `(() => 0).constructor` は `Function` そのものなので、読むだけで動的コードに届く。
      // 分割代入（`const { constructor: F } = x`、`({ ["constructor"]: F } = x)`）も同じ読み取り
      const member =
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)
          ? staticMemberName(node)
          : destructuredKeyName(node);
      if (member === "constructor" || member === "__proto__") {
        report(
          node,
          `\`.${member}\` access (reaches \`Function\`, dynamic code)`,
        );
      }
    } else if (ts.isIdentifier(node)) {
      const name = node.text;
      const reason = FORBIDDEN_GLOBALS.get(name);
      if (
        reason &&
        !isNonReferencePosition(node) &&
        (FORBIDDEN_IN_TYPES.has(name) || !isInTypePosition(node)) &&
        isGlobalOnly(checker, sf, node)
      ) {
        report(node, `global \`${name}\` (${reason})`);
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
    if (!hasMarker(text) && isMalformedMarkerLine(text)) {
      add(
        file,
        1,
        `Sans-I/O marker on line 1 must start with \`${MARKER_PREFIX} \``,
      );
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
      // 乱数・HMAC・hash だけの crypto named import は許可し、可否は scriptc --lib に任せる
      if (target.kind === "builtin") {
        if (isLibJudgedCryptoImport(ref)) continue;
        add(
          file,
          ref.line,
          `runtime import of Node builtin "${ref.specifier}" (use \`import type\` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)`,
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
