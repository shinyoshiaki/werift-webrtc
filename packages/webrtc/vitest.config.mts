import { availableParallelism } from "node:os";
import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

import { ciVitestFsModuleCachePath } from "../../scripts/vitest-cache-path.mjs";

export default defineConfig({
  fsModuleCachePath: ciVitestFsModuleCachePath(),
  test: {
    globals: true,
    ...(process.env.WERIFT_CI_PARALLEL
      ? {
          fsModuleCachePath: resolve(
            process.cwd(),
            "node_modules/.vitest-cache",
          ),
        }
      : {}),
    // Locally 3 workers, as before. `npm run ci` (scripts/ci.mjs, which sets
    // WERIFT_CI_PARALLEL) allows up to 3 per 8 CPUs on larger hosts, leaving
    // room for the other test lanes it runs next to this package.
    maxWorkers: process.env.WERIFT_CI_PARALLEL
      ? Math.max(3, Math.floor((availableParallelism() * 3) / 8))
      : 3,
    retry: 1,
    // 組み込みの公開 STUN サーバーへ届かない環境でも結果が変わらないようにする
    setupFiles: ["./tests/setup/hermeticDefaultStun.ts"],
    // メモリリーク試験は専用 config / npm run memleak でのみ実行する
    exclude: ["**/node_modules/**", "**/dist/**", "**/tests/memleak/**"],
  },
});
