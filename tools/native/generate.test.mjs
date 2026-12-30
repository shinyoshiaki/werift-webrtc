import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ANDROID_TARGET, IOS_TARGETS } from "./bindings.mjs";
import {
  archivePath,
  CROSS_TARGETS,
  parseBuildArgs,
  scriptcProfile,
} from "./build.mjs";
import { emitRustSchema } from "./emit-rust.mjs";
import { generateAll, staleFiles } from "./generate.mjs";
import {
  createModel,
  hashOf,
  loadModel,
  nativeDir,
  parseType,
} from "./schema.mjs";

/** The smallest definition the generator accepts, with parts replaced. */
function arrangeDefinition({ profile = {}, schema = {} } = {}) {
  return [
    {
      name: "x",
      prefix: "x_",
      exports: [
        {
          export: "f",
          symbol: "x_f",
          params: [["data", "bytes"]],
          returns: "f64",
          doc: "f",
        },
      ],
      ...profile,
    },
    {
      format: 1,
      enums: { E: { doc: "E", values: { a: 1 } } },
      structs: { S: { doc: "S", fields: [["n", "u16"]] } },
      unions: {},
      emit: {},
      ...schema,
    },
  ];
}

test("コミットされた生成物は再生成と一致し、違えば名前が返る", (t) => {
  // Arrange
  const files = generateAll(loadModel());
  const dir = mkdtempSync(path.join(os.tmpdir(), "werift-native-generate-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const small = new Map([
    ["same", "a"],
    ["different", "b"],
    ["missing", "c"],
  ]);
  writeFileSync(path.join(dir, "same"), "a");
  writeFileSync(path.join(dir, "different"), "x");
  // Act / Assert: リポジトリの生成物は最新
  assert.deepEqual(staleFiles(files), []);
  // Act / Assert: 中身の違うファイルと、ないファイルを検出する
  assert.deepEqual(staleFiles(small, dir), ["different", "missing"]);
});

test("hash は ABI の変更で変わり、説明文では変わらない", () => {
  // Arrange
  const [profile, schema] = arrangeDefinition();
  const base = hashOf(profile, schema);
  // Act / Assert: doc だけの変更
  const documented = structuredClone(profile);
  documented.exports[0].doc = "another text";
  assert.equal(hashOf(documented, schema), base);
  // Act / Assert: 引数の型とフィールドの順の変更
  const changed = structuredClone(profile);
  changed.exports[0].params[0][1] = "string";
  assert.notEqual(hashOf(changed, schema), base);
  const widened = structuredClone(schema);
  widened.structs.S.fields[0][1] = "u32";
  assert.notEqual(hashOf(profile, widened), base);
});

test("壊れた定義を拒否する", () => {
  const cases = [
    [{ schema: { format: 2 } }, /format/],
    [{ schema: { enums: { E: { values: { a: 1, b: 1 } } } } }, /distinct/],
    [{ schema: { enums: { E: { values: { a: 256 } } } } }, /u8/],
    [
      { schema: { structs: { S: { fields: [["n", "u64"]] } } } },
      /unknown type/,
    ],
    [
      {
        schema: { structs: { S: { fields: [["a", "T"]] }, T: { fields: [] } } },
      },
      /before it is declared/,
    ],
    [
      {
        schema: {
          structs: {
            S: {
              fields: [
                ["n", "u8"],
                ["n", "u8"],
              ],
            },
          },
        },
      },
      /repeated field/,
    ],
    [
      { schema: { structs: { S: { fields: [["n", "u8"]], redact: ["m"] } } } },
      /redact/,
    ],
    [
      {
        schema: { unions: { U: { variants: { a: { tag: 0, fields: [] } } } } },
      },
      /tags/,
    ],
    [
      { schema: { emit: { ts: { encode: ["X"], decode: [] } } } },
      /unknown type/,
    ],
    [
      { profile: { exports: [{ symbol: "y_f", params: [], returns: "f64" }] } },
      /symbol/,
    ],
    [
      { profile: { exports: [{ symbol: "x_f", params: [], returns: "i32" }] } },
      /return/,
    ],
    [
      {
        profile: {
          exports: [{ symbol: "x_f", params: [["a", "i64"]], returns: "f64" }],
        },
      },
      /parameter/,
    ],
  ];
  for (const [change, message] of cases) {
    // Act / Assert: 壊した箇所を示す理由で拒否する
    assert.throws(() => createModel(...arrangeDefinition(change)), message);
  }
});

