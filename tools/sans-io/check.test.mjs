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

test("leaves time and randomness to the scriptc --lib build", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'import { randomBytes, randomUUID as uuid } from "node:crypto";',
        'import { randomInt } from "crypto";',
        "export const now = () => Date.now() + Date().length + new Date().getTime();",
        'export const coin = () => Math.random() + Math["random"]();',
        "const { random } = Math;",
        "const D = Date;",
        "export const alias = () => random() + new D().getTime();",
        "export const mono = () => performance.now();",
        "export const web = () => crypto.getRandomValues(new Uint8Array(4));",
        "export const node = () => [randomBytes(4), uuid(), randomInt(10)];",
        "",
      ].join("\n"),
    ),
  });

  // Act: 時刻・乱数の API（Date / Math.random / performance / Web crypto / crypto の乱数 export）だけを使うファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 静的検査では違反にせず、マーカーの可否は固定版 scriptc の --lib ビルドに任せる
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
        'export const sneak = () => (() => 0)["constructor"]("return 1")();',
        "export const proto = (o: object) => o[`__proto__`];",
        'export const ok = (o: { constructorName: string }) => o["constructorName"];',
        "",
      ].join("\n"),
    ),
  });

  // Act: 角括弧の固定キーで .constructor / __proto__ に届くファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: ドット表記と同じく報告され、無関係なキーは誤検出しない
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:4: `.__proto__` access (reaches `Function`, dynamic code)",
  ]);
});

test("rejects destructuring of forbidden members", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export const ctor = (f: () => number) => { const { constructor: F } = f; return F; };",
        'export const proto = (o: object) => { const { "__proto__": p } = o as any; return p; };',
        "export const short = (o: { constructor: unknown }) => { const { constructor } = o; return constructor; };",
        "export const ok = (o: { constructorName: string }) => { const { constructorName } = o; return constructorName; };",
        "",
      ].join("\n"),
    ),
  });

  // Act: 分割代入で .constructor / __proto__ を取り出すファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: プロパティアクセスと同じく報告され、無関係な名前は誤検出しない
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:4: `.__proto__` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:5: `.constructor` access (reaches `Function`, dynamic code)",
  ]);
});

test("rejects forbidden globals referenced through shorthand properties and export specifiers", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export const deps = { setTimeout, console, process };",
        "export { fetch, queueMicrotask as microtask };",
        "",
      ].join("\n"),
    ),
  });

  // Act: shorthand プロパティと export 指定子でグローバルを参照するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 参照ごとに報告される（同じファイルで宣言されたプロパティ名として除外しない）
  assert.deepEqual(
    describeViolations(result.violations).map((v) => v.replace(/ \(.*\)$/, "")),
    [
      "packages/a/src/pure.ts:3: global `setTimeout`",
      "packages/a/src/pure.ts:3: global `console`",
      "packages/a/src/pure.ts:3: global `process`",
      "packages/a/src/pure.ts:4: global `fetch`",
      "packages/a/src/pure.ts:4: global `queueMicrotask`",
    ],
  );
});

test("accepts shorthand properties and export specifiers of local bindings", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "const setTimeout = (f: () => void) => f();",
        "const console = { log: (_: string) => {} };",
        "export const deps = { setTimeout, console };",
        "export { setTimeout as schedule };",
        "export { add as process };",
        "const add = (a: number, b: number) => a + b;",
        "",
      ].join("\n"),
    ),
  });

  // Act: 同名のローカル宣言を shorthand と export 指定子で参照するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: ローカルの値と公開名は違反にしない
  assert.deepEqual(describeViolations(result.violations), []);
});

test("rejects constructor / __proto__ read through computed keys and destructuring assignment", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'export const a = (x: object) => { const { ["constructor"]: F } = x as any; return F; };',
        "export const b = (x: object) => { const { [`__proto__`]: p } = x as any; return p; };",
        "export const c = (x: object) => { let F; ({ constructor: F } = x as any); return F; };",
        "export const d = (x: object) => { let F; ({ a: { constructor: F } } = { a: x } as any); return F; };",
        'export const e = (x: object) => (x as any)?.["constructor"];',
        "export const ok = { constructor: 1, __proto__: null };",
        "",
      ].join("\n"),
    ),
  });

  // Act: 計算キーの分割代入、代入による分割代入、?. を検査する
  const result = checkSansIo({ rootDir });

  // Assert: どれも読み取りとして報告され、オブジェクトリテラルのキー（書き込み）は対象外
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:4: `.__proto__` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:5: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:6: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:7: `.constructor` access (reaches `Function`, dynamic code)",
  ]);
});

test("scans .mts / .cts / .tsx sources and skips declaration files", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/m.mts": marked("export const m = () => setTimeout;\n"),
    "packages/a/src/c.cts": marked("export const c = () => console;\n"),
    "packages/a/src/x.tsx": marked("export const x = () => process;\n"),
    "packages/a/src/types.d.mts": marked("export declare const t: number;\n"),
  });

  // Act: .ts 以外の TypeScript ファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 3 つともマーカー付きとして検査され、.d.mts は対象外
  assert.deepEqual(result.markedFiles.map((f) => path.basename(f)).sort(), [
    "c.cts",
    "m.mts",
    "x.tsx",
  ]);
  assert.deepEqual(
    describeViolations(result.violations).map((v) => v.replace(/ \(.*\)$/, "")),
    [
      "packages/a/src/c.cts:3: global `console`",
      "packages/a/src/m.mts:3: global `setTimeout`",
      "packages/a/src/x.tsx:3: global `process`",
    ],
  );
});

