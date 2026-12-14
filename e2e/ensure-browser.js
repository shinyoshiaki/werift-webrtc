const { spawnSync } = require("node:child_process");
const { existsSync, mkdirSync } = require("node:fs");
const { homedir } = require("node:os");
const { basename, dirname, join } = require("node:path");
const {
  canUseDirectory,
  isWritableDirectory,
} = require("../scripts/writable-directory.js");
const { ensurePlaywrightBrowsersPath } = require("./browsers-path");

ensurePlaywrightBrowsersPath();

/**
 * Prefer a worktree-local browser cache so concurrent CI jobs sharing
 * ~/.cache/ms-playwright cannot race / prune each other's installs.
 * Matches e2e/.gitignore `.playwright-browsers/`.
 *
 * Exported for run-sim.js / run-ci.js / run-chrome-prod.js so every Playwright
 * entrypoint uses the same path without requiring the user to export it.
 */
function ensureBrowsersPathEnv(env = process.env) {
  if (!env.PLAYWRIGHT_BROWSERS_PATH) {
    env.PLAYWRIGHT_BROWSERS_PATH = join(__dirname, ".playwright-browsers");
  }
  mkdirSync(env.PLAYWRIGHT_BROWSERS_PATH, { recursive: true });
  ensureBrowserUserDirsEnv(env);
  return env.PLAYWRIGHT_BROWSERS_PATH;
}

// Default XDG base directories (relative to HOME) used when the variable is unset.
const XDG_DEFAULTS = {
  XDG_DATA_HOME: [".local", "share"],
  XDG_CONFIG_HOME: [".config"],
  XDG_CACHE_HOME: [".cache"],
};

/**
 * Keeps the browser's XDG base directory as is when it is usable, and points it
 * at `e2e/.cache/xdg/<directory>` only when it is not: a configured path that is
 * not a writable directory, or (when unset) a default under HOME that cannot be
 * created or written (for example a root-owned HOME in a container, where
 * Chrome's crashpad aborts). Returns the path the browser will use.
 */
function ensureXdgDirectory(env, key, directory) {
  const configuredPath = env[key];
  let unusablePath;
  if (configuredPath) {
    if (isWritableDirectory(configuredPath)) return configuredPath;
    unusablePath = configuredPath;
  } else {
    const home = env.HOME || homedir();
    const defaultPath = home ? join(home, ...XDG_DEFAULTS[key]) : undefined;
    // 既定パスが使えるなら env を変えない（開発機や GitHub Actions の挙動を保つ）
    if (defaultPath && canUseDirectory(defaultPath)) return defaultPath;
    unusablePath = defaultPath ?? "(no HOME)";
  }

  const fallbackPath = join(__dirname, ".cache", "xdg", directory);
  if (!isWritableDirectory(fallbackPath)) {
    throw new Error(`No writable directory available for ${key}`);
  }
  console.warn(
    `[e2e] ${key}${configuredPath ? "" : " (unset, default)"}=${unusablePath} is not writable; using ${fallbackPath}`,
  );
  env[key] = fallbackPath;
  return fallbackPath;
}

function ensureBrowserUserDirsEnv(env = process.env) {
  ensureXdgDirectory(env, "XDG_DATA_HOME", "data");
  ensureXdgDirectory(env, "XDG_CONFIG_HOME", "config");
  ensureXdgDirectory(env, "XDG_CACHE_HOME", "cache");
}

function resolveSystemChrome() {
  return [
    process.env.CHROME_BIN,
    process.env.GOOGLE_CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find((candidate) => candidate && existsSync(candidate));
}

const {
  canAutoDownloadGoogleChrome,
  resolveCachedGoogleChrome,
} = require("./browser-paths");

/**
 * Prefer Google Chrome (proprietary H.264) for H.264 E2E. Download a
 * user-local extract when system Chrome is missing and the platform supports it.
 */
function ensureGoogleChromeForH264() {
  const systemChrome =
    resolveSystemChrome() ||
    (existsSync("/usr/bin/google-chrome-stable")
      ? "/usr/bin/google-chrome-stable"
      : undefined);
  const existing = systemChrome || resolveCachedGoogleChrome();
  if (
    existing &&
    (existing.includes("google-chrome") || process.env.CHROME_BIN)
  ) {
    return existing;
  }

  if (process.env.E2E_SKIP_GOOGLE_CHROME === "1") {
    return existing;
  }
  if (!canAutoDownloadGoogleChrome()) {
    return existing;
  }

  const script = join(__dirname, "tools/ensure-google-chrome.sh");
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: process.env,
  });
  if (result.status === 0) {
    const path = (result.stdout || "").trim().split("\n").pop();
    if (path && existsSync(path)) {
      process.env.CHROME_BIN = path;
      process.env.GOOGLE_CHROME_BIN = path;
      return path;
    }
  } else {
    console.warn(
      "[ensure-browser] Google Chrome install failed; H.264 E2E may be skipped/failed.\n",
      result.stderr || result.stdout || result.error,
    );
  }
  return existing;
}

