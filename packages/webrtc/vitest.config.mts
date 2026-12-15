import { availableParallelism } from "node:os";

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    // 3 workers on small machines, up to 3 per 8 CPUs on larger ones, leaving
    // room for the other test lanes `npm run ci` runs next to this package
    // (scripts/ci.mjs).
    maxWorkers: Math.max(3, Math.floor((availableParallelism() * 3) / 8)),
    retry: 1,
    // 組み込みの公開 STUN サーバーへ届かない環境でも結果が変わらないようにする
    setupFiles: ["./tests/setup/hermeticDefaultStun.ts"],
    // メモリリーク試験は専用 config / npm run memleak でのみ実行する
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/tests/memleak/**",
    ],
  },
});
