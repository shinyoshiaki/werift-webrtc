const { join } = require("node:path");

function ensurePlaywrightBrowsersPath() {
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(
    __dirname,
    "node_modules",
    ".cache",
    "ms-playwright",
  );
  return process.env.PLAYWRIGHT_BROWSERS_PATH;
}

module.exports = { ensurePlaywrightBrowsersPath };
