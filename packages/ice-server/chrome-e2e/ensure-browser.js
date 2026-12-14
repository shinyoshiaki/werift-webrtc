const { ensurePlaywrightBrowsersPath } = require("./browsers-path");

// Install only this harness's Chromium, into the directory run-ci.js launches
// from (a writable PLAYWRIGHT_BROWSERS_PATH, else the harness cache). Without
// this the shared installer also installs the other packages' browsers into the
// default ~/.cache/ms-playwright, which fails where HOME is not writable.
process.env.WERIFT_PLAYWRIGHT_PACKAGE_DIR = __dirname;
ensurePlaywrightBrowsersPath();
require("../../../scripts/install-playwright-browsers.js");
