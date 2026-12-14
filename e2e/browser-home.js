const { mkdirSync } = require("node:fs");
const { join } = require("node:path");

const browserHome = join(__dirname, ".cache", "browser-home");

/**
 * Give Chrome writable per-worktree home and XDG directories. Some CI
 * containers inherit a HOME that exists but cannot be written by the job user.
 */
function ensureBrowserHomeEnv(env = process.env) {
  const directories = {
    HOME: browserHome,
    XDG_CACHE_HOME: join(browserHome, ".cache"),
    XDG_CONFIG_HOME: join(browserHome, ".config"),
    XDG_DATA_HOME: join(browserHome, ".local", "share"),
    XDG_STATE_HOME: join(browserHome, ".local", "state"),
  };

  for (const directory of Object.values(directories)) {
    mkdirSync(directory, { recursive: true });
  }

  Object.assign(env, directories);
  return env;
}

module.exports = { ensureBrowserHomeEnv };
