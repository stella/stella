import { panic } from "better-result";
import type * as v from "valibot";

import type { FileDelivery } from "@/api/lib/file-delivery/delivery";

/**
 * The keys a FileDelivery carries to name the file it hands over. An object
 * that declares two of them describes a file, whatever else it holds.
 */
const FILE_KEYS = [
  "contentType",
  "sizeBytes",
  "sha256",
  "downloadUrl",
  "expiresAt",
] as const satisfies readonly (keyof FileDelivery)[];

const FILE_KEY_SET: ReadonlySet<string> = new Set(FILE_KEYS);

/** A link to a file's bytes, or the bytes themselves, each enough alone. */
const DOWNLOAD_LINK = /(?:download|presigned)_?url$/iu;
const INLINE_BYTES = /base64$/iu;

/** The keys of one object that make it a file, or none when it is not one. */
const fileKeysOf = (keys: readonly string[]): string[] => {
  const sharesFileKeys =
    keys.filter((key) => FILE_KEY_SET.has(key)).length >= 2;
  return keys.filter(
    (key) =>
      DOWNLOAD_LINK.test(key) ||
      INLINE_BYTES.test(key) ||
      (sharesFileKeys && FILE_KEY_SET.has(key)),
  );
};

/** Schemas that hold no other schema. */
const LEAF_TYPES: ReadonlySet<string> = new Set([
  "any",
  "bigint",
  "blob",
  "boolean",
  "custom",
  "date",
  "enum",
  "file",
  "function",
  "instance",
  "literal",
  "nan",
  "never",
  "null",
  "number",
  "picklist",
  "promise",
  "string",
  "symbol",
  "undefined",
  "unknown",
  "void",
]);

const OBJECT_TYPES: ReadonlySet<string> = new Set([
  "loose_object",
  "object",
  "object_with_rest",
  "strict_object",
]);

const WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "exact_optional",
  "non_nullable",
  "non_nullish",
  "non_optional",
  "nullable",
  "nullish",
  "optional",
  "undefinedable",
]);

const TUPLE_TYPES: ReadonlySet<string> = new Set([
  "loose_tuple",
  "strict_tuple",
  "tuple",
  "tuple_with_rest",
]);

const BRANCH_TYPES: ReadonlySet<string> = new Set([
  "intersect",
  "union",
  "variant",
]);

type AnySchema = v.GenericSchema & {
  entries?: Record<string, v.GenericSchema>;
  rest?: v.GenericSchema;
  item?: v.GenericSchema;
  items?: readonly v.GenericSchema[];
  options?: readonly v.GenericSchema[];
  wrapped?: v.GenericSchema;
  key?: v.GenericSchema;
  value?: v.GenericSchema;
  getter?: (input: unknown) => v.GenericSchema;
  pipe?: readonly { kind: string }[];
};

const isSchema = (item: { kind: string }): item is v.GenericSchema =>
  item.kind === "schema";

/** An object schema's entries, which every object kind carries. */
const entriesOf = (schema: AnySchema): Record<string, v.GenericSchema> =>
  schema.entries ??
  panic(`A ${schema.type} schema carries no entries; read it by its kind`);

/** A union, variant or intersection's options, which each of them carries. */
const optionsOf = (schema: AnySchema): readonly v.GenericSchema[] =>
  schema.options ??
  panic(`A ${schema.type} schema carries no options; read it by its kind`);

/**
 * Every schema one schema holds: its parts, and the schemas a pipe runs after
 * its first. The first is the schema itself, whose parts it already carries.
 */
const childrenOf = (
  schema: AnySchema,
): readonly (readonly [string, v.GenericSchema])[] => {
  const parts = partsOf(schema);
  if (schema.pipe === undefined) {
    return parts;
  }
  return [
    ...parts,
    ...schema.pipe
      .slice(1)
      .filter(isSchema)
      .map((piped) => ["", piped] as const),
  ];
};

