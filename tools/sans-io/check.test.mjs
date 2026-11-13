import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  checkSansIo,
  fileHasRuntimeExports,
  runtimeClosure,
} from "./check.mjs";
import { arrangeRepository, describeViolations, marked } from "./testUtil.mjs";

const PURE = "export const add = (a: number, b: number) => a + b;\n";

test("accepts imports between marked files", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/math.ts": marked(PURE),
    "packages/a/src/user.ts": marked(
      'import { add } from "./math";\nexport const twice = (n: number) => add(n, n);\n',
    ),
  });

  // Act: マーカー付き同士の import を検査する
  const result = checkSansIo({ rootDir });

  // Assert: 両方のファイルが列挙され、違反はない
  assert.equal(result.markedFiles.length, 2);
  assert.deepEqual(describeViolations(result.violations), []);
});

test("accepts imports through a marked re-export-only barrel", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/math.ts": marked(PURE),
    "packages/common/src/sansio.ts": marked('export * from "./math";\n'),
    "packages/rtp/src/imports/commonSansIo.ts": marked(
      'export * from "../../../common/src/sansio";\nexport type { Foo } from "./types";\n',
    ),
    "packages/rtp/src/types.ts": "export type Foo = number;\n",
    "packages/rtp/src/user.ts": marked(
      'import { add } from "./imports/commonSansIo";\nexport const one = add(0, 1);\n',
    ),
  });

  // Act: マーカー付き barrel を経由する import を検査する
  const result = checkSansIo({ rootDir });

  // Assert: barrel は許可され、違反はない
  assert.deepEqual(describeViolations(result.violations), []);
});

test("accepts type-only references to builtins and unmarked files", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/io.ts":
      "export class Socket {}\nexport type Id = string;\n",
    "packages/a/src/pure.ts": marked(
      [
        'import type { CipherGCMTypes } from "crypto";',
        'import { type Socket } from "./io";',
        'export type { Id } from "./io";',
        "export const name = (s: Socket, c: CipherGCMTypes) => String(c);",
        "",
      ].join("\n"),
    ),
  });

  // Act: import type / type 付き specifier だけの参照を検査する
  const result = checkSansIo({ rootDir });

  // Assert: 型だけの参照は閉包判定の対象外なので違反はない
  assert.deepEqual(describeViolations(result.violations), []);
});

test("accepts local bindings and member names that shadow forbidden globals", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export class Controller {",
        "  process(nowMs: number) { return nowMs; }",
        "}",
        "export const run = (c: Controller, setTimeout: number) => c.process(setTimeout);",
        'export const label = "process performance";',
        "export const at = (ms: number) => new Date(ms);",
        "",
      ].join("\n"),
    ),
  });

  // Act: メソッド名・引数名・文字列・引数付き new Date を含むファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: グローバル参照ではないので誤検出しない
  assert.deepEqual(describeViolations(result.violations), []);
});

test("accepts the allowed forms of Date and Math", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'export const f = (x: number) => Math.floor(x) + Math["max"](x, 1);',
        'export const u = () => Date.UTC(2020, 0) + Date.parse("2020");',
        "export const t = (d: Date): typeof Math | undefined => undefined;",
        "export const i = (v: unknown) => v instanceof Date;",
        "export const g = (cb: Function) => cb;",
        "const rng = { random: () => 4 };",
        "const { random } = rng;",
        "export const r = () => random();",
        "",
      ].join("\n"),
    ),
  });

  // Act: 静的メンバー・引数付き構築・型位置・instanceof・ローカルの分割代入を検査する
  const result = checkSansIo({ rootDir });

  // Assert: 時刻・乱数に届かない書き方なので誤検出しない
  assert.deepEqual(describeViolations(result.violations), []);
});

test("rejects runtime imports of unmarked files and unmarked barrels", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/event.ts": "export class Event {}\n",
    "packages/common/src/math.ts": marked(PURE),
    "packages/common/src/index.ts":
      'export * from "./math";\nexport * from "./event";\n',
    "packages/rtp/src/imports/common.ts":
      'export * from "../../../common/src";\n',
    "packages/rtp/src/a.ts": marked(
      'import { Event } from "../../common/src/event";\nexport const e = new Event();\n',
    ),
    "packages/rtp/src/b.ts": marked(
      'import { add } from "./imports/common";\nexport const one = add(0, 1);\n',
    ),
  });

  // Act: マーカーのないファイル・マーカーのない barrel を実行時 import するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: どちらも閉包違反として行番号付きで報告される
  assert.deepEqual(describeViolations(result.violations), [
    'packages/rtp/src/a.ts:3: runtime import of non-Sans-I/O module "../../common/src/event" (packages/common/src/event.ts has no marker)',
    'packages/rtp/src/b.ts:3: runtime import of non-Sans-I/O module "./imports/common" (packages/rtp/src/imports/common.ts has no marker)',
  ]);
});

