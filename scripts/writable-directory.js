// Shared directory checks for the browser E2E harnesses (`e2e/` and
// `packages/ice-server/chrome-e2e/`), so both treat an unusable path the same
// way. In some containers HOME (and so ~/.cache, ~/.local/share) is owned by
// root: Playwright cannot install into ~/.cache/ms-playwright, and Chrome's
// crashpad aborts (SIGTRAP) when it cannot create ~/.local/share/applications.
const { accessSync, constants, mkdirSync, statSync } = require("node:fs");
const { dirname } = require("node:path");

/** Error codes that mean "this path cannot be used as a writable directory". */
const UNUSABLE_DIRECTORY_CODES = new Set([
  "EACCES",
  "EEXIST",
  "ENOTDIR",
  "EPERM",
  "EROFS",
]);

function isUnusableDirectoryError(error) {
  return (
    !!error &&
    typeof error === "object" &&
    UNUSABLE_DIRECTORY_CODES.has(error.code)
  );
}

/**
 * Creates `directory` (recursively) and reports whether it is usable: writable
 * and searchable (`W_OK | X_OK`), because a browser creates and opens entries
 * below it. A path that is a regular file, or under one, is not usable.
 */
function isWritableDirectory(directory) {
  try {
    mkdirSync(directory, { recursive: true });
    accessSync(directory, constants.W_OK | constants.X_OK);
    return true;
  } catch (error) {
    if (isUnusableDirectoryError(error)) return false;
    throw error;
  }
}

/**
 * Reports whether `directory` is usable or could be created, without creating
 * anything: the directory itself, or its nearest existing ancestor, must be a
 * writable and searchable directory (`W_OK | X_OK`).
 */
function canUseDirectory(directory) {
  let current = directory;
  for (;;) {
    let stats;
    try {
      stats = statSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const parent = dirname(current);
        if (parent === current) return false;
        current = parent;
        continue;
      }
      if (isUnusableDirectoryError(error)) return false;
      throw error;
    }
    if (!stats.isDirectory()) return false;
    try {
      accessSync(current, constants.W_OK | constants.X_OK);
      return true;
    } catch (error) {
      if (isUnusableDirectoryError(error)) return false;
      throw error;
    }
  }
}

module.exports = { canUseDirectory, isWritableDirectory };
