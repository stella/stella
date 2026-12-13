import type { GenericSchema } from "valibot";

import { HttpStatusResponse } from "@/api/http/status";
import { toRouteJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { truncateTextBytes } from "@/api/lib/search/response-text-bounds";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/**
 * Whether a value can be a branch's: a fixed value names it by `const`, and a
 * discriminator drawn from a picklist by `enum`, so a variant whose first
 * branch lists several states is not chosen for every object.
 */
const matchesFixedValue = (
  value: unknown,
  schema: Record<string, unknown>,
): boolean => {
  if ("const" in schema) {
    return value === schema["const"];
  }
  const values = schema["enum"];
  return !isUnknownArray(values) || values.includes(value);
};

const matchesBranch = (
  value: unknown,
  schema: Record<string, unknown>,
): boolean => {
  if ("const" in schema || "enum" in schema) {
    return matchesFixedValue(value, schema);
  }
  if (schema["type"] === "null") {
    return value === null;
  }
  if (schema["type"] === "string") {
    return typeof value === "string";
  }
  if (schema["type"] === "object") {
    if (!isRecord(value)) {
      return false;
    }
    const properties = schema["properties"];
    if (!isRecord(properties)) {
      return true;
    }
    const required = schema["required"];
    return Object.entries(properties).every(
      ([key, property]) =>
        !isRecord(property) ||
        // An optional property left out rules no branch out.
        (value[key] === undefined &&
          !(isUnknownArray(required) && required.includes(key))) ||
        matchesFixedValue(value[key], property),
    );
  }
  return true;
};

const project = (value: unknown, schema: unknown): unknown => {
  if (!isRecord(schema)) {
    return value;
  }
  const branches = schema["anyOf"] ?? schema["oneOf"];
  if (isUnknownArray(branches)) {
    const branch = branches.find(
      (candidate) => isRecord(candidate) && matchesBranch(value, candidate),
    );
    return project(value, branch);
  }
  const cap = schema["x-maxUtf8Bytes"];
  if (typeof value === "string" && typeof cap === "number") {
    return truncateTextBytes(value, cap);
  }
  if (Array.isArray(value)) {
    // A tuple renders its positions as an `items` list and the rest as
    // `additionalItems`; a plain list renders one `items` schema.
    const items = schema["items"];
    for (const [index, item] of value.entries()) {
      value[index] = project(
        item,
        isUnknownArray(items)
          ? (items[index] ?? schema["additionalItems"])
          : items,
      );
    }
    return value;
  }
  const properties = schema["properties"];
  if (isRecord(value) && isRecord(properties)) {
    for (const [key, property] of Object.entries(properties)) {
      if (key in value) {
        value[key] = project(value[key], property);
      }
    }
  }
  return value;
};

/**
 * The wire copy of a value: arrays and properties lose `readonly`. Status
 * responses and `Response` objects pass through unchanged, as they do below,
 * and so do primitives, including branded ones such as `SafeId`.
 */
type DeepMutable<T> =
  T extends HttpStatusResponse<infer _Code, infer _Body>
    ? T
    : T extends Response | string | number | boolean | bigint | null | undefined
      ? T
      : // Mapped over the array type itself, so a tuple stays a tuple.
        T extends readonly unknown[]
        ? { -readonly [Key in keyof T]: DeepMutable<T[Key]> }
        : T extends object
          ? { -readonly [Key in keyof T]: DeepMutable<T[Key]> }
          : T;

/** Response schemas are module-level values; each renders once. */
const renderedSchemas = new WeakMap<GenericSchema, unknown>();

const renderedSchema = (schema: GenericSchema): unknown => {
  let rendered = renderedSchemas.get(schema);
  if (rendered === undefined) {
    rendered = toRouteJsonSchema(schema);
    renderedSchemas.set(schema, rendered);
  }
  return rendered;
};

/** Bound display text from the declared response contract, preserving stored data and cursors. */
export const projectResponseText = <T>(
  response: T,
  schema: GenericSchema,
): DeepMutable<T> => {
  const projected =
    response instanceof HttpStatusResponse || response instanceof Response
      ? response
      : project(structuredClone(response), renderedSchema(schema));
  // SAFETY: a status response or Response passes through and DeepMutable maps
  // its type to itself; every other value is a fresh structuredClone deep copy
  // owned by this call, so dropping readonly cannot alias the caller's data.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reviewed: fresh deep copy, see SAFETY
  return projected as DeepMutable<T>;
};
