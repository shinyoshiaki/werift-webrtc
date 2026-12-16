import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

import { ciVitestFsModuleCachePath } from "../../scripts/vitest-cache-path.mjs";

export default defineConfig({
  fsModuleCachePath: ciVitestFsModuleCachePath(),
  test: {
    ...(process.env.WERIFT_CI_PARALLEL
      ? {
          fsModuleCachePath: resolve(
            process.cwd(),
            "node_modules/.vitest-cache",
          ),
        }
      : {}),
    include: ["tests/**/*.test.ts"],
    exclude: ["chrome-e2e/**"],
  },
});