test("型の表記を分解する", () => {
  // Act / Assert: 基本の型と、list・optional の指定に分かれる
  assert.deepEqual(parseType("u16[]?", {}, {}), {
    base: "u16",
    kind: "scalar",
    list: true,
    optional: true,
  });
  // Act / Assert: 指定の順が逆の表記は受け付けない
  assert.throws(() => parseType("u16?[]", {}, {}), /invalid type/);
});

test("Rust の union には、emit にある向きのコードだけを出す", () => {
  // Arrange: enum を含む union。enum の読み書きも、使う向きにしか生成されない
  const unions = {
    U: {
      doc: "U",
      variants: { a: { tag: 1, doc: "a", fields: [["e", "E"]] } },
    },
  };
  const emitted = (rust) =>
    emitRustSchema(
      createModel(...arrangeDefinition({ schema: { unions, emit: { rust } } })),
    );
  const directions = (text) => [
    text.includes("E::read(r)?"),
    text.includes("e.write(out)"),
    text.includes("fn write(&self"),
  ];
  // Act / Assert: 読むだけ・書くだけ・両方
  assert.deepEqual(directions(emitted({ encode: [], decode: ["U"] })), [
    true,
    false,
    false,
  ]);
  assert.deepEqual(directions(emitted({ encode: ["U"], decode: [] })), [
    false,
    true,
    true,
  ]);
  assert.deepEqual(directions(emitted({ encode: ["U"], decode: ["U"] })), [
    true,
    true,
    true,
  ]);
});

test("scriptc の profile には型だけを渡す", () => {
  // Arrange
  const model = createModel(...arrangeDefinition());
  // Act: 定義から、scriptc に渡す profile を作る
  const profile = scriptcProfile(model, "/entry.mts");
  // Assert: 引数名と説明は scriptc の profile の形式にない
  assert.deepEqual(profile.exports, [
    { export: "f", symbol: "x_f", params: ["bytes"], returns: "f64" },
  ]);
  assert.equal(profile.abi.instance_per_thread, true);
  assert.equal(profile.callbacks, undefined);
});

test("native:build の引数を検証する", () => {
  // Act / Assert: 省略時は host 向けで、target の名前を受け取る
  assert.deepEqual(parseBuildArgs([]), { target: "host", sctp: false });
  assert.deepEqual(parseBuildArgs(["--target", "aarch64-linux-android"]), {
    target: "aarch64-linux-android",
    sctp: false,
  });
  // Act / Assert: SCTP を含める指定は、単独でも target と一緒でも受け取る
  assert.deepEqual(parseBuildArgs(["--with-sctp"]), {
    target: "host",
    sctp: true,
  });
  assert.deepEqual(
    parseBuildArgs(["--target", "aarch64-apple-ios", "--with-sctp"]),
    { target: "aarch64-apple-ios", sctp: true },
  );
  // Act / Assert: 値のない指定・未知の引数は、使い方を示して断る
  for (const args of [["--target"], ["x"], ["--target", "--with-sctp"]]) {
    assert.throws(() => parseBuildArgs(args), /usage/);
  }
  // Act / Assert: 未知の target は、何も書かないうちに断る。scriptc だけの名前も受け取らない
  for (const target of ["../x", "toString", "aarch64-apple-ios-simulator"]) {
    assert.throws(() => parseBuildArgs(["--target", target]), /unknown target/);
  }
});

