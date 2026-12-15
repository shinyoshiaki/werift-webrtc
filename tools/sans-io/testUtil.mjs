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
