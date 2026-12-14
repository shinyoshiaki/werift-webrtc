const assert = require("node:assert/strict");
const {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { ensureBrowserUserDirsEnv } = require("../../ensure-browser.js");
const {
  canAutoDownloadGoogleChrome,
  resolveChromeExecutable,
} = require("../../browser-paths.js");

/** 一時ディレクトリを作って `fn` に渡し、終わったら消す（XDG テストの共通 Arrange）。 */
function withTemporaryRoot(fn) {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "werift-e2e-xdg-"));
  try {
    fn(temporaryRoot);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

test("unwritable XDG data path falls back to the local E2E cache", () => {
  withTemporaryRoot((temporaryRoot) => {
    // Arrange: XDG_DATA_HOME をディレクトリとして使えないファイルにする
    const invalidDataPath = join(temporaryRoot, "data-file");
    const configPath = join(temporaryRoot, "config");
    const cachePath = join(temporaryRoot, "cache");
    writeFileSync(invalidDataPath, "not a directory");
    const env = {
      XDG_DATA_HOME: invalidDataPath,
      XDG_CONFIG_HOME: configPath,
      XDG_CACHE_HOME: cachePath,
    };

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
  });
});

test("unset XDG variables stay unset when the defaults under HOME are usable", () => {
  withTemporaryRoot((home) => {
    // Arrange: XDG は未設定で、HOME は書き込める（開発機や GitHub Actions と同じ）
    const env = { HOME: home };

    // Act: Chrome 起動環境の XDG ディレクトリを解決する
    ensureBrowserUserDirsEnv(env);

    // Assert: env は変わらず、既定のディレクトリも作られない
    assert.deepEqual(env, { HOME: home });
    assert.equal(existsSync(join(home, ".local")), false);
    assert.equal(existsSync(join(home, ".config")), false);
    assert.equal(existsSync(join(home, ".cache")), false);
  });
});

test("unset XDG variable falls back only when its default under HOME is unusable", () => {
  withTemporaryRoot((home) => {
    // Arrange: XDG は未設定で、既定の data パス（~/.local/share）の親がファイルになっている
    writeFileSync(join(home, ".local"), "not a directory");
    const env = { HOME: home };

    // Act: Chrome 起動環境の XDG ディレクトリを解決する
    ensureBrowserUserDirsEnv(env);

    // Assert: data だけがローカルへ切り替わり、config / cache は未設定のまま
    assert.match(env.XDG_DATA_HOME, /\/e2e\/\.cache\/xdg\/data$/);
    assert.equal("XDG_CONFIG_HOME" in env, false);
    assert.equal("XDG_CACHE_HOME" in env, false);
  });
});

// root は権限ビットを無視するので、書き込み可・検索不可の状態を作れない
const skipAsRoot = process.getuid?.() === 0 && "root ignores permission bits";

test("configured XDG directory that is writable but not searchable falls back", {
  skip: skipAsRoot,
}, () => {
  withTemporaryRoot((temporaryRoot) => {
    // Arrange: XDG_CONFIG_HOME を書き込み可・検索不可（0666）のディレクトリにする
    const configPath = join(temporaryRoot, "config");
    mkdirSync(configPath);
    chmodSync(configPath, 0o666);
    const env = {
      XDG_DATA_HOME: join(temporaryRoot, "data"),
      XDG_CONFIG_HOME: configPath,
      XDG_CACHE_HOME: join(temporaryRoot, "cache"),
    };

    try {
      // Act: Chrome 起動環境の XDG ディレクトリを解決する
      ensureBrowserUserDirsEnv(env);

      // Assert: 配下を作れない config だけがローカルへ切り替わる
      assert.match(env.XDG_CONFIG_HOME, /\/e2e\/\.cache\/xdg\/config$/);
      assert.equal(env.XDG_DATA_HOME, join(temporaryRoot, "data"));
      assert.equal(env.XDG_CACHE_HOME, join(temporaryRoot, "cache"));
    } finally {
      chmodSync(configPath, 0o755);
    }
  });
});

test("unset XDG variable falls back when its existing default is writable but not searchable", {
  skip: skipAsRoot,
}, () => {
  withTemporaryRoot((home) => {
    // Arrange: 既定の cache パス（~/.cache）が書き込み可・検索不可（0666）で存在する
    const cachePath = join(home, ".cache");
    mkdirSync(cachePath);
    chmodSync(cachePath, 0o666);
    const env = { HOME: home };

    try {
      // Act: Chrome 起動環境の XDG ディレクトリを解決する
      ensureBrowserUserDirsEnv(env);
    } finally {
      chmodSync(cachePath, 0o755);
    }

    // Assert: cache だけがローカルへ切り替わり、使える data / config は未設定のまま
    assert.match(env.XDG_CACHE_HOME, /\/e2e\/\.cache\/xdg\/cache$/);
    assert.equal("XDG_DATA_HOME" in env, false);
    assert.equal("XDG_CONFIG_HOME" in env, false);
  });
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
