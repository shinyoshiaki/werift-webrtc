// Builds the werift_native archive (native/entry.mts) with the pinned scriptc.
//
//   npm run native:build                                   host archive
//   npm run native:build -- --target aarch64-linux-android  Android (zig 0.15.2)
//   npm run native:build -- --target aarch64-apple-ios      iOS (macOS only)
//
// Output: native/build/<target>/libwerift_native.a, linked by native/rust/build.rs.

import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScriptc } from "../sans-io/scriptc.mjs";
import { loadModel, nativeDir } from "./schema.mjs";

/** scriptc profile of the product facade. */
export function scriptcProfile(model, entry) {
  const p = model.prefix;
  const profile = {
    profile_format: 1,
    name: model.name,
    emission: "llvm",
    entry,
    abi: {
      prefix: p,
      init_symbol: `${p}init`,
      sink_register_symbol: `${p}sink`,
      result_reset_symbol: `${p}reset`,
      // One independent instance per thread: every driver thread owns its own.
      instance_per_thread: true,
    },
    exports: model.exports.map(({ export: name, symbol, params, returns }) => ({
      export: name,
      symbol,
      params: params.map(({ type }) => type),
      returns,
    })),
  };
  if (model.callbacks.length > 0) {
    profile.abi.callback_register_symbol = `${p}callback`;
    profile.callbacks = model.callbacks.map(({ name, params, returns }) => ({
      name,
      params: params.map(({ type }) => type),
      returns,
    }));
  }
  return profile;
}

export function parseBuildArgs(argv) {
  const at = argv.indexOf("--target");
  if (at < 0 && argv.length === 0) return { target: "host" };
  const target = argv[at + 1];
  if (at !== 0 || argv.length !== 2 || !/^[a-z0-9_.-]+$/.test(target)) {
    throw new Error("usage: native:build [-- --target <triple>]");
  }
  return { target };
}

/** Builds the archive for `target` and returns its path. */
export async function buildArchive(target = "host") {
  const outDir = path.join(nativeDir, "build", target);
  mkdirSync(outDir, { recursive: true });
  const profileFile = path.join(outDir, "werift_native.profile.json");
  const archive = path.join(outDir, "libwerift_native.a");
  writeFileSync(
    profileFile,
    `${JSON.stringify(scriptcProfile(loadModel(), path.join(nativeDir, "entry.mts")), null, 2)}\n`,
  );
  const result = await runScriptc(
    ["build", "--lib", "--profile", profileFile, "-o", archive],
    target === "host" ? {} : { SCRIPTC_TARGET: target },
  );
  if (
    result.code !== 0 ||
    !existsSync(archive) ||
    statSync(archive).size === 0
  ) {
    throw new Error(
      `scriptc build --lib failed (exit ${result.code ?? result.signal}):\n${result.stdout}${result.stderr}`,
    );
  }
  return archive;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { target } = parseBuildArgs(process.argv.slice(2));
    const archive = await buildArchive(target);
    console.log(`native:build: ${path.relative(process.cwd(), archive)}`);
  } catch (error) {
    console.error(`native:build: ${error.message}`);
    process.exit(1);
  }
}
