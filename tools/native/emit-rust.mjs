// native/rust/src/generated/{ffi,schema}.rs: declarations of the archive and
// zero-copy decoders / encoders on top of the hand-written src/wire.rs.

import {
  GENERATED_NOTICE,
  pascal,
  reachableEnums,
  reachableStructs,
  snake,
} from "./schema.mjs";

const FFI = { f64: "f64", bool: "bool", u8: "u8", u32: "u32" };

const ffiParams = (params) =>
  params.flatMap(({ name, type }) =>
    type === "bytes" || type === "string"
      ? [`${name}: *const u8`, `${name}_len: i64`]
      : [`${name}: ${FFI[type]}`],
  );

export function emitRustFfi(model) {
  const p = model.prefix;
  const lines = [
    `// ${GENERATED_NOTICE}`,
    "",
    "use std::ffi::{c_char, c_void};",
    "",
    `pub const SCHEMA_HASH: &str = "${model.hash}";`,
    "",
    'pub type SinkFn = unsafe extern "C" fn(ctx: *mut c_void, msg: *const u8, msg_len: usize, address: u64);',
    "",
  ];
  for (const { name, params, returns, doc } of model.callbacks) {
    lines.push(
      `/// Host callback \`${name}\`: ${doc}`,
      `pub type ${pascal(name)}Fn = unsafe extern "C" fn(${["ctx: *mut c_void", ...ffiParams(params)].join(", ")}) -> ${FFI[returns]};`,
      `pub const ${snake(name).toUpperCase()}: &std::ffi::CStr = c"${name}";`,
      "",
    );
  }
  lines.push(
    'unsafe extern "C" {',
    `    pub fn ${p}init();`,
    `    pub fn ${p}sink(f: Option<SinkFn>, ctx: *mut c_void);`,
    `    pub fn ${p}reset();`,
  );
  if (model.callbacks.length > 0) {
    lines.push(
      `    pub fn ${p}callback(name: *const c_char, f: *const c_void, ctx: *mut c_void);`,
    );
  }
  for (const { symbol, params, returns, doc } of model.exports) {
    const all = ffiParams(params);
    const buffer = returns === "bytes" || returns === "string";
    if (buffer) all.push("out: *mut *const u8", "out_len: *mut i64");
    const result = buffer || returns === "void" ? "" : ` -> ${FFI[returns]}`;
    lines.push(
      `    /// ${doc}`,
      `    pub fn ${symbol}(${all.join(", ")})${result};`,
    );
  }
  lines.push("}", "");
  const text = lines.join("\n");
  return model.callbacks.length > 0
    ? text
    : text.replace("use std::ffi::{c_char, c_void};", "use std::ffi::c_void;");
}

const RUST = {
  bool: "bool",
  u8: "u8",
  u16: "u16",
  u32: "u32",
  f64: "f64",
  u8x16: "[u8; 16]",
  string: "&'a str",
  bytes: "&'a [u8]",
};

