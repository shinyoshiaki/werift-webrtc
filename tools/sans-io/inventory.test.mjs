import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkSansIo, hasMarker, repositoryRoot } from "./check.mjs";
import {
  FULL_BARREL_ROOTS,
  NON_SANS_IO_IMPORT_PREFIX,
  takeInventory,
} from "./inventory.mjs";
import { arrangeCategories, arrangeRepository, marked } from "./testUtil.mjs";

test("sorts unmarked product files into A, B, C, D and the full barrels", () => {
  // Arrange
  const rootDir = arrangeCategories();

  // Act: fixture の棚卸しを取る
  const result = takeInventory({ rootDir });

  // Assert: 区分ごとに想定のファイルだけが入り、full barrel は A〜C と別に数えられる
  assert.deepEqual(result.categories, {
    A: ["packages/a/src/closed.ts"],
    B: ["packages/a/src/viaBarrel.ts"],
    C: ["packages/a/src/viaTimer.ts"],
    D: ["packages/a/src/timer.ts", "packages/common/src/event.ts"],
    fullBarrels: [
      "packages/a/src/imports/common.ts",
      "packages/common/src/index.ts",
    ],
  });
});

test("excludes marked files and packages/pbt from the product counts", () => {
  // Arrange
  const rootDir = arrangeCategories();

  // Act: fixture の棚卸しを取る
  const result = takeInventory({ rootDir });

  // Assert: 全 10 件のうちマーカー付き 2 件と pbt 1 件を除いた 7 件が製品コードの未マーカーになる
  assert.equal(result.totalFiles, 10);
  assert.equal(result.markedFiles, 2);
  assert.equal(result.unmarkedFiles, 8);
  assert.equal(result.testOnlyUnmarked, 1);
  assert.equal(result.productUnmarked, 7);
  const all = Object.values(result.categories).flat();
  assert.equal(all.length, 7);
  assert.ok(!all.some((f) => f.startsWith("packages/pbt/")));
});

test("counts the files reaching each root, the root itself included", () => {
  // Arrange
  const rootDir = arrangeCategories();

  // Act: fixture の棚卸しを取る
  const result = takeInventory({ rootDir });

  // Assert: event.ts には自身と full barrel 2 件と viaBarrel.ts の 4 件、timer.ts には自身と viaTimer.ts の 2 件が届く（pbt は数えない）
  assert.deepEqual(result.roots, [
    { file: "packages/common/src/event.ts", count: 4 },
    { file: "packages/a/src/timer.ts", count: 2 },
  ]);
  // Assert: D の自身の違反が記録される
  assert.match(
    result.ownViolations["packages/a/src/timer.ts"].join("\n"),
    /setInterval/,
  );
});

test("leaves the repository files unchanged", () => {
  // Arrange
  const rootDir = arrangeCategories();
  const before = checkSansIo({ rootDir });

  // Act: 棚卸しを取ったあとに元の fixture をもう一度検査する
  takeInventory({ rootDir });
  const after = checkSansIo({ rootDir });

  // Assert: マーカーは複製にだけ付き、元のファイルのマーカー付きは 2 件のまま
  assert.equal(before.markedFiles.length, 2);
  assert.deepEqual(after.markedFiles, before.markedFiles);
});

test("depends on the wording of the non-Sans-I/O import violation", () => {
  // Arrange
  const rootDir = arrangeRepository({
    "packages/a/src/io.ts": "export const one = 1;\n",
    "packages/a/src/user.ts": marked(
      'import { one } from "./io";\nexport const two = one + 1;\n',
    ),
  });

  // Act: マーカー付きのファイルからマーカーなしのファイルを import して検査する
  const { violations } = checkSansIo({ rootDir });

  // Assert: 違反の文言が、区分 D の判定から除く接頭辞で始まる（文言が変わると区分が狂うので固定する）
  assert.equal(violations.length, 1);
  assert.ok(
    violations[0].reason.startsWith(NON_SANS_IO_IMPORT_PREFIX),
    violations[0].reason,
  );
});

test("FULL_BARREL_ROOTS stays in sync with the common full barrel and Sans-I/O barrel", () => {
  // Arrange: common/src/index.ts と common/src/sansio.ts の直接 re-export を読む
  const directModules = (file) =>
    [
      ...readFileSync(path.join(repositoryRoot, file), "utf8").matchAll(
        /^export\s+\*\s+from\s+"\.\/([^"]+)";$/gm,
      ),
    ].map((match) => match[1]);
  const indexModules = directModules("packages/common/src/index.ts");
  const sansioModules = new Set(directModules("packages/common/src/sansio.ts"));

  // マーカー付きのモジュール（crc32c）は、Sans-I/O barrel に入れていなくても、マーカーなしの原因にはならない
  const isMarked = (name) =>
    hasMarker(
      readFileSync(
        path.join(repositoryRoot, `packages/common/src/${name}.ts`),
        "utf8",
      ),
    );

  // Act: full barrel だけが直接 re-export する、マーカーなしのモジュールの root を求める
  const expectedRoots = indexModules
    .filter((name) => !sansioModules.has(name) && !isMarked(name))
    .map((name) => `packages/common/src/${name}.ts`)
    .sort();

  // Assert: FULL_BARREL_ROOTS が barrel 構成の変化に追随して同期している
  assert.deepEqual([...FULL_BARREL_ROOTS].sort(), expectedRoots);
});
