// native/include/werift_native.h: the C view of the scriptc archive.

import { GENERATED_NOTICE } from "./schema.mjs";

const SCALAR = { f64: "double", bool: "bool", u8: "uint8_t", u32: "uint32_t" };

const cParams = (params) =>
  params.flatMap(({ name, type }) =>
    type === "bytes" || type === "string"
      ? [`const uint8_t *${name}`, `int64_t ${name}_len`]
      : [`${SCALAR[type]} ${name}`],
  );

export function emitC(model) {
  const p = model.prefix;
  const lines = [
    `/* ${GENERATED_NOTICE} */`,
    "/* Contract (IDs, result codes, encoding, reset, threads, sink): native/README.md */",
    "#ifndef WERIFT_NATIVE_H",
    "#define WERIFT_NATIVE_H",
    "",
    "#include <stdbool.h>",
    "#include <stdint.h>",
    "#include <stddef.h>",
    "",
    "#ifdef __cplusplus",
    'extern "C" {',
    "#endif",
    "",
    "/* Compare with werift_schema_hash() before any other call. */",
    `#define WERIFT_SCHEMA_HASH "${model.hash}"`,
    "",
    "/* Result codes of the calls that return a double (>= 0: number of queued outputs). */",
    "#define WERIFT_RESULT_FAILED (-1)",
    "#define WERIFT_RESULT_UNKNOWN_SESSION (-2)",
    "#define WERIFT_RESULT_INVALID_ARGUMENT (-3)",
    "",
  ];
  for (const { name, values } of model.enums) {
    const prefix = `WERIFT_${name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`;
    for (const [value, number] of values) {
      const suffix = value.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
      lines.push(`#define ${prefix}_${suffix} ${number}`);
    }
    lines.push("");
  }
  for (const { name, variants } of model.unions) {
    const prefix = `WERIFT_${name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`;
    for (const variant of variants) {
      const suffix = variant.name
        .replace(/([a-z])([A-Z])/g, "$1_$2")
        .toUpperCase();
      lines.push(`#define ${prefix}_${suffix} ${variant.tag}`);
    }
    lines.push("");
  }
  lines.push(
    "/* Receives a fatal trap once. The process aborts when it returns. */",
    "typedef void (*werift_sink_fn)(void *ctx, const uint8_t *msg, size_t msg_len, uint64_t address);",
    "",
    "/* Call first, and again to start over with an empty instance. */",
    `void ${p}init(void);`,
    `void ${p}sink(werift_sink_fn fn, void *ctx);`,
    "/* Releases the memory of every string / bytes result returned so far. */",
    `void ${p}reset(void);`,
    "",
  );
  for (const { prefix, doc } of model.optionalSlices.values()) {
    lines.push(`/* ${prefix}*: ${doc} */`, "");
  }
  if (model.callbacks.length > 0) {
    lines.push(
      "/* Registers a host callback by name. fn takes ctx first; it must not call the library. */",
    );
    for (const { name, params, returns, doc } of model.callbacks) {
      lines.push(
        `/* ${name}: ${doc}`,
        ` *   ${SCALAR[returns]} fn(${["void *ctx", ...cParams(params)].join(", ")}) */`,
      );
    }
    lines.push(
      `void ${p}callback(const char *name, void (*fn)(void), void *ctx);`,
      "",
    );
  }
  for (const { symbol, params, returns, doc } of model.exports) {
    const buffer = returns === "bytes" || returns === "string";
    const all = cParams(params);
    if (buffer) all.push("const uint8_t **out", "int64_t *out_len");
    const type = buffer || returns === "void" ? "void" : SCALAR[returns];
    lines.push(
      `/* ${doc} */`,
      `${type} ${symbol}(${all.join(", ") || "void"});`,
      "",
    );
  }
  lines.push("#ifdef __cplusplus", "}", "#endif", "", "#endif", "");
  return lines.join("\n");
}
