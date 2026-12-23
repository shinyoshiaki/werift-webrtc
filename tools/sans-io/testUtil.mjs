// Shared Arrange helpers for tools/sans-io tests.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { MARKER_LINE } from "./check.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Prepends the Sans-I/O marker (and the blank line used in the repository). */
export const marked = (body) => `${MARKER_LINE}\n\n${body}`;

/**
 * Writes a fake repository (`packages/<pkg>/src/...`) into a temporary
 * directory. `files` maps repository-relative paths to file contents.
 * @param {Record<string, string>} files
 * @returns {string} the fixture root directory
 */
export function arrangeRepository(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "werift-sans-io-"));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

/** Formats violations as `file:line: reason` lines for readable assertions. */
export const describeViolations = (violations) =>
  violations.map((v) => `${v.file}:${v.line}: ${v.reason}`);

const PURE = "export const add = (a: number, b: number) => a + b;\n";

/**
 * One file per inventory category:
 * - A: `a/src/closed.ts` (unmarked, only imports a marked file)
 * - B: `a/src/viaBarrel.ts` (reaches `common/src/event.ts` only through the full barrels)
 * - C: `a/src/viaTimer.ts` (reaches the D file `a/src/timer.ts`)
 * - D: `common/src/event.ts`, `a/src/timer.ts` (own timer use)
 * - full barrels: `common/src/index.ts`, `a/src/imports/common.ts`
 * - not counted: `a/src/pure.ts` (marked), `pbt/src/helper.ts` (test-only)
 */
export const arrangeCategories = () =>
  arrangeRepository({
    "packages/common/src/ip.ts": marked(PURE),
    "packages/common/src/event.ts":
      "export const later = (f: () => void) => setTimeout(f, 0);\n",
    "packages/common/src/index.ts":
      'export * from "./event";\nexport * from "./ip";\n',
    "packages/a/src/imports/common.ts":
      'export * from "../../../common/src/index";\n',
    "packages/a/src/pure.ts": marked(PURE),
    "packages/a/src/closed.ts":
      'import { add } from "./pure";\nexport const two = add(1, 1);\n',
    "packages/a/src/viaBarrel.ts":
      'import { add } from "./imports/common";\nexport const three = add(1, 2);\n',
    "packages/a/src/timer.ts":
      "export const tick = (f: () => void) => setInterval(f, 10);\n",
    "packages/a/src/viaTimer.ts":
      'import { tick } from "./timer";\nexport const start = () => tick(() => {});\n',
    "packages/pbt/src/helper.ts":
      "export const wait = (f: () => void) => setTimeout(f, 1);\n",
  });
