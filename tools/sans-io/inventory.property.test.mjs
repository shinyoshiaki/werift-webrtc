/**
 * Property tests of the unmarked-file inventory (`inventory.mjs`).
 *
 * Claims (each seed writes one random import graph into a fake repository and
 * compares `takeInventory` with a reference model):
 * - I1: the categories A–D, the full barrels, and the per-root counts (the
 *   root itself included, once per reaching file) match the reference model
 *   for graphs with cycles, full barrels, `packages/pbt`, marked and unmarked
 *   files, and nodes with their own violations.
 *
 * CI defaults (`npm run test:sans-io`): 20 seeds × 12 generated nodes plus the
 * fixed common / barrel / pbt layout. Replay one seed with
 * `WERIFT_SANS_IO_INVENTORY_SEED=<n> WERIFT_SANS_IO_INVENTORY_SEEDS=1
 * WERIFT_SANS_IO_INVENTORY_STEPS=<nodes>`; a deeper search raises `_SEEDS` /
 * `_STEPS`. The inventory is deterministic, so a failing seed is a
 * counterexample (no retry).
 */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { seededRandom } from "../../packages/pbt/src/random.ts";
import { propertySeeds } from "../../packages/pbt/src/seeds.ts";
import {
  FULL_BARREL_ROOTS,
  isFullBarrel,
  isTestOnly,
  takeInventory,
} from "./inventory.mjs";
import { arrangeRepository, marked } from "./testUtil.mjs";

const PREFIX = "WERIFT_SANS_IO_INVENTORY";
const property = propertySeeds(PREFIX, { seeds: 20, steps: 12 });
const titleOf = (claim, seed) =>
  property.title(claim).replaceAll("$seed", String(seed));

const PURE = "export const value = 1;\n";
const VIOLATION = "export const timer = setTimeout(() => {}, 0);\n";

const relativeSpecifier = (from, to) => {
  const relative = path.posix
    .relative(path.posix.dirname(from), to)
    .replace(/\.ts$/, "");
  return relative.startsWith(".") ? relative : `./${relative}`;
};

/** One random graph plus its fixture files and expected layout metadata. */
function drawGraph(random, steps) {
  const nodes = [];
  const paths = new Set();
  const add = (file, options = {}) => {
    if (paths.has(file)) return;
    paths.add(file);
    nodes.push({
      path: file,
      marked: options.marked ?? false,
      ownViolation: options.ownViolation ?? false,
      edges: [],
    });
  };

  const bRoots = [...FULL_BARREL_ROOTS];
  for (let i = bRoots.length - 1; i > 0; i--) {
    const j = random.int(0, i + 1);
    [bRoots[i], bRoots[j]] = [bRoots[j], bRoots[i]];
  }
  bRoots.length = random.int(1, FULL_BARREL_ROOTS.length + 1);
  for (const root of bRoots) {
    add(root, {
      marked: random.chance(0.1),
      ownViolation: random.chance(0.55),
    });
  }
  const unmarkedBRoots = nodes.filter(
    (node) => !node.marked && bRoots.includes(node.path),
  );
  if (!unmarkedBRoots.some((node) => node.ownViolation)) {
    if (unmarkedBRoots.length === 0) {
      const node = nodes.find((n) => bRoots.includes(n.path));
      node.marked = false;
      node.ownViolation = true;
    } else {
      unmarkedBRoots[random.int(0, unmarkedBRoots.length)].ownViolation = true;
    }
  }

  const barrelPath = (file) =>
    /(?:^|\/)(?:index|sansio)\.ts$/.test(file) ||
    path.posix.basename(path.posix.dirname(file)) === "imports";

  add("packages/common/src/index.ts", {
    marked: false,
    ownViolation: false,
  });
  for (let i = 0; i < random.int(0, 3); i++) {
    const pkg = `p${random.int(0, 3)}`;
    add(`packages/${pkg}/src/imports/common.ts`, {
      marked: random.chance(0.1),
      ownViolation: false,
    });
  }
  for (let i = 0; i < steps; i++) {
    const pkg = `p${random.int(0, 3)}`;
    const markedNode = random.chance(0.25);
    add(`packages/${pkg}/src/node${i}.ts`, {
      marked: markedNode,
      ownViolation: !markedNode && random.chance(0.4),
    });
  }
  for (let i = 0; i < random.int(1, 3); i++) {
    const markedNode = random.chance(0.3);
    add(`packages/pbt/src/helper${i}.ts`, {
      marked: markedNode,
      ownViolation: !markedNode && random.chance(0.3),
    });
  }

  for (const node of nodes) {
    const targets = new Set();
    const edgeCount = random.chance(0.25) ? 0 : random.int(1, 4);
    for (let i = 0; i < edgeCount; i++) {
      const target = random.chance(0.35)
        ? random.pick(bRoots)
        : random.pick(nodes).path;
      targets.add(target);
    }
    node.edges = [...targets];
  }

  const files = {};
  for (const node of nodes) {
    let lines;
    if (barrelPath(node.path)) {
      lines = node.edges.map(
        (target) => `export * from "${relativeSpecifier(node.path, target)}";`,
      );
    } else {
      lines = node.edges.map(
        (target) => `import "${relativeSpecifier(node.path, target)}";`,
      );
      lines.push(node.ownViolation ? VIOLATION : PURE);
    }
    const body = lines.join("\n");
    const content = `${body}${body === "" ? "" : "\n"}`;
    files[node.path] = node.marked ? marked(content) : content;
  }
  return { nodes, files };
}

