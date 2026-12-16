import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { propertyOptions, propertySeeds, seededRandom } from "../src";

/**
 * scripts/hoist-imports.mjs: 走査中に消えるエントリ (再生成中の doc など) は
 * そのエントリだけを飛ばし、残りの走査を黙って打ち切らない。違反ファイルが
 * あれば必ず exit 1。消えたエントリは、リンク先のない symlink で再現する
 * (readdir には出るが stat が ENOENT になる)。
 * seed: WERIFT_PBT_HOIST_IMPORTS_SEED / _SEEDS。
 */
const script = join(__dirname, "../../../scripts/hoist-imports.mjs");
const property = propertySeeds("WERIFT_PBT_HOIST_IMPORTS", { seeds: 8 });
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const run = (root: string) =>
  spawnSync(process.execPath, [script, root], { encoding: "utf8" });

describe("hoist-imports scan", propertyOptions(30000), () => {
  test.each(property.cases)(
    property.title("a vanished entry never hides a violation"),
    ({ seed }) => {
      // Arrange: 違反ファイルと、その前後に並ぶ消えたエントリ (dangling symlink)。
      const random = seededRandom(seed);
      const root = mkdtempSync(join(tmpdir(), "hoist-"));
      roots.push(root);
      const names = ["a", "doc", "m", "z", "zz"];
      for (const name of names) {
        mkdirSync(join(root, name));
        if (random.chance(0.7)) {
          symlinkSync(join(root, "gone"), join(root, name, "vanished.ts"));
        }
      }
      symlinkSync(join(root, "gone"), join(root, "0-vanished-dir"));
      const violating = random.pick(names);
      writeFileSync(
        join(root, violating, "bad.ts"),
        'export const a = 1;\nconst x = await import("node:fs");\n',
      );

      // Act: 走査する。
      const result = run(root);

      // Assert: 違反が報告され、exit 1 になる。
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("bad.ts");
    },
  );

  test("a clean tree with a vanished entry still passes", () => {
    // Arrange: 違反なしで、消えたエントリだけがある木。
    const root = mkdtempSync(join(tmpdir(), "hoist-"));
    roots.push(root);
    symlinkSync(join(root, "gone"), join(root, "vanished.ts"));
    writeFileSync(join(root, "ok.ts"), "export const a = 1;\n");

    // Act: 走査する。
    const result = run(root);

    // Assert: exit 0。
    expect(result.status).toBe(0);
  });
});
