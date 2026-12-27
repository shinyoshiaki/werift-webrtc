import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import {
  checkFacade,
  findCompiler,
  findMinimalFailingExports,
  parseScriptcArgs,
  readExportsList,
  runFacadeChecks,
} from "./scriptc.mjs";
import { arrangeRepository, marked } from "./testUtil.mjs";

const FACADE = "tools/sans-io/scriptc";

/** Writes a fake repository with one package and its `.allow.json`. */
function arrangeFacade(files, allowlist) {
  const all = { ...files };
  if (allowlist !== undefined) {
    all[`${FACADE}/a.allow.json`] =
      typeof allowlist === "string"
        ? allowlist
        : `${JSON.stringify(allowlist, null, 2)}\n`;
  }
  const rootDir = arrangeRepository(all);
  return {
    rootDir,
    entry: path.join(rootDir, FACADE, "a.entry.mts"),
    allowlistFile: path.join(rootDir, FACADE, "a.allow.json"),
    file: (relative) => path.join(rootDir, relative),
  };
}

function checkFixture(fixture, markedFiles) {
  return checkFacade({
    rootDir: fixture.rootDir,
    pkg: "a",
    entry: fixture.entry,
    markedFiles,
    allowlistFile: fixture.allowlistFile,
  });
}

test("accepts runtime exports referenced directly and through marked calls", () => {
  // Arrange: facade が呼ぶ関数と、その関数が呼ぶ別ファイルの export を用意する
  const fixture = arrangeFacade({
    "packages/a/src/leaf.ts": marked("export const leaf = () => 1;\n"),
    "packages/a/src/lib.ts": marked(
      'import { leaf } from "./leaf";\nexport const used = () => leaf();\n',
    ),
    [`${FACADE}/a.entry.mts`]:
      'import { used } from "../../../packages/a/src/lib";\nexport function run(): number { return used(); }\n',
  });
  const markedFiles = [
    fixture.file("packages/a/src/leaf.ts"),
    fixture.file("packages/a/src/lib.ts"),
  ];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 直接・間接に参照された runtime export なので問題はない
  assert.deepEqual(problems, []);
});

test("reports every runtime export of a marked file that the facade never references", () => {
  // Arrange: 参照される export と未参照の export を同じファイルに置く
  const fixture = arrangeFacade({
    "packages/a/src/lib.ts": marked(
      "export const used = () => 1;\nexport const unused = () => 2;\n",
    ),
    [`${FACADE}/a.entry.mts`]:
      'import { used } from "../../../packages/a/src/lib";\nexport function run(): number { return used(); }\n',
  });
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 未参照の export だけが漏れとして報告される
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not reference runtime export `unused`/);
});

test("does not count type-only references or unused imports as runtime references", () => {
  // Arrange: 型位置でだけ使う値と、import だけして使わない値を置く
  const fixture = arrangeFacade({
    "packages/a/src/lib.ts": marked(
      "export const runtimeValue = 1;\nexport const unusedValue = 2;\n",
    ),
    [`${FACADE}/a.entry.mts`]:
      'import { runtimeValue, unusedValue } from "../../../packages/a/src/lib";\ntype Probe = typeof runtimeValue;\nexport function run(): number { return 1; }\n',
  });
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 型参照だけの値と未使用 import はどちらも未参照として報告される
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => p.includes("`runtimeValue`")));
  assert.ok(problems.some((p) => p.includes("`unusedValue`")));
});

test("suppresses missing runtime exports only with a reasoned allowlist entry", () => {
  // Arrange: 2 件の未参照 export のうち 1 件だけ理由付きで許可する
  const fixture = arrangeFacade(
    {
      "packages/a/src/lib.ts": marked(
        "export const allowed = 1;\nexport const missing = 2;\n",
      ),
      [`${FACADE}/a.entry.mts`]:
        "export function run(): number { return 1; }\n",
    },
    {
      "packages/a/src/lib.ts#allowed": "型だけで使う定数",
    },
  );
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 許可リストにない export だけが漏れとして報告される
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not reference runtime export `missing`/);
});

test("rejects an allowlist entry for an export the facade already references", () => {
  // Arrange: facade が参照している export を許可リストに重複登録する
  const fixture = arrangeFacade(
    {
      "packages/a/src/lib.ts": marked("export const value = 1;\n"),
      [`${FACADE}/a.entry.mts`]:
        'import { value } from "../../../packages/a/src/lib";\nexport function run(): number { return value; }\n',
    },
    {
      "packages/a/src/lib.ts#value": "不要になった許可",
    },
  );
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 参照済みの export は許可リストに残っていてはいけない
  assert.equal(problems.length, 1);
  assert.match(problems[0], /is referenced by the facade; remove it/);
});

