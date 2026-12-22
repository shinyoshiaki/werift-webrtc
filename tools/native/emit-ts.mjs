// native/generated/schema.mts: encoders / decoders the product facade uses.
// Written in the TypeScript subset scriptc --lib compiles (no generators, spreads, ...).

import { GENERATED_NOTICE, pascal, reachableStructs } from "./schema.mjs";

const TS = {
  bool: "boolean",
  u8: "number",
  u16: "number",
  u32: "number",
  f64: "number",
  u8x16: "Buffer",
  string: "string",
  bytes: "Buffer",
};

const typeOf = ({ base, kind, list }) => {
  const one = kind === "scalar" ? TS[base] : kind === "enum" ? "number" : base;
  return list ? `${one}[]` : one;
};

const SIZE = { bool: 1, u8: 1, u16: 2, u32: 4, f64: 8, u8x16: 16 };
const WRITE = {
  u16: "writeUInt16BE",
  u32: "writeUInt32BE",
  f64: "writeDoubleBE",
};

/** Encoder of a union variant, or of a whole struct (no tag). */
function emitEncoder(model, name, { tag, doc, fields }) {
  const pre = [];
  const sizes = tag === undefined ? [] : ["1"];
  const body = [];
  const visit = (expr, local, type) => {
    if (type.optional || type.list) {
      throw new Error(
        `emit-ts: ${name}: optional and list fields are not supported in TypeScript encoders`,
      );
    }
    if (type.kind === "struct") {
      for (const field of model.structs.find((s) => s.name === type.base)
        .fields) {
        visit(
          `${expr}.${field.name}`,
          `${local}${pascal(field.name)}`,
          field.type,
        );
      }
      return;
    }
    const base = type.kind === "enum" ? "u8" : type.base;
    if (base === "string" || base === "bytes") {
      let value = expr;
      if (base === "string") {
        value = `${local}Bytes`;
        pre.push(`  const ${value} = Buffer.from(${expr}, "utf8");`);
      }
      sizes.push(`4 + ${value}.length`);
      body.push(
        `  out.writeUInt32BE(${value}.length, at);`,
        "  at += 4;",
        `  ${value}.copy(out, at);`,
        `  at += ${value}.length;`,
      );
      return;
    }
    sizes.push(String(SIZE[base]));
    if (base === "bool") body.push(`  out[at] = ${expr} ? 1 : 0;`);
    else if (base === "u8") body.push(`  out[at] = ${expr};`);
    else if (base === "u8x16") body.push(`  ${expr}.copy(out, at, 0, 16);`);
    else body.push(`  out.${WRITE[base]}(${expr}, at);`);
    body.push(`  at += ${SIZE[base]};`);
  };
  for (const field of fields) visit(field.name, field.name, field.type);
  // The last advance has no reader.
  body.pop();
  const params = fields.map((f) => `  ${f.name}: ${typeOf(f.type)},`);
  return [
    `/** ${doc} */`,
    `export function encode${name}(`,
    ...params,
    "): Buffer {",
    ...pre,
    `  const out = Buffer.alloc(${sizes.join(" + ")});`,
    ...(tag === undefined ? [] : [`  out[0] = ${tag};`]),
    ...(body.length > 0 ? [`  let at = ${tag === undefined ? 0 : 1};`] : []),
    ...body,
    "  return out;",
    "}",
    "",
  ];
}

const READER = `/** Bounds-checked reader of the encoding (integers big-endian, u32 length prefixes). */
class Reader {
  private readonly buf: Buffer;
  private at = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  private take(size: number): number {
    const start = this.at;
    if (start + size > this.buf.length) throw new Error("truncated input");
    this.at = start + size;
    return start;
  }

  u8(): number {
    return this.buf.readUInt8(this.take(1));
  }

  bool(): boolean {
    const value = this.u8();
    if (value > 1) throw new Error("invalid bool");
    return value === 1;
  }

  u16(): number {
    return this.buf.readUInt16BE(this.take(2));
  }

  u32(): number {
    return this.buf.readUInt32BE(this.take(4));
  }

  f64(): number {
    return this.buf.readDoubleBE(this.take(8));
  }

  bytes(): Buffer {
    const length = this.u32();
    const start = this.take(length);
    return this.buf.subarray(start, start + length);
  }

  string(): string {
    return this.bytes().toString("utf8");
  }

  end(): void {
    if (this.at !== this.buf.length) throw new Error("trailing input");
  }
}
`;

function emitStructReader(struct) {
  const lines = [`function read${struct.name}(r: Reader): ${struct.name} {`];
  const names = [];
  for (const { name, type } of struct.fields) {
    const one =
      type.kind === "struct"
        ? `read${type.base}(r)`
        : `r.${type.kind === "enum" ? "u8" : type.base}()`;
    names.push(name);
    if (type.list) {
      const declared = typeOf(type);
      const read = (indent) => [
        `${indent}const count = r.u32();`,
        `${indent}for (let i = 0; i < count; i++) items.push(${one});`,
      ];
      if (type.optional) {
        lines.push(
          `  let ${name}: ${declared} | undefined;`,
          "  if (r.bool()) {",
          `    const items: ${declared} = [];`,
          ...read("    "),
          `    ${name} = items;`,
          "  }",
        );
      } else {
        lines.push(
          `  const ${name}: ${declared} = [];`,
          `  const ${name}Count = r.u32();`,
          `  for (let i = 0; i < ${name}Count; i++) ${name}.push(${one});`,
        );
      }
    } else if (type.optional) {
      lines.push(`  const ${name} = r.bool() ? ${one} : undefined;`);
    } else {
      lines.push(`  const ${name} = ${one};`);
    }
  }
  lines.push(`  return { ${names.join(", ")} };`, "}", "");
  return lines;
}

export function emitTs(model) {
  const { encode, decode } = model.emit.ts;
  const lines = [
    `// ${GENERATED_NOTICE}`,
    "",
    "/** Hash of the ABI definition; the host compares it at startup. */",
    `export const NATIVE_SCHEMA_HASH = "${model.hash}";`,
    "",
  ];
  for (const { name, doc, values } of model.enums) {
    lines.push(`/** ${doc} */`, `export const ${name} = {`);
    for (const [value, number] of values) lines.push(`  ${value}: ${number},`);
    lines.push("} as const;", "");
  }
  for (const struct of reachableStructs(model, [...encode, ...decode])) {
    lines.push(`/** ${struct.doc} */`, `export interface ${struct.name} {`);
    for (const { name, type } of struct.fields) {
      lines.push(
        `  ${name}: ${typeOf(type)}${type.optional ? " | undefined" : ""};`,
      );
    }
    lines.push("}", "");
  }
  for (const name of encode) {
    const union = model.unions.find((u) => u.name === name);
    if (!union) {
      const struct = model.structs.find((s) => s.name === name);
      lines.push(...emitEncoder(model, name, struct));
      continue;
    }
    for (const variant of union.variants) {
      lines.push(
        ...emitEncoder(model, `${name}${pascal(variant.name)}`, variant),
      );
    }
  }
  if (decode.length > 0) {
    lines.push(READER);
    for (const struct of reachableStructs(model, decode)) {
      lines.push(...emitStructReader(struct));
    }
    for (const name of decode) {
      if (!model.structs.some((s) => s.name === name)) {
        throw new Error(`emit-ts: cannot decode ${name} (not a struct)`);
      }
      lines.push(
        `export function decode${name}(buf: Buffer): ${name} {`,
        "  const r = new Reader(buf);",
        `  const value = read${name}(r);`,
        "  r.end();",
        "  return value;",
        "}",
        "",
      );
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
