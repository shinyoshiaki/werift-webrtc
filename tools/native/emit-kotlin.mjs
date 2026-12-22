// native/kotlin/src/main/kotlin/werift/generated/Schema.kt: classes for the
// batches a data session takes and returns, on top of the hand-written Wire.kt.

import { GENERATED_NOTICE, pascal, reachableStructs } from "./schema.mjs";

const KOTLIN = {
  bool: "Boolean",
  u8: "Int",
  u16: "Int",
  u32: "Long",
  f64: "Double",
  string: "String",
  bytes: "ByteBuffer",
};

const constant = (name) => name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();

export function emitKotlin(model) {
  const { encode, decode } = model.emit.kotlin;
  const encoded = new Set(encode);
  const decoded = new Set(decode);
  for (const s of reachableStructs(model, encode)) encoded.add(s.name);
  for (const s of reachableStructs(model, decode)) decoded.add(s.name);
  const structs = reachableStructs(model, [...encode, ...decode]);
  const unions = model.unions.filter(
    ({ name }) => encoded.has(name) || decoded.has(name),
  );
  const fieldsOf = (name) =>
    model.structs.find((s) => s.name === name)?.fields ??
    model.unions
      .find((u) => u.name === name)
      .variants.flatMap((variant) => variant.fields);
  /** Enums named by a field of the given structs and unions. */
  const enumsOf = (names) =>
    new Set(
      [...names]
        .flatMap(fieldsOf)
        .filter(({ type }) => type.kind === "enum")
        .map(({ type }) => type.base),
    );
  const encodedEnums = enumsOf(encoded);
  const decodedEnums = enumsOf(decoded);

  const typeOf = ({ base, kind, list, optional }) => {
    if (kind === "scalar" && !KOTLIN[base]) {
      throw new Error(`emit-kotlin: ${base} is not supported`);
    }
    const one = kind === "scalar" ? KOTLIN[base] : base;
    return `${list ? `List<${one}>` : one}${optional ? "?" : ""}`;
  };
  const readOne = ({ base, kind }) =>
    kind === "scalar" ? `input.${base}()` : `${base}.read(input)`;
  const read = (type) => {
    const one = type.list ? `input.list { ${readOne(type)} }` : readOne(type);
    return type.optional ? `if (input.bool()) ${one} else null` : one;
  };
  const writeOne = ({ base, kind }, expr) =>
    kind === "scalar" ? `out.${base}(${expr})` : `${expr}.write(out)`;
  const write = (type, expr) => {
    if (type.optional) {
      const value = write({ ...type, optional: false }, "it");
      return `out.bool(${expr} != null); ${expr}?.let { ${value} }`;
    }
    return type.list
      ? `out.list(${expr}) { ${writeOne(type, "it")} }`
      : writeOne(type, expr);
  };
  const params = (fields) =>
    fields.map((f) => `val ${f.name}: ${typeOf(f.type)}`).join(", ");
  const args = (fields) => fields.map((f) => read(f.type)).join(", ");

  const lines = [
    `// ${GENERATED_NOTICE}`,
    "",
    "package werift",
    "",
    "import java.nio.ByteBuffer",
    "",
  ];
  for (const { name, doc, values } of model.enums) {
    if (!encodedEnums.has(name) && !decodedEnums.has(name)) continue;
    lines.push(
      `/** ${doc} */`,
      `enum class ${name}(internal val code: Int) {`,
      ...values.map(([value, code]) => `    ${constant(value)}(${code}),`),
      "    ;",
      "",
    );
    if (encodedEnums.has(name)) {
      lines.push("    internal fun write(out: ByteBuffer) = out.u8(code)", "");
    }
    if (decodedEnums.has(name)) {
      lines.push(
        "    internal companion object {",
        `        fun read(input: ByteBuffer): ${name} =`,
        "            when (val code = input.u8()) {",
        ...values.map(
          ([value, code]) => `                ${code} -> ${constant(value)}`,
        ),
        `                else -> throw WireException("invalid ${name} $code")`,
        "            }",
        "    }",
      );
    }
    lines.push("}", "");
  }
  for (const { name, doc, fields, redact } of structs) {
    // A data class prints every field.
    if (redact.length > 0) throw new Error(`${name}: redact is not supported`);
    lines.push(`/** ${doc} */`, `data class ${name}(${params(fields)}) {`);
    if (encoded.has(name)) {
      lines.push(
        "    internal fun write(out: ByteBuffer) {",
        ...fields.map((f) => `        ${write(f.type, f.name)}`),
        "    }",
        "",
      );
    }
    if (decoded.has(name)) {
      lines.push(
        "    internal companion object {",
        `        fun read(input: ByteBuffer) = ${name}(${args(fields)})`,
        "    }",
      );
    }
    lines.push("}", "");
  }
  for (const { name, doc, variants } of unions) {
    lines.push(`/** ${doc} */`, `sealed interface ${name} {`);
    if (encoded.has(name)) {
      lines.push(
        "    /** Appends the encoding at the position of [out] (big-endian). */",
        "    fun write(out: ByteBuffer)",
        "",
      );
    }
    for (const { name: variant, tag, doc: text, fields } of variants) {
      lines.push(`    /** ${text} */`);
      const head = `    data class ${pascal(variant)}(${params(fields)}) : ${name}`;
      if (!encoded.has(name)) {
        lines.push(head, "");
        continue;
      }
      lines.push(
        `${head} {`,
        "        override fun write(out: ByteBuffer) {",
        `            out.u8(${tag})`,
        ...fields.map((f) => `            ${write(f.type, f.name)}`),
        "        }",
        "    }",
        "",
      );
    }
    if (decoded.has(name)) {
      lines.push(
        "    companion object {",
        "        /** Reads one encoding, or null at the end of the batch. `ByteBuffer` fields are views of [input]. */",
        `        fun read(input: ByteBuffer): ${name}? {`,
        "            if (!input.hasRemaining()) return null",
        "            return when (val tag = input.u8()) {",
        ...variants.map(
          (v) =>
            `                ${v.tag} -> ${pascal(v.name)}(${args(v.fields)})`,
        ),
        `                else -> throw WireException("invalid ${name} tag $tag")`,
        "            }",
        "        }",
        "    }",
      );
    }
    if (lines.at(-1) === "") lines.pop();
    lines.push("}", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
