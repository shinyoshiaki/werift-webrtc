import { existsSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";

/**
 * `werift-rtp`'s entry stays loadable in a browser bundle with the documented
 * Node polyfills (packages/rtp/AGENTS.md). The Chromium smoke test
 * (`npm run test:browser`) checks the real bundle but is not in `npm test` /
 * `npm run ci`; this static check finds the usual ways to break it: every
 * file the entry loads at run time (also `packages/common/src`) is parsed for
 *
 * - a named import a stub or an empty polyfill does not export: a SyntaxError
 *   when the bundle is loaded, whatever the application uses;
 * - a `crypto` function `crypto-browserify` does not have: `undefined`, so a
 *   TypeError when called;
 * - the `process` / `global` globals, which pull a polyfill shim into every
 *   bundle.
 */
const SRC = join(__dirname, "../src");
const STUBS = join(__dirname, "../browser-e2e/stubs");
const REPOSITORY = join(__dirname, "../../..");

const parse = (file: string) =>
  ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );

/** Names a browser stub of `browser-e2e/stubs` exports. */
const stubExports = (file: string) =>
  parse(join(STUBS, file)).statements.flatMap((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name
      ? [statement.name.text]
      : [],
  );

/** The named imports each Node builtin offers in the browser bundle. */
const BROWSER_EXPORTS: Record<string, string[]> = {
  buffer: ["Buffer"],
  dgram: stubExports("dgram.ts"),
  net: stubExports("net.ts"),
  // Empty modules: only a namespace import loads.
  dns: [],
  tls: [],
  // The functions of crypto-browserify 3.12 that werift may use.
  crypto: [
    "createCipheriv",
    "createDecipheriv",
    "createHash",
    "createHmac",
    "randomBytes",
    "randomFillSync",
  ],
};

/** `crypto` functions the polyfill lacks, imported on purpose. */
const MISSING_CRYPTO: Record<string, string> = {
  "packages/rtp/src/srtp/cipher/nodeAes.ts: createSecretKey":
    "used only where it exists; the Buffer key is used otherwise",
  "packages/rtp/src/srtp/cipher/ctr.ts: timingSafeEqual":
    "known gap: AES-CM / HMAC-SHA1 packets cannot be decrypted in a browser",
  "packages/rtp/src/extra/processor/dtx.ts: randomUUID":
    "known gap: the processor cannot be constructed in a browser",
  "packages/rtp/src/extra/processor/mute.ts: randomUUID":
    "known gap: the processor cannot be constructed in a browser",
  "packages/rtp/src/extra/processor/ntpTime.ts: randomUUID":
    "known gap: the processor cannot be constructed in a browser",
};

const resolveSource = (from: string, specifier: string) => {
  const base = resolve(dirname(from), specifier).replace(/\.js$/, "");
  const file = [base, `${base}.ts`, join(base, "index.ts")].find(
    (path) => existsSync(path) && statSync(path).isFile(),
  );
  if (!file) throw new Error(`${from}: cannot resolve ${specifier}`);
  return file;
};

/** The module and the value names a statement loads at run time. */
function runtimeImport(statement: ts.Statement) {
  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly || !statement.moduleSpecifier) return;
    const clause = statement.exportClause;
    const names =
      clause && ts.isNamedExports(clause)
        ? clause.elements
            .filter((element) => !element.isTypeOnly)
            .map((element) => (element.propertyName ?? element.name).text)
        : [];
    return {
      module: (statement.moduleSpecifier as ts.StringLiteral).text,
      names,
    };
  }
  if (!ts.isImportDeclaration(statement)) return;
  const clause = statement.importClause;
  if (clause?.isTypeOnly) return;
  const bindings = clause?.namedBindings;
  const named =
    bindings && ts.isNamedImports(bindings) ? bindings.elements : undefined;
  const names = (named ?? [])
    .filter((element) => !element.isTypeOnly)
    .map((element) => (element.propertyName ?? element.name).text);
  // `import { type A } from "x"` alone is erased.
  if (named && named.length > 0 && names.length === 0 && !clause?.name) return;
  return {
    module: (statement.moduleSpecifier as ts.StringLiteral).text,
    names,
  };
}

/** Whether a parameter or variable `name` is declared in a scope around `node`. */
function isDeclared(node: ts.Node, name: string) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (
      ts.isFunctionLike(scope) &&
      scope.parameters.some((parameter) => parameter.name.getText() === name)
    ) {
      return true;
    }
    if (
      (ts.isBlock(scope) || ts.isSourceFile(scope)) &&
      scope.statements.some(
        (statement) =>
          ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some(
            (declaration) => declaration.name.getText() === name,
          ),
      )
    ) {
      return true;
    }
  }
  return false;
}

/** `process` / `global` read as a global variable (not a property name). */
function globalReferences(source: ts.SourceFile) {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      (node.text === "process" || node.text === "global") &&
      // `x.process`, `{ process: … }`, `process?: Type`, `process() {}`.
      !(
        "name" in node.parent &&
        node.parent.name === node &&
        !ts.isVariableDeclaration(node.parent) &&
        !ts.isParameter(node.parent)
      ) &&
      !isDeclared(node, node.text)
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Problems of every file `entry` loads at run time, and the files. */
function inspect(entry: string) {
  const files = new Set<string>();
  const problems: string[] = [];
  const missingCrypto: string[] = [];
  const queue = [entry];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const source = parse(file);
    const name = relative(REPOSITORY, file);
    for (const reference of globalReferences(source)) {
      problems.push(`${name}: global ${reference}`);
    }
    for (const statement of source.statements) {
      const loaded = runtimeImport(statement);
      if (!loaded) continue;
      if (loaded.module.startsWith(".")) {
        queue.push(resolveSource(file, loaded.module));
        continue;
      }
      const builtin = loaded.module.replace(/^node:/, "");
      if (!builtinModules.includes(builtin)) continue;
      const available = BROWSER_EXPORTS[builtin];
      if (!available) {
        problems.push(`${name}: ${loaded.module} has no browser polyfill`);
        continue;
      }
      for (const imported of loaded.names) {
        if (available.includes(imported)) continue;
        if (builtin === "crypto") missingCrypto.push(`${name}: ${imported}`);
        else problems.push(`${name}: { ${imported} } from ${loaded.module}`);
      }
    }
  }
  return { files, problems, missingCrypto };
}

describe("werift-rtp browser entry", () => {
  test("loads nothing the documented browser polyfills do not provide", () => {
    // Arrange / Act: エントリから実行時に読み込まれる全ファイルを調べる
    const { files, problems, missingCrypto } = inspect(join(SRC, "index.ts"));

    // Assert: common の再公開まで辿れている（空の検査で成功していない）
    expect([...files].map((file) => relative(REPOSITORY, file))).toContain(
      "packages/common/src/transport.ts",
    );
    // Assert: polyfill にない名前付き import と、process / global の参照がない
    expect(problems).toEqual([]);
    // Assert: crypto-browserify にない関数は、理由を書いたものだけ
    expect(missingCrypto.sort()).toEqual(Object.keys(MISSING_CRYPTO).sort());
  });
});