/** The keys an object, or an intersection of objects, declares. */
const declaredKeys = (schema: AnySchema): readonly string[] => {
  if (OBJECT_TYPES.has(schema.type)) {
    return Object.keys(entriesOf(schema));
  }
  return schema.type === "intersect"
    ? optionsOf(schema).flatMap((option: AnySchema) => declaredKeys(option))
    : [];
};

/** The schema an intersection or an object holds each declared key in. */
const entryOf = (schema: AnySchema, key: string): unknown => {
  if (OBJECT_TYPES.has(schema.type)) {
    return entriesOf(schema)[key];
  }
  return schema.type === "intersect"
    ? optionsOf(schema)
        .map((option: AnySchema) => entryOf(option, key))
        .find((entry) => entry !== undefined)
    : undefined;
};

/** The schemas one schema holds by its kind, each with the path step to it. */
const partsOf = (
  schema: AnySchema,
): readonly (readonly [string, v.GenericSchema])[] => {
  const { type } = schema;
  if (LEAF_TYPES.has(type)) {
    return [];
  }
  if (OBJECT_TYPES.has(type)) {
    return [
      ...Object.entries(entriesOf(schema)).map(
        ([key, entry]) => [`.${key}`, entry] as const,
      ),
      ...(schema.rest === undefined ? [] : [[".*", schema.rest] as const]),
    ];
  }
  if (WRAPPER_TYPES.has(type) && schema.wrapped !== undefined) {
    return [["", schema.wrapped]];
  }
  if (type === "array" && schema.item !== undefined) {
    return [["[]", schema.item]];
  }
  if (TUPLE_TYPES.has(type) && schema.items !== undefined) {
    return [
      ...schema.items.map((item) => ["[]", item] as const),
      ...(schema.rest === undefined ? [] : [["[]", schema.rest] as const]),
    ];
  }
  if (BRANCH_TYPES.has(type) && schema.options !== undefined) {
    return schema.options.map((option) => ["", option] as const);
  }
  if ((type === "record" || type === "map") && schema.value !== undefined) {
    return [
      ...(schema.key === undefined ? [] : [["{key}", schema.key] as const]),
      ["{}", schema.value],
    ];
  }
  if (type === "set" && schema.value !== undefined) {
    return [["[]", schema.value]];
  }
  if (type === "lazy" && schema.getter !== undefined) {
    return [["", schema.getter(undefined)]];
  }
  return panic(
    `The file delivery census cannot read a ${type} schema; teach partsOf where it keeps its parts`,
  );
};

export type FileDeliveryIdentity = {
  /** The one schema every returned file is. */
  delivery: v.GenericSchema;
  /**
   * Schemas, and entries spread into an object, that describe a file in an
   * earlier shape for one release. Each is deleted with its alias row.
   */
  legacy: ReadonlySet<unknown>;
};

/**
 * The places in an output schema that describe a file without being the
 * shared delivery schema itself, as `path (keys)`. An object counts as a file
 * when it links to a file's bytes, inlines them, or carries two of
 * FileDelivery's own keys. Union branches share their path; array items add
 * `[]`.
 */
export const adHocFileDeliveries = (
  root: v.GenericSchema,
  { delivery, legacy }: FileDeliveryIdentity,
  rootPath = "",
): string[] => {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const walk = (schema: AnySchema, path: string): void => {
    if (schema === delivery || legacy.has(schema) || seen.has(schema)) {
      return;
    }
    seen.add(schema);
    // An intersection is read whole only where no object of it is a file
    // alone; each such object is reported at its own visit.
    const readWhole =
      schema.type !== "intersect" ||
      optionsOf(schema).every(
        (option: AnySchema) => fileKeysOf(declaredKeys(option)).length === 0,
      );
    const own = (readWhole ? fileKeysOf(declaredKeys(schema)) : []).filter(
      (key) => !legacy.has(entryOf(schema, key)),
    );
    if (own.length > 0) {
      found.push(`${path === "" ? "(payload)" : path} (${own.join(", ")})`);
    }
    for (const [step, child] of childrenOf(schema)) {
      walk(child, `${path}${step}`);
    }
  };
  walk(root, rootPath);
  return found;
};
