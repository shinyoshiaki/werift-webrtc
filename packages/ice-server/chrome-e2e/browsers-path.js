const { constants, accessSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

// Keep the Playwright browsers for this harness out of the shared
// ~/.cache/ms-playwright directory. Other Playwright installs that share that
// directory (different versions, other checkouts) garbage-collect revisions
// they do not reference, which can delete our Chromium between install and
// launch. A writable PLAYWRIGHT_BROWSERS_PATH from the caller still wins.
function ensurePlaywrightBrowsersPath() {
  const localBrowsersPath = join(
    __dirname,
    "node_modules",
    ".cache",
    "ms-playwright",
  );

  const configuredBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (configuredBrowsersPath === "0") {
    return configuredBrowsersPath;
  }

  if (configuredBrowsersPath) {
    try {
      mkdirSync(configuredBrowsersPath, { recursive: true });
      accessSync(configuredBrowsersPath, constants.W_OK | constants.X_OK);
      return configuredBrowsersPath;
    } catch (error) {
      if (
        error.code !== "EACCES" &&
        error.code !== "EPERM" &&
        error.code !== "EROFS"
      ) {
        throw error;
      }

      console.warn(
        `[chrome-e2e] PLAYWRIGHT_BROWSERS_PATH is not writable; using ${localBrowsersPath}`,
      );
    }
  }

  mkdirSync(localBrowsersPath, { recursive: true });
  process.env.PLAYWRIGHT_BROWSERS_PATH = localBrowsersPath;
  return process.env.PLAYWRIGHT_BROWSERS_PATH;
}

module.exports = { ensurePlaywrightBrowsersPath };
