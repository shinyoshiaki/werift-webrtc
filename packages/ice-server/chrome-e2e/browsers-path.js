const { accessSync, constants, mkdirSync } = require("node:fs");
const { join } = require("node:path");

function isWritableDirectory(directory) {
  try {
    mkdirSync(directory, { recursive: true });
    accessSync(directory, constants.W_OK);
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["EACCES", "EPERM", "EROFS"].includes(error.code)
    ) {
      return false;
    }
    throw error;
  }
}

// Keep the Playwright browsers for this harness out of the shared
// ~/.cache/ms-playwright directory. Other Playwright installs that share that
// directory (different versions, other checkouts) garbage-collect revisions
// they do not reference, which can delete our Chromium between install and
// launch. A writable explicit PLAYWRIGHT_BROWSERS_PATH from the caller wins.
function ensurePlaywrightBrowsersPath() {
  const requestedPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (requestedPath === "0") {
    return requestedPath;
  }
  if (requestedPath && isWritableDirectory(requestedPath)) {
    return requestedPath;
  }
  if (requestedPath) {
    console.warn(
      `PLAYWRIGHT_BROWSERS_PATH is not writable; using the chrome-e2e harness cache instead: ${requestedPath}`,
    );
  }

  const harnessPath = join(
    __dirname,
    "node_modules",
    ".cache",
    "ms-playwright",
  );
  if (!isWritableDirectory(harnessPath)) {
    throw new Error(`chrome-e2e browser cache is not writable: ${harnessPath}`);
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = harnessPath;
  return harnessPath;
}

module.exports = { ensurePlaywrightBrowsersPath };
