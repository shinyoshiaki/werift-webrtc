/**
 * Property tests of the Sans-I/O static check (`check.mjs`).
 *
 * Claims (each seed writes `WERIFT_SANS_IO_CHECK_STEPS` generated marked files
 * into one fake repository and checks them together):
 * - G1: a forbidden global (`FORBIDDEN_GLOBALS`) referenced in any generated
 *   form (direct, shorthand property, `{ k: g }`, spread, array, argument,
 *   `export default`, `??` / ternary, class static field, default parameter,
 *   template expression, `typeof`, export specifier, ...) at any generated
 *   position (top level, function, arrow, class method) is reported at least
 *   once when nothing in the file declares that name, and never when the file
 *   declares it (const, function, import from a marked file, parameter).
 * - M1: reading `constructor` / `__proto__` in any generated form (`.x`,
 *   `?.x`, `["x"]`, `` [`x`] ``, `[("x")]`, destructuring with a plain,
 *   shorthand, computed or nested key, parameter destructuring, destructuring
 *   assignment, `for … of`) is reported at least once; the same forms with a
 *   harmless key (`constructorName`) and object literal keys are not.
 * - C1: a runtime import of `crypto` / `node:crypto` is reported exactly when
 *   it is not a named import of `LIB_JUDGED_CRYPTO_EXPORTS` only (randomness,
 *   HMAC, hash, `timingSafeEqual`; aliases and `type` specifiers allowed):
 *   one other export (cipher, signature, key, ...) among the names, a
 *   namespace or default import, or a re-export is always reported.
 *
 * CI defaults (`npm run test:sans-io`): 20 seeds × 12 files. Replay one seed
 * with `WERIFT_SANS_IO_CHECK_SEED=<n> WERIFT_SANS_IO_CHECK_SEEDS=1
 * WERIFT_SANS_IO_CHECK_STEPS=<steps>`; a deeper search raises `_SEEDS` /
 * `_STEPS`. The check is deterministic, so a failing seed is a counterexample
 * (no retry).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { seededRandom } from "../../packages/pbt/src/random.ts";
import { propertySeeds } from "../../packages/pbt/src/seeds.ts";
import {
  checkSansIo,
  FORBIDDEN_GLOBALS,
  LIB_JUDGED_CRYPTO_EXPORTS,
} from "./check.mjs";
import { arrangeRepository, marked } from "./testUtil.mjs";

const PREFIX = "WERIFT_SANS_IO_CHECK";
const property = propertySeeds(PREFIX, { seeds: 20, steps: 12 });
const titleOf = (claim, seed) =>
  property.title(claim).replaceAll("$seed", String(seed));

// --- G1: 禁止 global の参照形 ---------------------------------------------

/** Expression forms of a reference to `g` (`a` is a local in scope). */
const EXPRESSION_FORMS = {
  direct: (g) => `${g}`,
  shorthand: (g) => `{ ${g} }`,
  keyValue: (g) => `{ k: ${g} }`,
  spread: (g) => `{ ...(${g} as object) }`,
  array: (g) => `[${g}]`,
  argument: (g) => `identity(${g})`,
  nullish: (g) => `(a ?? ${g})`,
  ternary: (g) => `(a ? ${g} : 0)`,
  template: (g) => `\`\${${g}}\``,
  typeofExpr: (g) => `typeof ${g}`,
  asCast: (g) => `(${g} as unknown)`,
  arrowBody: (g) => `(() => ${g})`,
};

/** Wraps an expression in a position; `param` names the enclosing parameter. */
const POSITIONS = {
  topLevel: (e) => `export const v = ((a: any) => ${e})(0);`,
  functionBody: (e, param = "a") =>
    `export function f(${param}: any) { return ${e}; }`,
  arrow: (e, param = "a") => `export const f = (${param}: any) => ${e};`,
  classMethod: (e, param = "a") =>
    `export class C { m(${param}: any) { return ${e}; } }`,
};

/** Statement forms that only exist at the top level. */
const STATEMENT_FORMS = {
  exportDefault: (g) => `export default ${g};`,
  exportSpecifier: (g) => `export { ${g} };`,
  exportAlias: (g) => `export { ${g} as alias };`,
  staticField: (g) => `export class S { static s = ${g}; }`,
  defaultParameter: (g) => `export const d = (p: unknown = ${g}) => p;`,
};

/** Ways to declare `g` in the file, so it is not the global. */
const SHADOWS = ["const", "function", "import", "parameter"];

