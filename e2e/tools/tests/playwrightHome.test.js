const assert = require("node:assert/strict");
const { accessSync, constants, statSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const {
  isolatePlaywrightHome,
} = require("../../../scripts/playwright-home.js");

test("uses an isolated writable home for Playwright browser processes", () => {
  // Arrange: 既存のホームと XDG パスを持つ環境
  const inheritedHome = join(tmpdir(), "inherited-home");
  const env = {
    HOME: inheritedHome,
    XDG_CACHE_HOME: join(inheritedHome, ".cache"),
    XDG_CONFIG_HOME: join(inheritedHome, ".config"),
    XDG_DATA_HOME: join(inheritedHome, ".local", "share"),
  };

  // Act: ブラウザー用の環境変数を分離する
  const home = isolatePlaywrightHome(env);

  // Assert: HOME と XDG の各パスが新しい書き込み可能な場所を指す
  assert.equal(env.HOME, home);
  assert.equal(env.XDG_CACHE_HOME, `${home}/.cache`);
  assert.equal(env.XDG_CONFIG_HOME, `${home}/.config`);
  assert.equal(env.XDG_DATA_HOME, `${home}/.local/share`);
  assert.equal(statSync(home).isDirectory(), true);
  accessSync(home, constants.W_OK | constants.X_OK);
});
