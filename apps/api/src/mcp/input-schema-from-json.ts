import { panic } from "better-result";
import * as v from "valibot";

import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

type JsonNode = Record<string, unknown>;

/** The keywords each type may carry here, besides `type` and `description`. */
const TYPE_KEYWORDS = {
  array: ["items", "maxItems", "minItems"],
  boolean: [],
  integer: ["maximum", "minimum"],
  null: [],
  object: ["additionalProperties", "properties", "required"],
  string: ["enum", "pattern"],
} as const satisfies Record<string, readonly string[]>;

type NodeType = keyof typeof TYPE_KEYWORDS;

const isNodeType = (type: unknown): type is NodeType =>
  typeof type === "string" && Object.hasOwn(TYPE_KEYWORDS, type);

const requireKeywords = (node: JsonNode, allowed: readonly string[]) => {
  const unread = Object.keys(node).filter(
    (key) => key !== "description" && !allowed.includes(key),
  );
  if (unread.length > 0) {
    panic(`A tool's input schema has unread keywords: ${unread.join(", ")}`);
  }
};

const nodeOf = (value: unknown): JsonNode =>
  isRecord(value) ? value : panic("A tool's input schema has a part missing");

/** `schema`, with `bound` where the node states one. */
const bounded = <TInput>(
  schema: v.GenericSchema<TInput>,
  limit: unknown,
  bound: (value: number) => v.GenericValidation<TInput>,
): v.GenericSchema<TInput> =>
  typeof limit === "number" ? v.pipe(schema, bound(limit)) : schema;

const stringsOf = (value: unknown): string[] =>
  v.parse(v.optional(v.array(v.string()), []), value);

const objectSchema = (node: JsonNode) => {
  if (node["additionalProperties"] !== false) {
    return panic("A tool's input object must refuse unknown properties");
  }
  const required = stringsOf(node["required"]);
  return v.strictObject(
    Object.fromEntries(
      Object.entries(nodeOf(node["properties"])).map(([key, property]) => {
        const schema = inputSchemaFromJson(nodeOf(property));
        return [key, required.includes(key) ? schema : v.optional(schema)];
      }),
    ),
  );
};

const stringSchema = (node: JsonNode) => {
  if (node["enum"] !== undefined) {
    return v.picklist(stringsOf(node["enum"]));
  }
  const pattern = node["pattern"];
  return typeof pattern === "string"
    ? v.pipe(v.string(), v.regex(new RegExp(pattern, "u")))
    : v.string();
};

const arraySchema = (node: JsonNode) => {
  const items: v.GenericSchema<unknown[]> = v.array(
    inputSchemaFromJson(nodeOf(node["items"])),
  );
  const atLeast = bounded(items, node["minItems"], (min) => v.minLength(min));
  return bounded(atLeast, node["maxItems"], (max) => v.maxLength(max));
};

const integerSchema = (node: JsonNode) => {
  const integer: v.GenericSchema<number> = v.pipe(v.number(), v.integer());
  const atLeast = bounded(integer, node["minimum"], (min) => v.minValue(min));
  return bounded(atLeast, node["maximum"], (max) => v.maxValue(max));
};

const typedSchema = (nodeType: NodeType, node: JsonNode): v.GenericSchema => {
  switch (nodeType) {
    case "array":
      return arraySchema(node);
    case "boolean":
      return v.boolean();
    case "integer":
      return integerSchema(node);
    case "null":
      return v.null();
    case "object":
      return objectSchema(node);
    case "string":
      return stringSchema(node);
    default:
      nodeType satisfies never;
      return panic("Unhandled schema type");
  }
};

/**
 * The parser of a tool whose operations another package describes as JSON
 * Schema: what the tool advertises is derived from this parser again, so it
 * refuses exactly what its schema refuses. Panics on a keyword it does not
 * read, rather than accept what that keyword rules out.
 */
export const inputSchemaFromJson = (node: JsonNode): v.GenericSchema => {
  const description = node["description"];
  const { anyOf, type } = node;
  let schema: v.GenericSchema;
  if (isUnknownArray(anyOf)) {
    requireKeywords(node, ["anyOf"]);
    schema = v.union(
      anyOf.map((branch) => inputSchemaFromJson(nodeOf(branch))),
    );
  } else if (isNodeType(type)) {
    requireKeywords(node, ["type", ...TYPE_KEYWORDS[type]]);
    schema = typedSchema(type, node);
  } else {
    return panic("A tool's input schema has a part of no known type");
  }
  return typeof description === "string"
    ? v.pipe(schema, v.description(description))
    : schema;
};
