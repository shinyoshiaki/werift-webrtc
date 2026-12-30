// Reads and validates native/profile.json and native/schema.json, the single
// definition of the native ABI (docs/design/sans-io-followup-plan.md 8.3, 8.5 D3).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
export const nativeDir = path.join(repositoryRoot, "native");

/** u8x16: 16 bytes without a length prefix (TypeScript and Rust only). */
const SCALARS = new Set([
  ...["bool", "u8", "u16", "u32", "f64", "u8x16", "string", "bytes"],
]);
/** ABI types the generators know, of the ones scriptc accepts. */
export const PARAM_TYPES = new Set([
  "f64",
  "bool",
  "u8",
  "u32",
  "string",
  "bytes",
]);
export const RETURN_TYPES = new Set(["f64", "bool", "void", "string", "bytes"]);
const CALLBACK_PARAM_TYPES = new Set(["f64", "u32", "bytes"]);

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]*$/;
const C_IDENTIFIER = /^[a-z][a-z0-9_]*$/;

/**
 * @typedef {{ base: string, kind: "scalar" | "enum" | "struct", list: boolean, optional: boolean }} FieldType
 * @typedef {{ name: string, type: FieldType }} Field
 */

/** Parses a field type: `<base>`, `<base>[]`, `<base>?` or `<base>[]?`. */
export function parseType(text, enums, structs) {
  const match = /^([A-Za-z0-9]+)(\[\])?(\?)?$/.exec(text);
  if (!match) throw new Error(`invalid type ${JSON.stringify(text)}`);
  const [, base, list, optional] = match;
  let kind;
  if (SCALARS.has(base)) kind = "scalar";
  else if (enums[base]) kind = "enum";
  else if (structs[base]) kind = "struct";
  else throw new Error(`unknown type ${JSON.stringify(base)}`);
  return { base, kind, list: !!list, optional: !!optional };
}

/** Turns the parsed JSON of both files into the model the emitters take. */
export function createModel(profile, schema) {
  if (schema.format !== 1) throw new Error("schema.json: format must be 1");
  const enums = Object.entries(schema.enums).map(([name, def]) => {
    const values = Object.entries(def.values);
    const numbers = values.map(([, value]) => value);
    if (
      !IDENTIFIER.test(name) ||
      new Set(numbers).size !== numbers.length ||
      numbers.some((n) => !Number.isInteger(n) || n < 0 || n > 0xff)
    ) {
      throw new Error(`schema.json: enum ${name} needs distinct u8 values`);
    }
    return { name, doc: def.doc, values };
  });
  const fieldsOf = (owner, fields) => {
    const seen = new Set();
    return fields.map(([name, type]) => {
      if (!IDENTIFIER.test(name) || seen.has(name)) {
        throw new Error(
          `schema.json: ${owner}: invalid or repeated field ${name}`,
        );
      }
      seen.add(name);
      return { name, type: parseType(type, schema.enums, schema.structs) };
    });
  };
  const declared = new Set();
  const structs = Object.entries(schema.structs).map(([name, def]) => {
    const fields = fieldsOf(name, def.fields);
    for (const { type } of fields) {
      // Declaration order also rules out recursive types.
      if (type.kind === "struct" && !declared.has(type.base)) {
        throw new Error(
          `schema.json: ${name} uses ${type.base} before it is declared`,
        );
      }
    }
    declared.add(name);
    const redact = def.redact ?? [];
    if (redact.some((field) => !fields.some((f) => f.name === field))) {
      throw new Error(`schema.json: ${name}: redact names an unknown field`);
    }
    return { name, doc: def.doc, fields, redact };
  });
  const unions = Object.entries(schema.unions).map(([name, def]) => {
    const variants = Object.entries(def.variants).map(([variant, body]) => ({
      name: variant,
      tag: body.tag,
      doc: body.doc,
      fields: fieldsOf(`${name}.${variant}`, body.fields),
    }));
    const tags = variants.map((variant) => variant.tag);
    if (
      new Set(tags).size !== tags.length ||
      tags.some((tag) => !Number.isInteger(tag) || tag < 1 || tag > 0xff)
    ) {
      throw new Error(
        `schema.json: union ${name} needs distinct tags in 1..255`,
      );
    }
    return { name, doc: def.doc, variants };
  });
  const roots = new Set([...structs, ...unions].map((type) => type.name));
  for (const [language, directions] of Object.entries(schema.emit)) {
    for (const name of [...directions.encode, ...directions.decode]) {
      if (!roots.has(name)) {
        throw new Error(
          `schema.json: emit.${language} names unknown type ${name}`,
        );
      }
    }
  }

  const symbols = new Set();
  const params = (owner, list, allowed) =>
    list.map(([name, type]) => {
      if (!C_IDENTIFIER.test(name) || !allowed.has(type)) {
        throw new Error(
          `profile.json: ${owner}: unsupported parameter ${name}: ${type}`,
        );
      }
      return { name, type };
    });
  const exports = profile.exports.map((entry) => {
    if (!entry.symbol.startsWith(profile.prefix) || symbols.has(entry.symbol)) {
      throw new Error(
        `profile.json: invalid or repeated symbol ${entry.symbol}`,
      );
    }
    symbols.add(entry.symbol);
    if (!RETURN_TYPES.has(entry.returns)) {
      throw new Error(
        `profile.json: ${entry.symbol}: unsupported return ${entry.returns}`,
      );
    }
    return {
      ...entry,
      params: params(entry.symbol, entry.params, PARAM_TYPES),
    };
  });
  const optionalSlices = new Map(
    Object.entries(profile.optional_slices ?? {}).map(
      ([name, { symbols: prefix, doc }]) => {
        if (!exports.some(({ symbol }) => symbol.startsWith(prefix))) {
          throw new Error(
            `profile.json: optional slice ${name}: no symbol starts with ${prefix}`,
          );
        }
        return [name, { prefix, doc }];
      },
    ),
  );
  const callbacks = (profile.callbacks ?? []).map((entry) => ({
    ...entry,
    params: params(entry.name, entry.params, CALLBACK_PARAM_TYPES),
  }));
  return {
    name: profile.name,
    prefix: profile.prefix,
    exports,
    optionalSlices,
    callbacks,
    enums,
    structs,
    unions,
    emit: schema.emit,
    hash: hashOf(profile, schema),
  };
}