test("counts a shorthand property as a runtime reference", () => {
  // Arrange: facade が import した値を shorthand property `{ value }` で参照する
  const fixture = arrangeFacade({
    "packages/a/src/lib.ts": marked("export const value = 1;\n"),
    [`${FACADE}/a.entry.mts`]:
      'import { value } from "../../../packages/a/src/lib";\nexport function run() { return { value }; }\n',
  });
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: export 単位の網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: shorthand property の値も実行時参照として数えられ、漏れにならない
  assert.deepEqual(problems, []);
});

test("rejects allowlist entries with blank reasons or no matching export", () => {
  // Arrange: 空の理由と存在しない export のキーを持つ許可リストを置く
  const fixture = arrangeFacade(
    {
      "packages/a/src/lib.ts": marked("export const value = 1;\n"),
      [`${FACADE}/a.entry.mts`]:
        'import { value } from "../../../packages/a/src/lib";\nexport function run(): number { return value; }\n',
    },
    {
      "packages/a/src/lib.ts#value": "   ",
      "packages/a/src/lib.ts#ghost": "unknown",
    },
  );
  const markedFiles = [fixture.file("packages/a/src/lib.ts")];

  // Act: 許可リストも含めて網羅を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: 理由なし・対応 export なしのどちらも問題になる
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => p.includes("needs a non-empty reason")));
  assert.ok(
    problems.some((p) => p.includes("does not match a runtime export")),
  );
});

test("ignores re-export-only barrels because their symbols belong to the origin file", () => {
  // Arrange: 中身が re-export だけの marked barrel と、その先の実装ファイルを置く
  const fixture = arrangeFacade({
    "packages/a/src/leaf.ts": marked("export const leaf = () => 1;\n"),
    "packages/a/src/barrel.ts": marked('export * from "./leaf";\n'),
    [`${FACADE}/a.entry.mts`]:
      'import { leaf } from "../../../packages/a/src/leaf";\nexport function run(): number { return leaf(); }\n',
  });
  const markedFiles = [
    fixture.file("packages/a/src/leaf.ts"),
    fixture.file("packages/a/src/barrel.ts"),
  ];

  // Act: 実装ファイルを直接参照した facade で検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: re-export の元だけを数え、barrel 自体の export は要求しない
  assert.deepEqual(problems, []);
});

test("counts a class extends clause as a runtime reference", () => {
  // Arrange: facade のクラスが marked ファイルの基底クラスを extends する
  const fixture = arrangeFacade({
    "packages/a/src/base.ts": marked(
      "export class Base { value(): number { return 1; } }\n",
    ),
    [`${FACADE}/a.entry.mts`]:
      'import { Base } from "../../../packages/a/src/base";\nexport class Child extends Base { run(): number { return this.value(); } }\n',
  });
  const markedFiles = [fixture.file("packages/a/src/base.ts")];

  // Act: facade の参照を検査する
  const problems = checkFixture(fixture, markedFiles);

  // Assert: extends の基底クラスは実行時参照として数えられる
  assert.deepEqual(problems, []);
});

test("rejects a facade that imports an unmarked module at runtime", () => {
  // Arrange: マーカーなしのファイルを facade から実行時 import する
  const fixture = arrangeFacade({
    "packages/a/src/unmarked.ts": "export const value = 1;\n",
    [`${FACADE}/a.entry.mts`]:
      'import { value } from "../../../packages/a/src/unmarked";\nexport function run(): number { return value; }\n',
  });

  // Act: facade の実行時閉包を検査する
  const problems = checkFixture(fixture, []);

  // Assert: マーカーなしのモジュールを import していると報告される
  assert.ok(
    problems.some((p) => p.includes("non-Sans-I/O module")),
    problems.join("\n"),
  );
});

test("finds a single failing export by binary splitting", async () => {
  // Arrange: f だけを含む部分集合で落ちる probe を用意する
  const items = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const probe = async (subset) => ({
    ok: !subset.includes("f"),
    problems: ["SC4005 [static-only] ?: boom"],
  });

  // Act: 落ちる export の最小の組を探す
  const result = await findMinimalFailingExports(items, probe);

  // Assert: f だけの組が最小解になり、全件の総当たりはしない
  assert.deepEqual(result.minimal, ["f"]);
  assert.deepEqual(result.failure.problems, ["SC4005 [static-only] ?: boom"]);
  assert.ok(result.builds <= 9, `unexpected build count: ${result.builds}`);
});