test("rejects global objects, I/O globals and dynamic code", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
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

  // Act: console・Node の global・動的コード・import.meta を使うファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: それぞれが理由付きで報告される
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/pure.ts:3: global `console` (logging)",
    "packages/a/src/pure.ts:4: global `global` (global object access)",
    "packages/a/src/pure.ts:5: global `eval` (dynamic code)",
    "packages/a/src/pure.ts:6: global `Function` (dynamic code)",
    "packages/a/src/pure.ts:7: `.constructor` access (reaches `Function`, dynamic code)",
    "packages/a/src/pure.ts:8: `import.meta` (module environment)",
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

test("leaves HMAC, hash and timingSafeEqual of crypto to the scriptc --lib build", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'import { createHmac } from "node:crypto";',
        'import { randomBytes, createHash as hash } from "crypto";',
        'import { timingSafeEqual, type Hash } from "node:crypto";',
        "export const mac = (key: Buffer, data: Buffer) => createHmac(\"sha256\", key).update(data).digest();",
        "export const md5 = (data: Buffer): Buffer => hash(\"md5\").update(data).digest();",
        "export const same = (a: Buffer, b: Buffer) => timingSafeEqual(a, b);",
        "export const nonce = () => randomBytes(4);",
        "export type H = Hash;",
        "",
      ].join("\n"),
    ),
  });

  // Act: crypto の HMAC・hash・timingSafeEqual（と乱数）だけを named import するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 静的検査では違反にせず、マーカーの可否は固定版 scriptc の --lib ビルドに任せる
  assert.deepEqual(describeViolations(result.violations), []);
});

test("rejects other crypto exports, mixed, namespace and default imports, re-exports, other builtins and packages", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        'import { createCipheriv } from "node:crypto";',
        'import { createHmac, createSign } from "crypto";',
        'import * as nodeCrypto from "crypto";',
        'export { randomBytes as rb } from "crypto";',
        'import "buffer";',
        'import { Foo } from "some-package";',
        'import nodeCryptoDefault from "node:crypto";',
        'export { createHash } from "node:crypto";',
        'import { createECDH, hkdfSync, X509Certificate } from "node:crypto";',
        "export const h = () => [createCipheriv, createHmac, createSign, nodeCrypto, Foo, nodeCryptoDefault, createECDH, hkdfSync, X509Certificate];",
        "",
      ].join("\n"),
    ),
  });

  // Act: cipher・署名・鍵の crypto export、許可名と禁止名を混ぜた import、namespace / default import、re-export、他の builtin、外部パッケージを実行時 import するファイルを検査する
  const result = checkSansIo({ rootDir });

  // Assert: 乱数・HMAC・hash だけの named import 以外は、node: の有無を問わず builtin と外部パッケージがすべて報告される
  assert.deepEqual(describeViolations(result.violations), [
    'packages/a/src/pure.ts:3: runtime import of Node builtin "node:crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:4: runtime import of Node builtin "crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:5: runtime import of Node builtin "crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:6: runtime import of Node builtin "crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:7: runtime import of Node builtin "buffer" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:8: runtime import of external package "some-package"',
    'packages/a/src/pure.ts:9: runtime import of Node builtin "node:crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:10: runtime import of Node builtin "node:crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
    'packages/a/src/pure.ts:11: runtime import of Node builtin "node:crypto" (use `import type` or inject it; only the randomness, HMAC and hash exports of "crypto" are allowed)',
  ]);
});

test("rejects timers, process, async code and dynamic import", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/pure.ts": marked(
      [
        "export function schedule(cb: () => void) { setTimeout(cb, 10); }",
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
    "packages/a/src/pure.ts:4: `async` function (Sans-I/O modules are synchronous)",
    "packages/a/src/pure.ts:5: global `process` (process access)",
    "packages/a/src/pure.ts:6: dynamic `import()`",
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

test("accepts a marker after a BOM and rejects lookalike markers on line 1", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/bom.ts": `\uFEFF${marked(PURE)}`,
    "packages/a/src/suffix.ts": `// werift:sans-iox\n\n${PURE}`,
    "packages/a/src/nospace.ts": `//werift:sans-io\n\n${PURE}`,
  });

  // Act: BOM 付きのマーカーと、マーカーに似た 1 行目を検査する
  const result = checkSansIo({ rootDir });

  // Assert: BOM 付きはマーカー付きとして扱い、境界のない接尾辞は別の語とみなし、
  // 書式の崩れたマーカーは違反にする
  assert.deepEqual(
    result.markedFiles.map((f) => path.basename(f)),
    ["bom.ts"],
  );
  assert.deepEqual(describeViolations(result.violations), [
    "packages/a/src/nospace.ts:1: Sans-I/O marker on line 1 must start with `// werift:sans-io `",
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
