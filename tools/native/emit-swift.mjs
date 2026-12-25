// native/swift/Sources/Werift/Generated/Schema.swift: types for the batches a
// data session takes and returns, on top of the hand-written Wire.swift.

import { GENERATED_NOTICE, reachableStructs } from "./schema.mjs";

const SWIFT = {
  bool: "Bool",
  u8: "UInt8",
  u16: "UInt16",
  u32: "UInt32",
  f64: "Double",
  string: "String",
  bytes: "[UInt8]",
};

export function emitSwift(model) {
  const { encode, decode } = model.emit.swift;
  const encoded = new Set(encode);
  const decoded = new Set(decode);
  for (const s of reachableStructs(model, encode)) encoded.add(s.name);
  for (const s of reachableStructs(model, decode)) decoded.add(s.name);
  const structs = reachableStructs(model, [...encode, ...decode]);
  const unions = model.unions.filter(
    ({ name }) => encoded.has(name) || decoded.has(name),
  );
  const usedEnums = new Set(
    [...structs, ...unions.flatMap((u) => u.variants)]
      .flatMap((type) => type.fields)
      .filter(({ type }) => type.kind === "enum")
      .map(({ type }) => type.base),
  );

  const typeOf = ({ base, kind, list, optional }) => {
    if (kind === "scalar" && !SWIFT[base]) {
      throw new Error(`emit-swift: ${base} is not supported`);
    }
    const one = kind === "scalar" ? SWIFT[base] : base;
    return `${list ? `[${one}]` : one}${optional ? "?" : ""}`;
  };
  const readOne = ({ base, kind }) =>
    kind === "scalar" ? `input.${base}()` : `${base}(from: &input)`;
  const read = (type) => {
    const one = type.list
      ? `input.list { input in try ${readOne(type)} }`
      : readOne(type);
    return type.optional ? `try input.bool() ? ${one} : nil` : `try ${one}`;
  };
  const writeOne = ({ base, kind }, expr) =>
    kind === "scalar" ? `out.${base}(${expr})` : `${expr}.write(to: &out)`;
  const write = (type, expr, indent) => {
    if (type.optional) {
      return [
        `${indent}out.bool(${expr} != nil)`,
        `${indent}if let value = ${expr} {`,
        ...write({ ...type, optional: false }, "value", `${indent}    `),
        `${indent}}`,
      ];
    }
    if (type.list) {
      return [
        `${indent}out.u32(UInt32(${expr}.count))`,
        `${indent}for item in ${expr} { ${writeOne(type, "item")} }`,
      ];
    }
    return [`${indent}${writeOne(type, expr)}`];
  };

  const lines = [`// ${GENERATED_NOTICE}`, ""];
  for (const { name, doc, values } of model.enums) {
    if (!usedEnums.has(name)) continue;
    lines.push(
      `/// ${doc}`,
      `public enum ${name}: UInt8, Sendable {`,
      ...values.map(([value, code]) => `    case ${value} = ${code}`),
      "",
      "    init(from input: inout WireReader) throws {",
      "        guard let value = Self(rawValue: try input.u8()) else { throw WireError.invalidValue }",
      "        self = value",
      "    }",
      "",
      "    func write(to out: inout WireWriter) { out.u8(rawValue) }",
      "}",
      "",
    );
  }
  for (const { name, doc, fields, redact } of structs) {
    // A struct prints every field.
    if (redact.length > 0) throw new Error(`${name}: redact is not supported`);
    lines.push(
      `/// ${doc}`,
      `public struct ${name}: Equatable, Sendable {`,
      ...fields.map((f) => `    public var ${f.name}: ${typeOf(f.type)}`),
      "",
      `    public init(${fields
        .map(
          (f) =>
            `${f.name}: ${typeOf(f.type)}${f.type.optional ? " = nil" : ""}`,
        )
        .join(", ")}) {`,
      ...fields.map((f) => `        self.${f.name} = ${f.name}`),
      "    }",
    );
    if (decoded.has(name)) {
      lines.push(
        "",
        "    init(from input: inout WireReader) throws {",
        ...fields.map((f) => `        ${f.name} = ${read(f.type)}`),
        "    }",
      );
    }
    if (encoded.has(name)) {
      lines.push(
        "",
        "    func write(to out: inout WireWriter) {",
        ...fields.flatMap((f) => write(f.type, f.name, "        ")),
        "    }",
      );
    }
    lines.push("}", "");
  }
  for (const { name, doc, variants } of unions) {
    lines.push(`/// ${doc}`, `public enum ${name}: Equatable, Sendable {`);
    for (const { name: variant, doc: text, fields } of variants) {
      const params = fields.map((f) => `${f.name}: ${typeOf(f.type)}`);
      lines.push(
        `    /// ${text}`,
        `    case ${variant}${params.length > 0 ? `(${params.join(", ")})` : ""}`,
      );
    }
    if (decoded.has(name)) {
      lines.push(
        "",
        "    init(from input: inout WireReader) throws {",
        "        switch try input.u8() {",
      );
      for (const { name: variant, tag, fields } of variants) {
        const args = fields.map((f) => `${f.name}: ${read(f.type)}`);
        lines.push(
          `        case ${tag}: self = .${variant}${args.length > 0 ? `(${args.join(", ")})` : ""}`,
        );
      }
      lines.push(
        "        default: throw WireError.invalidValue",
        "        }",
        "    }",
      );
    }
    if (encoded.has(name)) {
      lines.push(
        "",
        "    func write(to out: inout WireWriter) {",
        "        switch self {",
      );
      for (const { name: variant, tag, fields } of variants) {
        const names = fields.map((f) => f.name).join(", ");
        lines.push(
          `        case ${names ? `let .${variant}(${names})` : `.${variant}`}:`,
          `            out.u8(${tag})`,
          ...fields.flatMap((f) => write(f.type, f.name, "            ")),
        );
      }
      lines.push("        }", "    }");
    }
    lines.push("}", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
