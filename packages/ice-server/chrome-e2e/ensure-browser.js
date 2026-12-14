const { ensurePlaywrightBrowsersPath } = require("./browsers-path");

ensurePlaywrightBrowsersPath();
require("../../../scripts/install-playwright-browsers.js");
