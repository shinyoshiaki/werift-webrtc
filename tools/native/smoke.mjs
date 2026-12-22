// Runs the native smokes on Linux (needs the toolchains, so not part of CI).
//
//   npm run native:smoke                 every smoke
//   npm run native:smoke -- c rust       only these
//   npm run native:bench                 the per-packet times

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { buildArchive } from "./build.mjs";
import { nativeDir } from "./schema.mjs";

const rustDir = path.join(nativeDir, "rust");
const buildDir = path.join(nativeDir, "build/smoke");

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const { status, error } = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (error) throw new Error(`could not start ${command}: ${error.message}`);
  if (status !== 0) throw new Error(`${command} failed (exit ${status})`);
}

const SMOKES = {
  /** The C ABI alone, compared byte by byte with the recording from Node.js. */
  c() {
    const program = path.join(buildDir, "c-smoke");
    run(process.env.CC ?? "cc", [
      "-std=c11",
      "-D_GNU_SOURCE",
      "-Wall",
      "-Wextra",
      "-O1",
      path.join(nativeDir, "smoke/c/main.c"),
      path.join(nativeDir, "build/host/libwerift_native.a"),
      "-lm",
      "-lpthread",
      "-ldl",
      "-o",
      program,
    ]);
    run(program, []);
  },
  /** The Rust crate: unit, integration and doc tests. */
  rust() {
    run("cargo", ["test", "--locked"], { cwd: rustDir });
  },
};

const BENCHES = ["bench_turn"];

try {
  const args = process.argv.slice(2);
  const bench = args[0] === "--bench";
  const names = bench ? [] : args.length > 0 ? args : Object.keys(SMOKES);
  const unknown = names.filter((name) => !SMOKES[name]);
  if (unknown.length > 0) {
    throw new Error(
      `unknown smoke ${unknown.join(", ")} (known: ${Object.keys(SMOKES).join(", ")})`,
    );
  }
  mkdirSync(buildDir, { recursive: true });
  await buildArchive();
  for (const name of names) SMOKES[name]();
  if (bench) {
    for (const name of BENCHES) {
      run("cargo", ["run", "--release", "--locked", "--example", name], {
        cwd: rustDir,
      });
    }
  }
  console.log(`native:smoke: OK (${bench ? "bench" : names.join(", ")})`);
} catch (error) {
  console.error(`native:smoke: ${error.message}`);
  process.exit(1);
}
