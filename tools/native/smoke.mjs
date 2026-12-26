// Runs the native smokes on Linux (needs the toolchains, so not part of CI).
//
//   npm run native:smoke                 C, Rust and Kotlin
//   npm run native:smoke -- c rust       only these
//   npm run native:smoke -- swift        Swift on Linux, in Docker
//   npm run native:bench                 the per-packet times

import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  buildJvmLibrary,
  buildSwiftLinuxPackage,
  cargo,
  gradle,
  run,
} from "./bindings.mjs";
import { buildArchive } from "./build.mjs";
import { nativeDir } from "./schema.mjs";

const buildDir = path.join(nativeDir, "build/smoke");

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
  /** The Rust crates: unit, integration and doc tests. */
  rust() {
    cargo("test", "--locked", "--workspace");
  },
  /** The Kotlin layer on this JVM. */
  async kotlin() {
    await buildJvmLibrary();
    gradle(":jvm:test");
  },
  /** The Swift layer in the Linux image; only when it is named, for its 5 GB. */
  async swift() {
    const dir = await buildSwiftLinuxPackage();
    run("docker", [
      ...["run", "--rm", "--network", "none", "-e", "HOME=/tmp"],
      ...["--user", `${process.getuid()}:${process.getgid()}`],
      ...["-v", `${dir}:/package`, "-w", "/package", SWIFT_IMAGE],
      ...["swift", "test", "-Xlinker", "-L/package/lib"],
    ]);
  },
};

const SWIFT_IMAGE = "swift:6.2-noble";
const DEFAULT_SMOKES = ["c", "rust", "kotlin"];

const RUST_BENCHES = ["bench_turn", "bench_udp", "bench_srtp", "bench_sctp"];

try {
  const args = process.argv.slice(2);
  const bench = args[0] === "--bench";
  const names = bench ? [] : args.length > 0 ? args : DEFAULT_SMOKES;
  const unknown = names.filter((name) => !SMOKES[name]);
  if (unknown.length > 0) {
    throw new Error(
      `unknown smoke ${unknown.join(", ")} (known: ${Object.keys(SMOKES).join(", ")})`,
    );
  }
  mkdirSync(buildDir, { recursive: true });
  await buildArchive();
  for (const name of names) await SMOKES[name]();
  if (bench) {
    for (const name of RUST_BENCHES) {
      cargo("run", "--release", "--locked", "--example", name);
    }
    await buildJvmLibrary();
    gradle(":jvm:bench");
  }
  console.log(`native:smoke: OK (${bench ? "bench" : names.join(", ")})`);
} catch (error) {
  console.error(`native:smoke: ${error.message}`);
  process.exit(1);
}
