import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, test } from "vitest";

/**
 * `src/socket.ts` is the JavaScript I/O around `SctpAssociation`. The native
 * library shares only the association, so protocol code in the I/O layer would
 * exist twice. Its imports are where that would show first.
 */
const source = readFileSync(join(__dirname, "../src/socket.ts"), "utf8");

/** The modules `source` imports or re-exports at run time. */
function runtimeImports(source: string): string[] {
  const statements = source.matchAll(
    /^(?:import|export)\s+(type\s+)?([^;]*?)\s*from\s+"([^"]+)";|^import\s+"([^"]+)";|\bimport\(\s*"([^"]+)"/gm,
  );
  const modules: string[] = [];
  for (const [, typeOnly, names, from, bare, dynamic] of statements) {
    if (bare ?? dynamic) modules.push(bare ?? dynamic);
    if (!from || typeOnly) continue;
    const list = /^\{([^}]*)\}$/s.exec(names)?.[1].split(",");
    const onlyTypes = list
      ?.map((name) => name.trim())
      .filter(Boolean)
      .every((name) => name.startsWith("type "));
    if (!onlyTypes) modules.push(from);
  }
  return modules;
}

describe("the SCTP I/O layer", () => {
  test("imports no chunk, parameter or bundling code at run time", () => {
    // Act: 実行時の import を集める
    const modules = runtimeImports(source);

    // Assert: 集め方が空振りしておらず、プロトコルは sctp.ts だけから来る
    expect(modules).toContain("./sctp");
    expect(modules).toEqual(
      expect.not.arrayContaining([
        expect.stringMatching(/(^|\/)(chunk|param|bundle)(\.ts)?$/),
      ]),
    );
    expect(modules.sort()).toEqual([
      "./const",
      "./helper",
      "./imports/common",
      "./sctp",
      "process",
      "util/types",
    ]);
  });

  test("the check sees every form of a run-time import", () => {
    // Arrange / Act: 型だけの import と実行時の import を混ぜたソース
    const modules = runtimeImports(
      [
        'import type { A } from "./a";',
        'import { type B } from "./b";',
        'import { type C, c } from "./chunk";',
        'import * as d from "./d";',
        'export { e } from "./e";',
        'import "./f";',
        'const g = await import("./g");',
      ].join("\n"),
    );

    // Assert: 実行時に読むものだけが残る
    expect(modules).toEqual(["./chunk", "./d", "./e", "./f", "./g"]);
  });
});
