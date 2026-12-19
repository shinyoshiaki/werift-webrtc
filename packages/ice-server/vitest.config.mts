import { resolve } from "node:path";

import { defineConfig } from "vitest/config";

export default defineConfig({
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
