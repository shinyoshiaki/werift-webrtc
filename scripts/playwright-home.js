const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

function isolatePlaywrightHome(env) {
  const home = mkdtempSync(join(tmpdir(), "werift-playwright-home-"));
  env.HOME = home;
  env.XDG_CACHE_HOME = join(home, ".cache");
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_DATA_HOME = join(home, ".local", "share");

  process.once("exit", () => {
    rmSync(home, { recursive: true, force: true });
  });

  return home;
}

module.exports = { isolatePlaywrightHome };