/** Candidate headless-shell paths across Playwright layout generations. */
function headlessShellCandidates(browsersRoot, revision) {
  const base = join(browsersRoot, `chromium_headless_shell-${revision}`);
  return [
    join(base, "chrome-linux", "headless_shell"),
    join(base, "chrome-linux64", "headless_shell"),
    join(base, "chrome-headless-shell-linux64", "chrome-headless-shell"),
    join(base, "chrome-headless-shell-linux", "chrome-headless-shell"),
  ];
}

function resolveHeadlessShellPath(browsersRoot, revision) {
  return headlessShellCandidates(browsersRoot, revision).find((p) =>
    existsSync(p),
  );
}

/**
 * True when Playwright chromium + matching headless shell are both present.
 * Headless shell is required for vitest --browser.headless with Playwright
 * when no system Chrome executablePath is configured.
 */
function hasPlaywrightChromium(packageName = "playwright") {
  try {
    // Require after PLAYWRIGHT_BROWSERS_PATH is set so paths resolve correctly.
    const { chromium } = require(packageName);
    const chromiumExecutablePath = chromium.executablePath();
    if (!existsSync(chromiumExecutablePath)) {
      return false;
    }

    const chromiumDir = dirname(dirname(chromiumExecutablePath));
    const revision = basename(chromiumDir).replace(/^chromium-/, "");
    if (!revision) return false;

    const browsersRoot = dirname(chromiumDir);
    return Boolean(resolveHeadlessShellPath(browsersRoot, revision));
  } catch {
    return false;
  }
}

function installPlaywrightBrowsers(
  packageName = "playwright",
  components = ["chromium", "chromium-headless-shell"],
) {
  const playwrightPackageJson = require.resolve(`${packageName}/package.json`, {
    paths: [__dirname],
  });
  const cliPath = join(dirname(playwrightPackageJson), "cli.js");
  const result = spawnSync(
    process.execPath,
    [cliPath, "install", ...components],
    { cwd: __dirname, stdio: "inherit" },
  );

  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function main() {
  ensureBrowsersPathEnv(process.env);
  const chrome = ensureGoogleChromeForH264();
  if (chrome) {
    console.log(`[ensure-browser] using Chrome: ${chrome}`);
  }

  // vitest.config.mts pins launch.executablePath when a system Chrome exists,
  // so Playwright headless-shell is optional in that environment.
  if (chrome || resolveSystemChrome() || hasPlaywrightChromium("playwright")) {
    process.exit(0);
  }

  let status = installPlaywrightBrowsers("playwright");
  if (status !== 0) {
    process.exit(status);
  }

  // Verify immediately — incomplete unzip / cache races must not pass silently.
  if (hasPlaywrightChromium("playwright")) {
    process.exit(0);
  }

  console.error(
    "[ensure-browser] Playwright chromium/headless-shell missing after install; retrying once…",
  );
  console.error(
    `[ensure-browser] PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH}`,
  );
  status = installPlaywrightBrowsers("playwright");
  if (status !== 0) {
    process.exit(status);
  }

  if (!hasPlaywrightChromium("playwright")) {
    console.error(
      "[ensure-browser] Failed to install a usable Playwright chromium + headless shell.",
    );
    console.error(
      `[ensure-browser] PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH}`,
    );
    try {
      const { chromium } = require("playwright");
      const path = chromium.executablePath();
      console.error(
        `[ensure-browser] chromium.executablePath()=${path} exists=${existsSync(path)}`,
      );
    } catch (error) {
      console.error(
        "[ensure-browser] could not resolve chromium.executablePath()",
        error,
      );
    }
    process.exit(1);
  }

  process.exit(0);
}

/**
 * The DTLS E2E launches Playwright's pinned Chromium (vitest.dtls.config.mts),
 * not a system Chrome, so main()'s system-Chrome shortcut (GHA ubuntu-latest
 * ships /usr/bin/google-chrome) does not apply: install it when missing.
 */
function ensurePlaywrightChromium() {
  ensureBrowsersPathEnv(process.env);
  if (hasPlaywrightChromium("playwright")) {
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const status = installPlaywrightBrowsers("playwright");
    if (status === 0 && hasPlaywrightChromium("playwright")) {
      return;
    }
  }
  throw new Error(
    `Playwright chromium/headless-shell missing after install (PLAYWRIGHT_BROWSERS_PATH=${process.env.PLAYWRIGHT_BROWSERS_PATH})`,
  );
}

module.exports = {
  ensureBrowsersPathEnv,
  ensureBrowserUserDirsEnv,
  ensurePlaywrightChromium,
  hasPlaywrightChromium,
  resolveSystemChrome,
};

if (require.main === module) {
  main();
}
