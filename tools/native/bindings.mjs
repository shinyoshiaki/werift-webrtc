// Builds native/rust/ffi and the packages for Kotlin and Swift.
//
//   npm run native:package -- jvm       jar with the Linux x64 library
//   npm run native:package -- android   AAR for arm64-v8a (Android SDK, NDK, zig)
//   npm run native:package -- ios       Swift package with an XCFramework (macOS with Xcode)

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildArchive } from "./build.mjs";
import { nativeDir } from "./schema.mjs";

export const rustDir = path.join(nativeDir, "rust");
const kotlinDir = path.join(nativeDir, "kotlin");
const buildDir = path.join(nativeDir, "build");

/** Lowest Android version: what zig 0.15 builds the archive for by default. */
const ANDROID_API = "29";
/** Rust target names, as in CROSS_TARGETS of build.mjs. */
export const ANDROID_TARGET = "aarch64-linux-android";
export const IOS_TARGETS = ["aarch64-apple-ios", "aarch64-apple-ios-sim"];

export function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(" ")}`);
  const { status, error } = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });
  if (error) throw new Error(`could not start ${command}: ${error.message}`);
  if (status !== 0) throw new Error(`${command} failed (exit ${status})`);
}

export const cargo = (...args) => run("cargo", args, { cwd: rustDir });

export const gradle = (...args) =>
  run("gradle", ["--console=plain", ...args], { cwd: kotlinDir });

/** An empty directory for generated files. */
function freshDir(...segments) {
  const dir = path.join(buildDir, ...segments);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Builds the crate for this host and generates the UniFFI sources from it. */
export async function buildHostBindings() {
  await buildArchive();
  cargo("build", "--release", "--locked", "-p", "werift-ffi");
  const suffix = process.platform === "darwin" ? "dylib" : "so";
  const library = path.join(rustDir, `target/release/libwerift_ffi.${suffix}`);
  for (const language of ["kotlin", "swift"]) {
    cargo(
      ...["run", "--quiet", "--locked", "-p", "uniffi-bindgen", "--"],
      ...["generate", "--no-format", "--language", language],
      ...["--out-dir", freshDir("uniffi", language), library],
    );
  }
  return library;
}

/** The shared library as a resource of the jar. */
export async function buildJvmLibrary() {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("the jar is built for Linux x64 only");
  }
  const library = await buildHostBindings();
  const output = path.join(
    freshDir("jni/jvm/linux-x86-64"),
    "libwerift_ffi.so",
  );
  run("strip", ["--strip-unneeded", "-o", output, library]);
}

/** The Swift package with a Linux library, to compile and test the Swift code. */
export async function buildSwiftLinuxPackage() {
  await buildHostBindings();
  const dir = assembleSwiftPackage();
  copyFfiHeaders(path.join(dir, "Sources/WeriftFFI/include"));
  mkdirSync(path.join(dir, "lib"));
  cpSync(
    path.join(rustDir, "target/release/libwerift_ffi.a"),
    path.join(dir, "lib/libwerift_ffi.a"),
  );
  return dir;
}

const PACKAGES = {
  async jvm() {
    await buildJvmLibrary();
    gradle(":jvm:jar");
    return "build/kotlin/jvm/libs/werift-jvm-0.0.0.jar";
  },
  async android() {
    await buildHostBindings();
    await buildArchive(ANDROID_TARGET);
    cargo(
      ...["ndk", "-t", "arm64-v8a", "-P", ANDROID_API],
      ...["-o", freshDir("jni/android")],
      ...["build", "--release", "--locked", "-p", "werift-ffi"],
    );
    gradle(":android:assembleRelease");
    return "build/kotlin/android/outputs/aar/werift-android-release.aar";
  },
  /** Not tried yet: it needs macOS. */
  async ios() {
    if (process.platform !== "darwin") {
      throw new Error("an XCFramework can only be built on macOS with Xcode");
    }
    await buildHostBindings();
    const headers = freshDir("ios-headers");
    copyFfiHeaders(headers);
    const slices = [];
    for (const target of IOS_TARGETS) {
      await buildArchive(target);
      cargo(
        ...["build", "--release", "--locked", "-p", "werift-ffi"],
        ...["--target", target],
      );
      slices.push(
        "-library",
        path.join(rustDir, "target", target, "release/libwerift_ffi.a"),
        "-headers",
        headers,
      );
    }
    const dir = assembleSwiftPackage();
    // The headers are in the framework.
    rmSync(path.join(dir, "Sources/WeriftFFI"), { recursive: true });
    const framework = path.join(dir, "WeriftFFI.xcframework");
    run("xcodebuild", ["-create-xcframework", ...slices, "-output", framework]);
    return "build/swift/WeriftFFI.xcframework";
  },
};

/** native/build/swift: the Swift sources with the generated UniFFI source. */
function assembleSwiftPackage() {
  const dir = freshDir("swift");
  for (const name of ["Package.swift", "Sources", "Tests"]) {
    cpSync(path.join(nativeDir, "swift", name), path.join(dir, name), {
      recursive: true,
    });
  }
  cpSync(
    path.join(buildDir, "uniffi/swift/WeriftControl.swift"),
    path.join(dir, "Sources/Werift/Generated/WeriftControl.swift"),
  );
  return dir;
}

/** The C headers Swift imports, with their module map. */
function copyFfiHeaders(dir) {
  const files = [
    "include/weriftrs.h",
    "build/uniffi/swift/WeriftFFI.h",
    "swift/Sources/WeriftFFI/include/module.modulemap",
  ];
  for (const file of files) {
    cpSync(path.join(nativeDir, file), path.join(dir, path.basename(file)));
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const [name, ...rest] = process.argv.slice(2);
    if (!Object.hasOwn(PACKAGES, name ?? "") || rest.length > 0) {
      throw new Error("usage: native:package -- jvm | android | ios");
    }
    const file = await PACKAGES[name]();
    if (!existsSync(path.join(nativeDir, file))) {
      throw new Error(`native/${file} was not written`);
    }
    console.log(`native:package: native/${file}`);
  } catch (error) {
    console.error(`native:package: ${error.message}`);
    process.exit(1);
  }
}
