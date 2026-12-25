// Generates the native ABI sources from native/profile.json and native/schema.json.
//
//   npm run native:generate         write the files
//   npm run native:generate:check   fail when a committed file differs (test:small)

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { emitC } from "./emit-c.mjs";
import { emitKotlin } from "./emit-kotlin.mjs";
import { emitRustFfi, emitRustSchema } from "./emit-rust.mjs";
import { emitSwift } from "./emit-swift.mjs";
import { emitTs } from "./emit-ts.mjs";
import { loadModel, nativeDir } from "./schema.mjs";

/** Generated files by path relative to native/. */
export function generateAll(model) {
  return new Map([
    ["include/werift_native.h", emitC(model)],
    ["generated/schema.mts", emitTs(model)],
    ["rust/src/generated/ffi.rs", emitRustFfi(model)],
    ["rust/src/generated/schema.rs", emitRustSchema(model)],
    ["kotlin/src/main/kotlin/werift/generated/Schema.kt", emitKotlin(model)],
    ["swift/Sources/Werift/Generated/Schema.swift", emitSwift(model)],
  ]);
}

/** Relative paths whose content on disk is not `files`' content. */
export function staleFiles(files, rootDir = nativeDir) {
  return [...files]
    .filter(([name, text]) => {
      try {
        return readFileSync(path.join(rootDir, name), "utf8") !== text;
      } catch {
        return true;
      }
    })
    .map(([name]) => name);
}

function main() {
  const check = process.argv.includes("--check");
  const files = generateAll(loadModel());
  const stale = staleFiles(files);
  if (check) {
    if (stale.length > 0) {
      for (const name of stale) console.error(`native/${name} is out of date`);
      console.error(
        "native:generate:check: run npm run native:generate and commit the result",
      );
      process.exit(1);
    }
    console.log(`native:generate:check: ${files.size} file(s) OK`);
    return;
  }
  for (const name of stale) {
    const file = path.join(nativeDir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, files.get(name));
    console.log(`wrote native/${name}`);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