test("rejects a marked barrel that re-exports an unmarked module", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/log.ts": "export const debug = () => () => {};\n",
    "packages/common/src/math.ts": marked(PURE),
    "packages/common/src/sansio.ts": marked(
      'export * from "./math";\nexport * from "./log";\n',
    ),
  });

  // Act: 未マーカーのモジュールを re-export するマーカー付き barrel を検査する
  const result = checkSansIo({ rootDir });

  // Assert: re-export 先の未マーカーファイルが報告される
  assert.deepEqual(describeViolations(result.violations), [
    'packages/common/src/sansio.ts:4: runtime import of non-Sans-I/O module "./log" (packages/common/src/log.ts has no marker)',
  ]);
});

test("rejects a marked barrel that has its own code", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/math.ts": marked(PURE),
    "packages/common/src/sansio.ts": marked(
      'export * from "./math";\nexport const extra = 1;\n',
    ),
  });

  // Act: re-export 以外のコードを持つマーカー付き barrel を検査する
  const result = checkSansIo({ rootDir });

  // Assert: barrel 自前のコードが報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/common/src/sansio.ts:4: Sans-I/O barrel must only contain re-exports (`export … from`)",
  ]);
});

test("rejects a marked barrel path that has code but no re-export", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/index.ts": marked("export const value = 42;\n"),
  });

  // Act: re-export を一つも持たないマーカー付き index.ts を検査する
  const result = checkSansIo({ rootDir });

  // Assert: barrel パスでは自前のコードが報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/common/src/index.ts:3: Sans-I/O barrel must only contain re-exports (`export … from`)",
  ]);
});

test("rejects a marked barrel that declares its own types", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/common/src/math.ts": marked(PURE),
    "packages/common/src/sansio.ts": marked(
      'export * from "./math";\nexport interface Own { a: number }\nexport type Alias = string;\n',
    ),
  });

  // Act: 独自の interface / type alias を持つマーカー付き barrel を検査する
  const result = checkSansIo({ rootDir });

  // Assert: re-export 以外の宣言はすべて報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/common/src/sansio.ts:4: Sans-I/O barrel must only contain re-exports (`export … from`)",
    "packages/common/src/sansio.ts:5: Sans-I/O barrel must only contain re-exports (`export … from`)",
  ]);
});

test("rejects bracket-notation access to forbidden members", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'export const now = () => Date["now"]();',
        "export const coin = () => Math[`random`]();",
        'export const ok = (Date: { now: number }) => Date["now"];',
        "",
      ].join("\n"),
    ),
  });

  // Act: 角括弧で時刻・乱数 API を参照するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: ローカル束縛を除き、角括弧表記も報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: `Date.now` (clock)",
    "packages/a/src/pure.ts:4: `Math.random` (randomness)",
  ]);
});

test("rejects Date() calls, aliases and destructuring of Date and Math", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export const stamp = () => Date();",
        "const { random } = Math;",
        "export const coin = () => random();",
        "const { now } = Date;",
        "const D = Date;",
        "export const key = (k: string) => (Math as any)[k]();",
        "export const spread = (a: []) => new Date(...a);",
        "export const viaReflect = () => Reflect.construct(Date, []);",
        "",
      ].join("\n"),
    ),
  });

  // Act: 呼び出し・分割代入・別名・計算キー・spread・値渡しで時刻と乱数に届くファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 許可した形以外の Date / Math の値参照がすべて報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: `Date()` call (clock)",
    "packages/a/src/pure.ts:4: `Math` used as a value (only static members other than `random` are allowed)",
    "packages/a/src/pure.ts:6: `Date` used as a value (only `new Date(<args>)`, `Date.UTC` and `Date.parse` are allowed)",
    "packages/a/src/pure.ts:7: `Date` used as a value (only `new Date(<args>)`, `Date.UTC` and `Date.parse` are allowed)",
    "packages/a/src/pure.ts:8: `Math` used as a value (only static members other than `random` are allowed)",
    "packages/a/src/pure.ts:9: `new Date(...)` with spread arguments (clock)",
    "packages/a/src/pure.ts:10: global `Reflect` (reflection can reach any global)",
    "packages/a/src/pure.ts:10: `Date` used as a value (only `new Date(<args>)`, `Date.UTC` and `Date.parse` are allowed)",
  ]);
});