/** Hash of the ABI. Formatting of the files and `doc` texts do not change it. */
export function hashOf(profile, schema) {
  const withoutDocs = JSON.stringify([profile, schema], (key, value) =>
    key === "doc" ? undefined : value,
  );
  return createHash("sha256").update(withoutDocs).digest("hex").slice(0, 16);
}

const readJson = (name) =>
  JSON.parse(readFileSync(path.join(nativeDir, name), "utf8"));

export const loadModel = () =>
  createModel(readJson("profile.json"), readJson("schema.json"));

export const pascal = (name) => name[0].toUpperCase() + name.slice(1);
export const snake = (name) =>
  name.replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase());

export const GENERATED_NOTICE =
  "Generated by tools/native/generate.mjs from native/profile.json and native/schema.json. Do not edit.";

/** Structs reachable from `names` (structs or unions), in declaration order. */
export function reachableStructs(model, names) {
  const wanted = new Set();
  const visit = (name) => {
    const struct = model.structs.find((s) => s.name === name);
    const union = model.unions.find((u) => u.name === name);
    if (struct) {
      if (wanted.has(name)) return;
      wanted.add(name);
    }
    const fields = struct
      ? struct.fields
      : union.variants.flatMap((variant) => variant.fields);
    for (const { type } of fields) if (type.kind === "struct") visit(type.base);
  };
  names.forEach(visit);
  return model.structs.filter((struct) => wanted.has(struct.name));
}

/** Names of the enums in the fields of `names` and of what they reach. */
export function reachableEnums(model, names) {
  const fields = [
    ...reachableStructs(model, names).flatMap((struct) => struct.fields),
    ...model.unions
      .filter((union) => names.includes(union.name))
      .flatMap((union) => union.variants.flatMap((v) => v.fields)),
  ];
  return new Set(
    fields.filter((f) => f.type.kind === "enum").map((f) => f.type.base),
  );
}