/** Reference model of `takeInventory` over the generated graph. */
function expectedInventory(nodes) {
  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const ownViolation = new Set(
    nodes.filter((node) => node.ownViolation).map((node) => node.path),
  );
  const closure = (start) => {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const next of byPath.get(current).edges) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return seen;
  };

  const product = nodes
    .filter((node) => !node.marked && !isTestOnly(node.path))
    .map((node) => node.path);
  const categories = { A: [], B: [], C: [], D: [], fullBarrels: [] };
  const rootCounts = new Map();
  const bRoots = new Set(FULL_BARREL_ROOTS);
  for (const file of product) {
    const reachedRoots = [...closure(file)].filter((root) =>
      ownViolation.has(root),
    );
    for (const root of new Set(reachedRoots)) {
      rootCounts.set(root, (rootCounts.get(root) ?? 0) + 1);
    }
    if (ownViolation.has(file)) categories.D.push(file);
    else if (isFullBarrel(file)) categories.fullBarrels.push(file);
    else if (reachedRoots.length === 0) categories.A.push(file);
    else if (reachedRoots.every((root) => bRoots.has(root))) {
      categories.B.push(file);
    } else categories.C.push(file);
  }
  for (const list of Object.values(categories)) list.sort();
  const roots = [...rootCounts]
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : 1));
  return { categories, roots };
}

function hasCycle(nodes) {
  const byPath = new Map(nodes.map((node) => [node.path, node]));
  const state = new Map();
  const visit = (file) => {
    if (state.get(file) === "active") return true;
    if (state.get(file) === "done") return false;
    state.set(file, "active");
    for (const next of byPath.get(file).edges) {
      if (visit(next)) return true;
    }
    state.set(file, "done");
    return false;
  };
  return nodes.some((node) => visit(node.path));
}

const seen = {
  categories: new Set(),
  cycle: false,
  pbt: false,
  marked: false,
  unmarked: false,
  ownViolation: false,
  fullBarrel: false,
};

for (const seed of property.seeds) {
  test(
    titleOf(
      "I1 takeInventory matches the reference model for generated import graphs",
      seed,
    ),
    () => {
      // Arrange: 巡回・full barrel・pbt・マーカー混在・自身の違反を含むグラフを作る
      const random = seededRandom(seed);
      const { nodes, files } = drawGraph(random, property.steps);
      const rootDir = arrangeRepository(files);
      const expected = expectedInventory(nodes);
      if (hasCycle(nodes)) seen.cycle = true;
      for (const node of nodes) {
        if (isTestOnly(node.path)) seen.pbt = true;
        if (node.marked) seen.marked = true;
        else seen.unmarked = true;
        if (node.ownViolation) seen.ownViolation = true;
        if (isFullBarrel(node.path) && !node.marked && !node.ownViolation) {
          seen.fullBarrel = true;
        }
      }

      // Act: 固定リポジトリの棚卸しを取る
      const actual = takeInventory({ rootDir });

      // Assert: 区分 A〜D・full barrel・根ごとの件数が参照モデルと一致する
      assert.deepEqual(actual.categories, expected.categories);
      assert.deepEqual(actual.roots, expected.roots);
      for (const [category, list] of Object.entries(expected.categories)) {
        if (list.length > 0) seen.categories.add(category);
      }
    },
  );
}

test("the seeds cover cycles, every category, pbt, marked files and own violations", {
  skip: property.seedSelected && "a seed is selected",
}, () => {
  // Assert: 参照モデル比較がすべての構造と区分を通っている（被覆の確認）
  assert.equal(seen.cycle, true);
  assert.equal(seen.pbt, true);
  assert.equal(seen.marked, true);
  assert.equal(seen.unmarked, true);
  assert.equal(seen.ownViolation, true);
  assert.equal(seen.fullBarrel, true);
  assert.deepEqual([...seen.categories].sort(), [
    "A",
    "B",
    "C",
    "D",
    "fullBarrels",
  ]);
});
