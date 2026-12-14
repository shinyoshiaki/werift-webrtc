const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { ensureBrowserUserDirsEnv } = require("../../ensure-browser.js");
const {
  canAutoDownloadGoogleChrome,
  resolveChromeExecutable,
} = require("../../browser-paths.js");

test("unwritable XDG data path falls back to the local E2E cache", () => {
  // Arrange: XDG_DATA_HOME をディレクトリとして使えないファイルにする
  const temporaryRoot = mkdtempSync(join(tmpdir(), "werift-e2e-xdg-"));
  const invalidDataPath = join(temporaryRoot, "data-file");
  const configPath = join(temporaryRoot, "config");
  const cachePath = join(temporaryRoot, "cache");
  writeFileSync(invalidDataPath, "not a directory");
  const env = {
    XDG_DATA_HOME: invalidDataPath,
    XDG_CONFIG_HOME: configPath,
    XDG_CACHE_HOME: cachePath,
  };

  try {
    // Act: Chrome 起動環境の XDG ディレクトリを解決する
    ensureBrowserUserDirsEnv(env);

    // Assert: 不正な data パスだけがローカルへ切り替わり、有効な指定は保たれる
    assert.match(env.XDG_DATA_HOME, /\/e2e\/\.cache\/xdg\/data$/);
    assert.notEqual(env.XDG_DATA_HOME, invalidDataPath);
    assert.equal(env.XDG_CONFIG_HOME, configPath);
    assert.equal(env.XDG_CACHE_HOME, cachePath);
    assert.equal(existsSync(env.XDG_DATA_HOME), true);
    assert.equal(existsSync(configPath), true);
    assert.equal(existsSync(cachePath), true);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test("Chrome auto download is limited to Linux x64", () => {
  // Arrange / Act / Assert: 対応する OS・CPU の組み合わせだけ取得する
  assert.equal(canAutoDownloadGoogleChrome("linux", "x64"), true);
  assert.equal(canAutoDownloadGoogleChrome("linux", "arm64"), false);
  assert.equal(canAutoDownloadGoogleChrome("darwin", "x64"), false);
  assert.equal(canAutoDownloadGoogleChrome("darwin", "arm64"), false);
});

test("unsupported platforms ignore the extracted Linux cache", () => {
  // Arrange: キャッシュと system chromium だけが存在する環境
  const exists = (p) =>
    p.includes(".cache/google-chrome") || p === "/usr/bin/chromium";
  const base = { env: {}, exists };
  // Act / Assert: Linux x64 はキャッシュ優先、それ以外は system のみ
  assert.match(
    resolveChromeExecutable({ ...base, platform: "linux", arch: "x64" }),
    /\.cache\/google-chrome/,
  );
  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["linux", "arm64"],
  ]) {
    assert.equal(
      resolveChromeExecutable({ ...base, platform, arch }),
      "/usr/bin/chromium",
    );
  }
  // 明示指定 (CHROME_BIN) は常に尊重する
  assert.equal(
    resolveChromeExecutable({
      env: { CHROME_BIN: "/opt/chrome" },
      exists: () => true,
      platform: "darwin",
      arch: "arm64",
    }),
    "/opt/chrome",
  );
});