test("rejects global objects, I/O globals and dynamic code", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export const bytes = () => crypto.getRandomValues(new Uint8Array(4));",
        'export const log = () => console.log("x");',
        "export const later = () => (global as any).setTimeout(() => {}, 1);",
        'export const run = () => eval("1");',
        'export const make = () => new Function("return 1");',
        'export const sneak = () => (() => 0).constructor("return 1")();',
        "export const url = () => import.meta.url;",
        "",
      ].join("\n"),
    ),
  });

  // Act: Web Crypto・console・Node の global・動的コード・import.meta を使うファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: それぞれが理由付きで報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: global `crypto` (randomness)",
    "packages/a/src/pure.ts:4: global `console` (logging)",
    "packages/a/src/pure.ts:5: global `global` (global object access)",
    "packages/a/src/pure.ts:6: global `eval` (dynamic code)",
    "packages/a/src/pure.ts:7: global `Function` (dynamic code)",
    "packages/a/src/pure.ts:8: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:9: `import.meta` (module environment)",
  ]);
});

test("treats ambient declarations as the real globals", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "declare const process: { exit(code: number): never };",
        "export const stop = () => process.exit(1);",
        "",
      ].join("\n"),
    ),
  });

  // Act: declare で禁止グローバルを宣言し直したファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 実行時は本物のグローバルを指すので、宣言と参照の両方が報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: global `process` (process access)",
    "packages/a/src/pure.ts:4: global `process` (process access)",
  ]);
});

test("rejects runtime imports of node:crypto, other builtins and packages", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'import { createHmac } from "node:crypto";',
        'import { randomBytes } from "crypto";',
        'import "buffer";',
        'import { Foo } from "some-package";',
        "export const h = () => [createHmac, randomBytes, Foo];",
        "",
      ].join("\n"),
    ),
  });

  // Act: Node builtin と外部パッケージを実行時 import するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: node: の有無を問わず builtin と外部パッケージがすべて報告される
  assert.deepEqual(describeViolations(result.violations), [
    'packages/a/src/pure.ts:3: runtime import of Node builtin "node:crypto" (use `import type` or inject it)',
    'packages/a/src/pure.ts:4: runtime import of Node builtin "crypto" (use `import type` or inject it)',
    'packages/a/src/pure.ts:5: runtime import of Node builtin "buffer" (use `import type` or inject it)',
    'packages/a/src/pure.ts:6: runtime import of external package "some-package"',
  ]);
});

test("rejects timers, clocks, randomness and async code", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export function schedule(cb: () => void) { setTimeout(cb, 10); }",
        "export const now = () => Date.now();",
        "export const today = () => new Date();",
        "export const coin = () => Math.random() > 0.5;",
        "export async function load() { return 1; }",
        "export const env = () => process.env.DEBUG;",
        'export const lazy = () => import("./other");',
        "",
      ].join("\n"),
    ),
  });

  // Act: 禁止 API を使うファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: それぞれが行番号と理由付きで報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: global `setTimeout` (timer)",
    "packages/a/src/pure.ts:4: `Date.now` (clock)",
    "packages/a/src/pure.ts:5: `new Date()` without arguments (clock)",
    "packages/a/src/pure.ts:6: `Math.random` (randomness)",
    "packages/a/src/pure.ts:7: `async` function (Sans-I/O modules are synchronous)",
    "packages/a/src/pure.ts:8: global `process` (process access)",
    "packages/a/src/pure.ts:9: dynamic `import()`",
  ]);
});

test("rejects a marker that is not on line 1", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/late.ts": `/** header */\n${marked(PURE)}`,
  });

  // Act: 2 行目にマーカーがあるファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: マーカー付きとしては扱わず、位置の誤りを報告する
  assert.equal(result.markedFiles.length, 0);
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/late.ts:2: Sans-I/O marker must be on line 1",
  ]);
});

test("follows runtime imports for facade coverage", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/math.ts": marked(PURE),
    "packages/a/src/types.ts": marked(
      "export interface Shape { size: number }\n",
    ),
    "tools/entry.mts":
      'import { add } from "../packages/a/src/math.ts";\nimport type { Shape } from "../packages/a/src/types.ts";\nexport const f = (s: Shape) => add(s.size, 1);\n',
  });
  const file = (p) => path.join(rootDir, p);

  // Act: エントリからの実行時 import の閉包と、実行時 export の有無を求める
  const closure = runtimeClosure(file("tools/entry.mts"));
  const mathExports = fileHasRuntimeExports(file("packages/a/src/math.ts"));
  const typeExports = fileHasRuntimeExports(file("packages/a/src/types.ts"));

  // Assert: 実行時 import だけが閉包に入り、型だけのファイルは実行時 export を持たない
  assert.ok(closure.has(file("packages/a/src/math.ts")));
  assert.ok(!closure.has(file("packages/a/src/types.ts")));
  assert.equal(mathExports, true);
  assert.equal(typeExports, false);
});

test("the repository passes the static check", () => {
  // Act: 実リポジトリのマーカー付きファイルを検査する
  const result = checkSansIo();

  // Assert: マーカー付きファイルがあり、違反はない
  assert.ok(result.markedFiles.length > 0);
  assert.deepEqual(describeViolations(result.violations), []);
});