// `eval` は strict mode で束縛できない（宣言できない）ので、shadow しない
const unshadowable = new Set(["eval"]);

function drawGlobalCase(random, index) {
  const globals = [...FORBIDDEN_GLOBALS.keys()];
  const g = random.pick(globals);
  const useStatement = random.chance(0.3);
  const formName = useStatement
    ? random.pick(Object.keys(STATEMENT_FORMS))
    : random.pick(Object.keys(EXPRESSION_FORMS));
  const positionName = useStatement
    ? "topLevel"
    : random.pick(Object.keys(POSITIONS));
  let shadow = unshadowable.has(g) || !random.chance(0.5) ? "none" : null;
  if (shadow === null) {
    const choices = SHADOWS.filter(
      (s) =>
        s !== "parameter" || (!useStatement && positionName !== "topLevel"),
    );
    shadow = random.pick(choices);
  }

  const lines = [
    "const identity = (x: unknown) => x;",
    "export const keep = identity;",
  ];
  const extraFiles = {};
  if (shadow === "const") {
    lines.push(`const ${g}: any = identity(1);`);
  } else if (shadow === "function") {
    lines.push(`function ${g}(): number { return 1; }`);
  } else if (shadow === "import") {
    lines.push(`import { ${g} } from "./dep${index}";`);
    extraFiles[`packages/p/src/dep${index}.ts`] = marked(
      `export const ${g} = 1;\n`,
    );
  }
  const code = useStatement
    ? STATEMENT_FORMS[formName](g)
    : POSITIONS[positionName](
        EXPRESSION_FORMS[formName](g),
        shadow === "parameter" ? g : "a",
      );
  // パラメータで shadow するとき、式の中の `a` は使えないので 0 に置き換える
  lines.push(
    shadow === "parameter" ? code.replace(/\ba\b(?! as)/g, "0") : code,
  );
  return {
    g,
    formName,
    positionName,
    shadow,
    text: marked(`${lines.join("\n")}\n`),
    extraFiles,
  };
}

// --- M1: constructor / __proto__ の読み取り形 -----------------------------

/** Statements that read property `k` of `x`, binding the result if needed. */
const MEMBER_FORMS = {
  dot: (k) => `return x.${k};`,
  optionalDot: (k) => `return x?.${k};`,
  bracket: (k) => `return x["${k}"];`,
  optionalBracket: (k) => `return x?.["${k}"];`,
  template: (k) => `return x[\`${k}\`];`,
  parenthesized: (k) => `return x[("${k}")];`,
  binding: (k) => `const { ${k}: v } = x; return v;`,
  shorthandBinding: (k) => `const { ${k} } = x; return ${k};`,
  computedBinding: (k) => `const { ["${k}"]: v } = x; return v;`,
  nestedBinding: (k) => `const { a: { ${k}: v } } = x; return v;`,
  arrayNestedBinding: (k) => `const [{ ${k}: v }] = x; return v;`,
  parameterBinding: (k) => `return (({ ${k}: v }: any) => v)(x);`,
  assignment: (k) => `let v: any; ({ ${k}: v } = x); return v;`,
  computedAssignment: (k) => `let v: any; ({ ["${k}"]: v } = x); return v;`,
  nestedAssignment: (k) => `let v: any; ({ a: { ${k}: v } } = x); return v;`,
  arrayAssignment: (k) => `let v: any; [{ ${k}: v }] = x; return v;`,
  forOfBinding: (k) => `for (const { ${k}: v } of x) return v; return 0;`,
  forOfAssignment: (k) =>
    `let v: any; for ({ ${k}: v } of x) return v; return 0;`,
};

/** Statements that only use `k` as a key being written, never as a read. */
const SAFE_FORMS = {
  objectLiteral: (k) => `return { ${k}: 1 };`,
  quotedObjectLiteral: (k) => `return { "${k}": 1 };`,
  methodName: (k) => `return { ${k}() { return 1; } };`,
};

const MEMBERS = ["constructor", "__proto__"];

function drawMemberCase(random) {
  const member = random.pick(MEMBERS);
  const mode = random.pick(["read", "harmlessKey", "literalKey"]);
  const formName =
    mode === "literalKey"
      ? random.pick(Object.keys(SAFE_FORMS))
      : random.pick(Object.keys(MEMBER_FORMS));
  const key = mode === "harmlessKey" ? `${member}Name` : member;
  const body =
    mode === "literalKey"
      ? SAFE_FORMS[formName](key)
      : MEMBER_FORMS[formName](key);
  // __proto__ のメソッド名は特別扱いされないが、意味が紛らわしいので constructor だけで試す
  const wrapper = random.pick(["function", "arrow", "method"]);
  const code =
    wrapper === "function"
      ? `export function f(x: any): any { ${body} }`
      : wrapper === "arrow"
        ? `export const f = (x: any): any => { ${body} };`
        : `export class C { m(x: any): any { ${body} } }`;
  return {
    member,
    mode,
    formName,
    expectViolation: mode === "read",
    text: marked(`${code}\n`),
  };
}

