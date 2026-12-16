import { resolve } from "node:path";

import { configDefaults, defineConfig } from "vitest/config";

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
    // browser-e2e は Chromium 専用（npm run test:browser）なので Node の実行から外す
    exclude: [...configDefaults.exclude, "browser-e2e/**"],
  },
});