test("finds a failing pair when neither half fails alone", async () => {
  // Arrange: b と g の両方があるときだけ落ちる probe を用意する
  const items = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const probe = async (subset) => ({
    ok: !(subset.includes("b") && subset.includes("g")),
    problems: ["interaction"],
  });

  // Act: 単独では落ちない組を ddmin で 1-minimal にする
  const result = await findMinimalFailingExports(items, probe);

  // Assert: 両方を含み、どちらを除いても通る最小の組になる
  assert.deepEqual(result.minimal, ["b", "g"]);
  assert.deepEqual(result.failure.problems, ["interaction"]);
});

test("reports success when the full export list builds", async () => {
  // Arrange: どの部分集合でも成功する probe を用意する
  const probe = async () => ({ ok: true, problems: [] });

  // Act: 全 export のビルド結果を確かめる
  const result = await findMinimalFailingExports(["a", "b"], probe);

  // Assert: 1 回だけ試して失敗なしを返す
  assert.deepEqual(result, { minimal: [], failure: null, builds: 1 });
});

test("parses --bisect and rejects unknown or missing arguments", () => {
  // Act / Assert: --bisect の 3 通りの指定と不正な引数を確認する
  assert.deepEqual(parseScriptcArgs([]), { bisect: null });
  assert.deepEqual(parseScriptcArgs(["--bisect", "ice"]), { bisect: "ice" });
  assert.deepEqual(parseScriptcArgs(["--bisect=rtp"]), { bisect: "rtp" });
  assert.throws(() => parseScriptcArgs(["--bisect"]), /needs a package/);
  assert.throws(() => parseScriptcArgs(["--other"]), /unknown option/);
});

test("readExportsList accepts `run` only on an export that can be a run check", () => {
  // Arrange: 正しい run と、引数・戻り値・値が合わない run を持つ exports.json を用意する
  const entry = (rest) => ({
    export: "x",
    symbol: "werift_a_x",
    params: [],
    returns: "string",
    ...rest,
  });
  const root = arrangeRepository({
    "a.json": JSON.stringify([
      entry({ run: true }),
      entry({ run: true, params: ["f64"] }),
      entry({ run: true, returns: "f64" }),
      entry({ run: "yes" }),
    ]),
  });

  // Act: 読み込む
  const { problems } = readExportsList("a", path.join(root, "a.json"));

  // Assert: 条件を満たさない 3 件だけが問題になる
  assert.equal(problems.length, 3);
  for (const problem of problems) assert.match(problem, /`run` must be true/);
});

/** A stand-in for a scriptc archive: every way a run check can end. */
const RUN_CHECKS = `
#include <stdint.h>
#include <stdlib.h>
#include <unistd.h>
typedef void (*sink_t)(void *, const uint8_t *, size_t, uint64_t);
static sink_t sink;
static void *context;
void werift_a_init(void) {}
void werift_a_reset(void) {}
void werift_a_sink(sink_t s, void *c) { sink = s; context = c; }
void werift_a_fine(uint8_t **out, int64_t *length) { *out = 0; *length = 0; }
void werift_a_wrong(uint8_t **out, int64_t *length) {
  *out = (uint8_t *)"shift";
  *length = 5;
}
void werift_a_trap(uint8_t **out, int64_t *length) {
  (void)out; (void)length;
  sink(context, (const uint8_t *)"SC4013", 6, 0);
  abort();
}
void werift_a_quiet_trap(uint8_t **out, int64_t *length) {
  (void)out; (void)length;
  sink(context, (const uint8_t *)"SC4014", 6, 0);
}
void werift_a_exits(uint8_t **out, int64_t *length) {
  (void)out; (void)length;
  _exit(0);
}
void werift_a_hangs(uint8_t **out, int64_t *length) {
  (void)out; (void)length;
  for (;;) pause();
}
void werift_a_greedy(uint8_t **out, int64_t *length) {
  *out = malloc((size_t)8 << 30);
  *length = 0;
  if (!*out) abort();
}
void werift_a_unchecked(uint8_t **out, int64_t *length) {
  (void)out; (void)length;
  abort();
}
`;