// --- C1: crypto の import の形 ---------------------------------------------

/** `crypto` exports that stay forbidden in marked files. */
const FORBIDDEN_CRYPTO_EXPORTS = [
  "createCipheriv",
  "createDecipheriv",
  "createSign",
  "createVerify",
  "sign",
  "createECDH",
  "createPrivateKey",
  "generateKeyPairSync",
  "X509Certificate",
  "hkdfSync",
  "pbkdf2Sync",
];

/** Import forms of `crypto`; `named` / `forbiddenMixed` draw the names. */
const CRYPTO_FORMS = [
  "named",
  "forbiddenMixed",
  "namespace",
  "default",
  "reexport",
];

function drawCryptoCase(random) {
  const specifier = random.pick(["crypto", "node:crypto"]);
  const form = random.pick(CRYPTO_FORMS);
  const allowed = [...LIB_JUDGED_CRYPTO_EXPORTS];
  const names = [];
  const count = random.int(1, 4);
  for (let i = 0; i < count; i++) {
    const n = random.pick(allowed);
    if (!names.includes(n)) names.push(n);
  }
  if (form === "forbiddenMixed") {
    names.splice(
      random.int(0, names.length + 1),
      0,
      random.pick(FORBIDDEN_CRYPTO_EXPORTS),
    );
  }
  // 別名と type 付きの指定子を混ぜる（どちらも可否を変えない）
  const specifiers = names.map((n, i) =>
    random.chance(0.3) ? `${n} as alias${i}` : n,
  );
  if (random.chance(0.3)) specifiers.push("type Hash");
  const line =
    form === "namespace"
      ? `import * as nodeCrypto from "${specifier}";`
      : form === "default"
        ? `import nodeCrypto from "${specifier}";`
        : form === "reexport"
          ? `export { ${names[0]} } from "${specifier}";`
          : `import { ${specifiers.join(", ")} } from "${specifier}";`;
  return {
    specifier,
    form,
    names,
    expectViolation: form !== "named",
    text: marked(`${line}\nexport const keep = 1;\n`),
  };
}

// --- 実行と被覆の記録 --------------------------------------------------------

const seen = {
  globalForms: new Set(),
  positions: new Set(),
  shadows: new Set(),
  memberForms: new Set(),
  modes: new Set(),
  cryptoForms: new Set(),
  cryptoNames: new Set(),
};

