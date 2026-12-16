import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { playwright } from "@vitest/browser-playwright";
import { chromium } from "playwright";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { defineConfig } from "vitest/config";

import { ciVitestFsModuleCachePath } from "../scripts/vitest-cache-path.mjs";
import { chromiumLaunchArgs } from "./tests/dtls/chromiumLaunch";

let playwrightChromium: string | undefined;
try {
  playwrightChromium = chromium.executablePath();
} catch {
  playwrightChromium = undefined;
}

// Use Playwright's Chromium, not GHA/system Google Chrome, so the DTLS
// assertions run against a known Chromium revision. DTLS 1.2 is selected by
// limiting werift's advertised versions, not by capping Chromium.
const override = process.env.DTLS_CHROME_BIN;
const chromiumExecutablePath =
  override && existsSync(override) ? override : playwrightChromium;

if (!chromiumExecutablePath || !existsSync(chromiumExecutablePath)) {
  throw new Error(
    "DTLS e2e requires Playwright Chromium. From e2e/ run `npm run install:browsers`.",
  );
}

console.info(`[dtls e2e] executable=${chromiumExecutablePath}`);

export default defineConfig({
  fsModuleCachePath: ciVitestFsModuleCachePath(),
  plugins: [nodePolyfills()],
  optimizeDeps: {
    include: [
      "vite-plugin-node-polyfills/shims/buffer",
      "vite-plugin-node-polyfills/shims/global",
      "vite-plugin-node-polyfills/shims/process",
    ],
  },
  test: {
    name: "dtls",
    globals: true,
    ...(process.env.WERIFT_CI_PARALLEL
      ? {
          fsModuleCachePath: resolve(
            process.cwd(),
            "node_modules/.vitest-cache",
          ),
        }
      : {}),
    include: ["tests/dtls/**/*.test.ts"],
    testTimeout: 40_000,
    fileParallelism: false,
    retry: 1,
    browser: {
      provider: playwright({
        launchOptions: {
          executablePath: chromiumExecutablePath,
          args: chromiumLaunchArgs,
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