export function emitRustSchema(model) {
  const structs = new Map(model.structs.map((s) => [s.name, s]));
  const { encode, decode } = model.emit.rust;
  const used = reachableStructs(model, [...encode, ...decode]);
  const decoded = new Set(reachableStructs(model, decode).map((s) => s.name));
  const encoded = new Set(reachableStructs(model, encode).map((s) => s.name));
  const decodedEnums = reachableEnums(model, decode);
  const encodedEnums = reachableEnums(model, encode);
  const borrows = ({ base, kind }) =>
    base === "string" ||
    base === "bytes" ||
    (kind === "struct" &&
      structs.get(base).fields.some((f) => borrows(f.type)));
  const typeOf = (type) => {
    let text =
      type.kind === "scalar"
        ? RUST[type.base]
        : type.kind === "struct" && borrows(type)
          ? `${type.base}<'a>`
          : type.base;
    if (type.list) text = `Vec<${text}>`;
    return type.optional ? `Option<${text}>` : text;
  };
  const lifetime = (fields) =>
    fields.some((f) => borrows(f.type)) ? "<'a>" : "";
  const usesF64 = (fields) =>
    fields.some(
      ({ type }) =>
        type.base === "f64" ||
        (type.kind === "struct" && usesF64(structs.get(type.base).fields)),
    );
  const derive = (fields, debug = true) =>
    `#[derive(${debug ? "Debug, " : ""}Clone, PartialEq${usesF64(fields) ? "" : ", Eq"})]`;
  const readOne = (type) =>
    type.kind === "scalar" ? `r.${type.base}()?` : `${type.base}::read(r)?`;
  const read = (type) => {
    const one = type.list ? `r.list(|r| Ok(${readOne(type)}))?` : readOne(type);
    return type.optional ? `if r.bool()? { Some(${one}) } else { None }` : one;
  };
  const writeOne = (type, expr, indent) => {
    if (type.kind !== "scalar") return [`${indent}${expr}.write(out);`];
    const copy = type.base === "string" || type.base === "bytes";
    return [
      `${indent}wire::put_${type.base}(out, ${copy ? expr : `*${expr}`});`,
    ];
  };
  /** `expr` is a reference to the field. */
  const write = (type, expr, indent) => {
    if (type.optional) {
      return [
        `${indent}wire::put_bool(out, ${expr}.is_some());`,
        `${indent}if let Some(value) = ${expr} {`,
        ...write({ ...type, optional: false }, "value", `${indent}    `),
        `${indent}}`,
      ];
    }
    if (type.list) {
      return [
        `${indent}wire::put_u32(out, ${expr}.len() as u32);`,
        `${indent}for item in ${expr} {`,
        ...writeOne(type, "item", `${indent}    `),
        `${indent}}`,
      ];
    }
    return writeOne(type, expr, indent);
  };

  const lines = [
    `// ${GENERATED_NOTICE}`,
    "",
    "use crate::wire::{self, DecodeError, Reader};",
    "",
  ];
  for (const { name, doc, values } of model.enums) {
    lines.push(
      `/// ${doc}`,
      "#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]",
      "#[repr(u8)]",
      `pub enum ${name} {`,
      ...values.map(([value, number]) => `    ${pascal(value)} = ${number},`),
      "}",
      "",
      `impl ${name} {`,
      "    pub fn from_u8(value: u8) -> Option<Self> {",
      "        match value {",
      ...values.map(
        ([value, number]) =>
          `            ${number} => Some(Self::${pascal(value)}),`,
      ),
      "            _ => None,",
      "        }",
      "    }",
      ...(decodedEnums.has(name)
        ? [
            "",
            "    fn read(r: &mut Reader<'_>) -> Result<Self, DecodeError> {",
            "        Self::from_u8(r.u8()?).ok_or(DecodeError::InvalidValue)",
            "    }",
          ]
        : []),
      ...(encodedEnums.has(name)
        ? [
            "",
            "    fn write(&self, out: &mut Vec<u8>) {",
            "        wire::put_u8(out, *self as u8);",
            "    }",
          ]
        : []),
      "}",
      "",
    );
  }
  for (const { name, doc, fields, redact } of used) {
    const lt = lifetime(fields);
    lines.push(
      `/// ${doc}`,
      derive(fields, redact.length === 0),
      `pub struct ${name}${lt} {`,
      ...fields.map((f) => `    pub ${snake(f.name)}: ${typeOf(f.type)},`),
      "}",
      "",
      `impl${lt} ${name}${lt} {`,
      ...(decoded.has(name)
        ? [
            `    pub(crate) fn read(r: &mut Reader<${lt ? "'a" : "'_"}>) -> Result<Self, DecodeError> {`,
            "        Ok(Self {",
            ...fields.map(
              (f) => `            ${snake(f.name)}: ${read(f.type)},`,
            ),
            "        })",
            "    }",
            "",
          ]
        : []),
      ...(encoded.has(name)
        ? [
            "    pub(crate) fn write(&self, out: &mut Vec<u8>) {",
            ...fields.flatMap((f) =>
              write(f.type, `&self.${snake(f.name)}`, "        ").map((line) =>
                line
                  .replace(/\*&self/g, "self")
                  .replace(
                    /&self\.(\w+)\.(is_some|len|write)\(/g,
                    "self.$1.$2(",
                  ),
              ),
            ),
            "    }",
          ]
        : []),
      "}",
      "",
    );
    if (redact.length > 0) {
      lines.push(
        `impl std::fmt::Debug for ${name}${lt ? "<'_>" : ""} {`,
        "    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {",
        `        f.debug_struct("${name}")`,
        ...fields.map((f) =>
          redact.includes(f.name)
            ? `            .field("${snake(f.name)}", &"<redacted>")`
            : `            .field("${snake(f.name)}", &self.${snake(f.name)})`,
        ),
        "            .finish()",
        "    }",
        "}",
        "",
      );
    }
  }
  for (const { name, doc, variants } of model.unions) {
    const all = variants.flatMap((v) => v.fields);
    const lt = lifetime(all);
    lines.push(`/// ${doc}`, derive(all), `pub enum ${name}${lt} {`);
    for (const variant of variants) {
      lines.push(`    /// ${variant.doc}`);
      const fields = variant.fields.map(
        (f) => `${snake(f.name)}: ${typeOf(f.type)}`,
      );
      lines.push(`    ${pascal(variant.name)} { ${fields.join(", ")} },`);
    }
    lines.push("}", "", `impl${lt} ${name}${lt} {`);
    if (decode.includes(name)) {
      lines.push(
        `    /// Reads one encoding; \`None\` at the end of the batch.`,
        `    pub fn read(r: &mut Reader<${lt ? "'a" : "'_"}>) -> Result<Option<Self>, DecodeError> {`,
        "        if r.is_empty() {",
        "            return Ok(None);",
        "        }",
        "        Ok(Some(match r.u8()? {",
      );
      for (const variant of variants) {
        const fields = variant.fields.map(
          (f) => `${snake(f.name)}: ${read(f.type)}`,
        );
        lines.push(
          `            ${variant.tag} => Self::${pascal(variant.name)} { ${fields.join(", ")} },`,
        );
      }
      lines.push(
        "            _ => return Err(DecodeError::InvalidValue),",
        "        }))",
        "    }",
      );
    }
    if (encode.includes(name)) {
      if (decode.includes(name)) lines.push("");
      lines.push(
        "    /// Appends the encoding to a batch.",
        "    pub fn write(&self, out: &mut Vec<u8>) {",
        "        match self {",
      );
      for (const variant of variants) {
        const names = variant.fields.map((f) => snake(f.name)).join(", ");
        lines.push(
          `            Self::${pascal(variant.name)} { ${names} } => {`,
          `                wire::put_u8(out, ${variant.tag});`,
          ...variant.fields.flatMap((f) =>
            write(f.type, snake(f.name), "                "),
          ),
          "            }",
        );
      }
      lines.push("        }", "    }");
    }
    lines.push("}", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