for (const seed of property.seeds) {
  test(
    titleOf(
      "G1 forbidden globals are reported in every reference form unless the file declares them",
      seed,
    ),
    () => {
      // Arrange: 1 つのリポジトリに STEPS 個のマーカー付きファイルを生成する
      const random = seededRandom(seed);
      const files = {};
      const cases = new Map();
      for (let i = 0; i < property.steps; i++) {
        const c = drawGlobalCase(random, i);
        const file = `packages/p/src/case${i}.ts`;
        files[file] = c.text;
        Object.assign(files, c.extraFiles);
        cases.set(file, c);
        seen.globalForms.add(c.formName);
        seen.positions.add(c.positionName);
        seen.shadows.add(c.shadow);
      }
      const rootDir = arrangeRepository(files);

      // Act: まとめて静的検査する
      const { violations } = checkSansIo({ rootDir });

      // Assert: 宣言がなければその global の違反が 1 件以上、宣言があれば違反 0 件
      for (const [file, c] of cases) {
        const own = violations.filter((v) => v.file === file);
        const label = `${file} (${c.g}, ${c.formName}, ${c.positionName}, shadow=${c.shadow})\n${c.text}`;
        if (c.shadow === "none") {
          assert.ok(
            own.some((v) => v.reason.startsWith(`global \`${c.g}\``)),
            `expected a violation for ${label}\ngot ${JSON.stringify(own)}`,
          );
        } else {
          assert.deepEqual(own, [], `expected no violation for ${label}`);
        }
      }
      // 依存ファイル（shadow 用の import 先）も違反なし
      assert.deepEqual(
        violations.filter((v) => !cases.has(v.file)),
        [],
      );
    },
  );

  test(
    titleOf(
      "M1 constructor / __proto__ reads are reported in every read form, never for other keys",
      seed,
    ),
    () => {
      // Arrange: 読み取りの書き方を生成したファイルを STEPS 個置く
      const random = seededRandom(seed ^ 0x5a5a5a5a);
      const files = {};
      const cases = new Map();
      for (let i = 0; i < property.steps; i++) {
        const c = drawMemberCase(random);
        const file = `packages/p/src/member${i}.ts`;
        files[file] = c.text;
        cases.set(file, c);
        seen.memberForms.add(c.formName);
        seen.modes.add(c.mode);
      }
      const rootDir = arrangeRepository(files);

      // Act: まとめて静的検査する
      const { violations } = checkSansIo({ rootDir });

      // Assert: 読み取りなら `.member` の違反が 1 件以上、それ以外は違反 0 件
      for (const [file, c] of cases) {
        const own = violations.filter((v) => v.file === file);
        const label = `${file} (${c.member}, ${c.mode}, ${c.formName})\n${c.text}`;
        if (c.expectViolation) {
          assert.ok(
            own.some((v) => v.reason.startsWith(`\`.${c.member}\` access`)),
            `expected a violation for ${label}\ngot ${JSON.stringify(own)}`,
          );
        } else {
          assert.deepEqual(own, [], `expected no violation for ${label}`);
        }
      }
    },
  );

  test(
    titleOf(
      "C1 crypto imports are reported unless they only name randomness, HMAC and hash exports",
      seed,
    ),
    () => {
      // Arrange: crypto の import の形と名前を生成したファイルを STEPS 個置く
      const random = seededRandom(seed ^ 0x3c3c3c3c);
      const files = {};
      const cases = new Map();
      for (let i = 0; i < property.steps; i++) {
        const c = drawCryptoCase(random);
        const file = `packages/p/src/crypto${i}.ts`;
        files[file] = c.text;
        cases.set(file, c);
        seen.cryptoForms.add(c.form);
        for (const n of c.names) seen.cryptoNames.add(n);
      }
      const rootDir = arrangeRepository(files);

      // Act: まとめて静的検査する
      const { violations } = checkSansIo({ rootDir });

      // Assert: 許可名だけの named import は違反 0 件、それ以外は builtin の違反がちょうど 1 件
      for (const [file, c] of cases) {
        const own = violations.filter((v) => v.file === file);
        const label = `${file} (${c.specifier}, ${c.form}, ${c.names.join(",")})\n${c.text}`;
        if (c.expectViolation) {
          assert.equal(own.length, 1, `expected one violation for ${label}`);
          assert.ok(
            own[0].reason.startsWith(
              `runtime import of Node builtin "${c.specifier}"`,
            ),
            `unexpected violation for ${label}: ${own[0].reason}`,
          );
        } else {
          assert.deepEqual(own, [], `expected no violation for ${label}`);
        }
      }
    },
  );
}

test("the default seeds draw every reference form, position, shadow, read form and crypto import form", {
  skip: property.seedSelected && "a seed is selected",
}, () => {
  // Assert: 生成器がすべての書き方を少なくとも 1 回試している（被覆の確認）
  assert.deepEqual(
    [...seen.globalForms].sort(),
    [...Object.keys(EXPRESSION_FORMS), ...Object.keys(STATEMENT_FORMS)].sort(),
  );
  assert.deepEqual([...seen.positions].sort(), Object.keys(POSITIONS).sort());
  assert.deepEqual([...seen.shadows].sort(), [...SHADOWS, "none"].sort());
  assert.deepEqual(
    [...seen.memberForms].sort(),
    [...Object.keys(MEMBER_FORMS), ...Object.keys(SAFE_FORMS)].sort(),
  );
  assert.deepEqual([...seen.modes].sort(), [
    "harmlessKey",
    "literalKey",
    "read",
  ]);
  assert.deepEqual([...seen.cryptoForms].sort(), [...CRYPTO_FORMS].sort());
  // 許可名と禁止名の両方が少なくとも 1 回ずつ出ている
  assert.deepEqual(
    [...seen.cryptoNames].filter((n) => LIB_JUDGED_CRYPTO_EXPORTS.has(n)).sort(),
    [...LIB_JUDGED_CRYPTO_EXPORTS].sort(),
  );
  assert.ok(
    [...seen.cryptoNames].some((n) => FORBIDDEN_CRYPTO_EXPORTS.includes(n)),
  );
});