test("package の target は、cargo・build.rs・scriptc の間で名前が合う", () => {
  // Arrange: `rustc --print target-list`（1.90）と scriptc 0.6.0 にある名前
  const expected = {
    "aarch64-linux-android": "aarch64-linux-android",
    "aarch64-apple-ios": "aarch64-apple-ios",
    "aarch64-apple-ios-sim": "aarch64-apple-ios-simulator",
  };
  const buildRs = readFileSync(path.join(nativeDir, "rust/build.rs"), "utf8");
  // Act
  const scriptcNames = Object.fromEntries(
    Object.entries(CROSS_TARGETS).map(([rust, t]) => [rust, t.scriptcTarget]),
  );
  // Assert: cargo に渡す名前は Rust のもので、scriptc にはその対応する名前を渡す
  assert.deepEqual(scriptcNames, expected);
  assert.deepEqual(
    [ANDROID_TARGET, ...IOS_TARGETS].sort(),
    Object.keys(expected).sort(),
  );
  // Assert: archive の出力先は、build.rs が TARGET から決める directory である
  for (const target of Object.keys(expected)) {
    assert.equal(
      archivePath(target),
      path.join(nativeDir, "build", target, "libwerift_native.a"),
    );
    // build.rs の案内のコマンドも、そのまま受け取れる
    assert.deepEqual(parseBuildArgs(["--target", target]), {
      target,
      sctp: false,
    });
  }
  assert.match(buildRs, /let target = env::var\("TARGET"\)/);
  assert.match(buildRs, /else \{\s*target\.as_str\(\)\s*\}/);
  assert.match(buildRs, /\.join\("\.\.\/build"\)\s*\.join\(name\)/);
});

test("SCTP は、指定したときだけ archive に入る", () => {
  // Arrange
  const model = loadModel();
  const symbols = (optional) =>
    scriptcProfile(model, "entry.mts", optional).exports.map((e) => e.symbol);

  // Act
  const [without, withSctp] = [symbols(), symbols(["sctp"])];

  // Assert: 指定すると、profile.json のすべての export が入る
  assert.deepEqual(
    withSctp,
    model.exports.map((e) => e.symbol),
  );
  // Assert: 指定しないと、SCTP だけがない
  assert.deepEqual(
    withSctp.filter((symbol) => !without.includes(symbol)),
    withSctp.filter((symbol) => symbol.startsWith("werift_sctp_")),
  );
  assert.ok(without.includes("werift_turn_new"));
  // Assert: 2 つの archive は別の directory にあり、build.rs が feature で選ぶ
  assert.equal(
    archivePath("host", { sctp: true }),
    path.join(nativeDir, "build/host/sctp/libwerift_native.a"),
  );
  const buildRs = readFileSync(path.join(nativeDir, "rust/build.rs"), "utf8");
  assert.match(buildRs, /"CARGO_FEATURE_SCTP"/);
  assert.match(buildRs, /\.join\(if sctp \{ "sctp" \} else \{ "" \}\)/);
});

test("optional_slices の接頭辞に合う export がなければ拒否する", () => {
  // Arrange
  const [profile, schema] = arrangeDefinition({
    profile: { optional_slices: { y: { symbols: "x_y_", doc: "y" } } },
  });
  // Act / Assert
  assert.throws(() => createModel(profile, schema), /optional slice y/);
});

test("既定の入口は SCTP の module を読み込まない", () => {
  // Arrange: import だけでも、module の表の初期化が archive に残る
  const load = (name) => readFileSync(path.join(nativeDir, name), "utf8");
  const imports = (text) =>
    [...text.matchAll(/from "(\.\/[^"]+)"/g)].map((match) => match[1]);

  // Act: 既定の入口と、それが読み込む slice の import を集める
  const entry = imports(load("entry.mts"));
  const nested = entry.flatMap((file) => imports(load(file)));

  // Assert
  assert.ok(entry.length > 0);
  assert.ok(![...entry, ...nested].some((file) => file.includes("sctp")));
  assert.ok(imports(load("entry.sctp.mts")).includes("./slices/sctp.mts"));
});
