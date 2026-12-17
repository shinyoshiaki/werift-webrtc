import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

import { ciVitestFsModuleCachePath } from "../../../scripts/vitest-cache-path.mjs";

const chromiumExecutablePath = [
  process.env.CHROME_BIN,
  process.env.GOOGLE_CHROME_BIN,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((candidate) => candidate && existsSync(candidate));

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
    globals: true,
    // This harness has its own package-lock.json; keep its Vitest metadata in
    // the same package-local node_modules tree instead of sharing the root cache.
    fsModuleCachePath: "node_modules/.vitest-cache",
    include: ["tests/**/*.test.ts"],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    fileParallelism: false,
    retry: 1,
    browser: {
      provider: playwright({
        launchOptions: {
          ...(chromiumExecutablePath
            ? { executablePath: chromiumExecutablePath }
            : {}),
          args: ["--ignore-certificate-errors", "--allow-insecure-localhost"],
        },
      }),
      enabled: true,
      instances: [
        {
          browser: "chromium",
        },
      ],
    },
  },
});