test("run checks: only an export that returns an empty string passes", async (t) => {
  const compiler = await findCompiler();
  if (!compiler) return t.skip("no C compiler");
  // Arrange: scriptc のアーカイブの代わりに、終わり方の違う関数を持つものを作る
  const outDir = arrangeRepository({ "a.c": RUN_CHECKS });
  const archive = path.join(outDir, "a.o");
  execFileSync(compiler, ["-c", "-o", archive, path.join(outDir, "a.c")]);
  const exported = (name, run) => ({
    export: name,
    symbol: `werift_a_${name}`,
    params: [],
    returns: "string",
    ...(run ? { run: true } : {}),
  });
  const names = [
    "fine",
    "wrong",
    "trap",
    "quiet_trap",
    "exits",
    "hangs",
    "greedy",
  ];

  // Act: run の付いた export だけを C から呼ぶ
  const problems = await runFacadeChecks({
    pkg: "a",
    exportsList: [
      ...names.map((name) => exported(name, true)),
      exported("unchecked", false),
    ],
    archive,
    outDir,
    compiler,
    timeout: 2_000,
  });

  // Assert: 正常終了以外はすべて、理由つきで報告される
  const expected = [
    /^werift_a_wrong \(exit 1\): shift$/,
    /^werift_a_trap \(killed by SIGABRT\): trap: SC4013$/,
    /^werift_a_quiet_trap \(exit 3\): trap: SC4014$/,
    /^werift_a_exits \(exit 0\): no output$/,
    /^werift_a_hangs \(no result within 2000 ms\): no output$/,
    /^werift_a_greedy \(killed by SIGABRT\): no output$/,
  ];
  assert.equal(problems.length, expected.length, problems.join("\n"));
  expected.forEach((pattern, i) => assert.match(problems[i], pattern));
});

test("run checks: an archive that does not link is a problem", async (t) => {
  const compiler = await findCompiler();
  if (!compiler) return t.skip("no C compiler");
  // Arrange: 必要な関数を持たないアーカイブ
  const outDir = arrangeRepository({ "a.c": "int other;\n" });
  const archive = path.join(outDir, "a.o");
  execFileSync(compiler, ["-c", "-o", archive, path.join(outDir, "a.c")]);

  // Act: リンクして実行しようとする
  const problems = await runFacadeChecks({
    pkg: "a",
    exportsList: [{ export: "x", symbol: "werift_a_x", run: true }],
    archive,
    outDir,
    compiler,
  });

  // Assert: 検査を飛ばさず、リンクの失敗として報告する
  assert.equal(problems.length, 1);
  assert.match(problems[0], /could not link the run checks/);
});

test("the C compiler comes from CC and its absence is told", async () => {
  // Act: 存在しないコンパイラと、引数の付いた指定を渡す
  const missing = await findCompiler({ CC: "werift-no-such-compiler" });
  const wrapped = await findCompiler({ CC: `env ${process.execPath}` });

  // Assert: 例外にならず、ないと分かる。引数付きの指定は使える
  assert.equal(missing, null);
  assert.equal(wrapped, `env ${process.execPath}`);
});

test("readExportsList reports malformed shapes instead of throwing", () => {
  // Arrange: 配列でない JSON・要素が object でない JSON・文字列でない symbol の JSON を用意する
  const root = arrangeRepository({
    "bad-root.json": "{}\n",
    "bad-entry.json":
      '[\n  1,\n  { "export": "x", "symbol": 2 },\n  { "export": "", "symbol": "werift_a_ok" },\n  { "export": "x", "symbol": "bad" }\n]\n',
    "good.json":
      '[\n  { "export": "run", "symbol": "werift_a_run", "params": [], "returns": "f64" }\n]\n',
  });

  // Act: 3 つの exports.json を読み込む
  const badRoot = readExportsList("a", path.join(root, "bad-root.json"));
  const badEntry = readExportsList("a", path.join(root, "bad-entry.json"));
  const good = readExportsList("a", path.join(root, "good.json"));

  // Assert: 不正な構造は問題文になり、正しい定義だけが通る
  assert.equal(badRoot.exportsList, null);
  assert.match(badRoot.problems[0], /expected a JSON array/);
  assert.equal(badEntry.problems.length, 4);
  assert.ok(
    badEntry.problems.some((p) => p.includes("export[0] must be an object")),
  );
  assert.ok(
    badEntry.problems.some((p) =>
      p.includes("must have a non-empty string `symbol`"),
    ),
  );
  assert.ok(
    badEntry.problems.some((p) =>
      p.includes("must have a non-empty string `export`"),
    ),
  );
  assert.ok(
    badEntry.problems.some((p) => p.includes("symbol bad must start with")),
  );
  assert.deepEqual(good.problems, []);
  assert.equal(good.exportsList.length, 1);
});
