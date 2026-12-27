// Runs the native smokes on Linux (needs the toolchains, so not part of CI).
//
//   npm run native:smoke                 C, Rust and Kotlin
//   npm run native:smoke -- c rust       only these
//   npm run native:smoke -- swift        Swift on Linux, in Docker
//   npm run native:bench                 the per-packet times

import { mkdirSync } from "node:fs";
import path from "node:path";
import { splitCommand } from "../sans-io/scriptc.mjs";
import {
  buildJvmLibrary,
  buildSwiftLinuxPackage,
  cargo,
  gradle,
  run,
} from "./bindings.mjs";
import { archivePath, buildArchive } from "./build.mjs";
import { nativeDir } from "./schema.mjs";

const buildDir = path.join(nativeDir, "build/smoke");

const SMOKES = {
  /**
   * The C ABI alone, without and with SCTP, compared byte by byte with the
   * recording from Node.js.
   */
  async c() {
    await buildArchive("host", WITH_SCTP);
    const [compiler, ...options] = splitCommand(process.env.CC || "cc");
    for (const [name, features, defines] of [
      ["c-smoke", {}, []],
      ["c-smoke-sctp", WITH_SCTP, ["-DWERIFT_WITH_SCTP"]],
    ]) {
      const program = path.join(buildDir, name);
      run(compiler, [
        ...[...options, "-std=c11", "-D_GNU_SOURCE", "-Wall", "-Wextra", "-O1"],
        ...defines,
        path.join(nativeDir, "smoke/c/main.c"),
        archivePath("host", features),
        ...["-lm", "-lpthread", "-ldl", "-o", program],
      ]);
      run(program, []);
    }
  },
  /** The Rust crates: unit, integration and doc tests, without and with SCTP. */
  async rust() {
    cargo("test", "--locked", "--workspace");
    await buildArchive("host", WITH_SCTP);
    cargo("test", "--locked", "-p", "werift", "--features", "sctp");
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

const WITH_SCTP = { sctp: true };

/** On the archive a host without SCTP links. */
const RUST_BENCHES = ["bench_turn", "bench_udp", "bench_srtp"];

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
    await buildArchive("host", WITH_SCTP);
    cargo(
      ...["run", "--release", "--locked", "--features", "sctp"],
      ...["--example", "bench_sctp"],
    );
    await buildJvmLibrary();
    gradle(":jvm:bench");
  }
  console.log(`native:smoke: OK (${bench ? "bench" : names.join(", ")})`);
} catch (error) {
  console.error(`native:smoke: ${error.message}`);
  process.exit(1);
}
