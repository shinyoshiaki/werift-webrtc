import { availableParallelism } from "node:os";

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    // Test files run in parallel: one worker per 4 CPUs (at least 2), so the
    // timer-driven handshake tests keep headroom while `npm run ci` runs other
    // packages' tests next to this one (scripts/ci.mjs).
    maxWorkers: Math.max(2, Math.floor(availableParallelism() / 4)),
    retry: 1,
    testTimeout: 5000,
  },
});
