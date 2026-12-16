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
    // Locally the files run one at a time, as before. `npm run ci`
    // (scripts/ci.mjs, which sets WERIFT_CI_PARALLEL) runs them in parallel:
    // one worker per 4 CPUs (at least 2), so the timer-driven handshake tests
    // keep headroom next to the other test lanes.
    ...(process.env.WERIFT_CI_PARALLEL
      ? { maxWorkers: Math.max(2, Math.floor(availableParallelism() / 4)) }
      : { fileParallelism: false }),
    retry: 1,
    testTimeout: 5000,
  },
});
