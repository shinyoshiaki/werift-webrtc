const assert = require("node:assert/strict");
const { accessSync, constants } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const { ensureBrowserHomeEnv } = require("../../browser-home.js");

test("Chrome gets writable worktree-local HOME and XDG directories", () => {
  // Arrange: CI の HOME / XDG 設定が書き込めない環境を表す
  const env = {
    HOME: "/home/ubuntu",
    XDG_CACHE_HOME: "/home/ubuntu/.cache",
    XDG_CONFIG_HOME: "/home/ubuntu/.config",
    XDG_DATA_HOME: "/home/ubuntu/.local/share",
    XDG_STATE_HOME: "/home/ubuntu/.local/state",
  };
  const expectedHome = join(__dirname, "..", "..", ".cache", "browser-home");

  // Act: Chrome 用に書き込み可能なディレクトリを設定する
  ensureBrowserHomeEnv(env);

  // Assert: HOME と XDG の各ディレクトリが worktree 内にあり書き込める
  assert.equal(env.HOME, expectedHome);
  for (const directory of [
    env.HOME,
    env.XDG_CACHE_HOME,
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
  ]) {
    assert.ok(directory.startsWith(expectedHome));
    assert.doesNotThrow(() =>
      accessSync(directory, constants.W_OK | constants.X_OK),
    );
  }
});
