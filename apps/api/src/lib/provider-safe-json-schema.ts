import { panic } from "better-result";

import { arrayOrEmpty } from "@/api/lib/array";

/**
 * Provider-safe JSON Schema projection.
 *
 * Chat tool JSON Schemas are handed to model providers verbatim by the
 * TanStack AI adapters (the Gemini adapter does zero sanitization). Google
 * Gemini's `function_declarations[].parameters` only accepts an OpenAPI-3.0
 * subset and rejects the whole request at JSON->proto parse time (HTTP 400
 * `Unknown name "propertyNames"`) when a tool schema carries an unsupported
 * keyword. One bad tool poisons every chat send.
 *
 * This module projects a JSON Schema into a portable subset with an
 * allowlist (not a blocklist, so new/unknown keywords fail closed). A few
 * semantics-preserving lowerings run first so common shapes survive
 * (`const` -> `enum`, `oneOf` -> `anyOf`, nullable type arrays -> `nullable`).
 * Everything outside the allowlist is dropped and recorded with a dotted path
 * so logs are actionable.
 *
 * Keep this module to plain helpers: it operates on plain JSON objects and is
 * imported by both the first-party valibot funnel and the external-MCP
 * normalization seam.
 */

/**
 * Keywords Gemini's proto parser accepts inside `parameters`. Exported so the
 * registry CI guard asserts against the same single source of truth.
 *
 * `additionalProperties` is empirically accepted; `propertyNames` is not.
 */
export const PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS = [
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "properties",
  "required",
  "items",
  "anyOf",
  "default",
  "minimum",
  "maximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "additionalProperties",
  "example",
] as const;

type ProviderSafeJsonSchemaKeyword =
  (typeof PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS)[number];

/**
 * Allowlisted keywords dropped under `valueConstraintStrategy: "omit"`; the
 * source Standard Schema still enforces them locally. Every allowlisted
 * keyword has an explicit disposition, so adding one cannot silently choose a
 * projection policy.
 */
const JSON_SCHEMA_KEYWORD_OMISSION_POLICY = {
  type: "preserve",
  format: "preserve",
  title: "preserve",
  description: "preserve",
  nullable: "preserve",
  enum: "preserve",
  properties: "preserve",
  required: "preserve",
  items: "preserve",
  anyOf: "preserve",
  default: "preserve",
  minimum: "omit",
  maximum: "omit",
  minItems: "omit",
  maxItems: "omit",
  minLength: "omit",
  maxLength: "omit",
  pattern: "preserve",
  additionalProperties: "preserve",
  example: "preserve",
} as const satisfies Record<ProviderSafeJsonSchemaKeyword, "omit" | "preserve">;

type ValueConstraintJsonSchemaKeyword = {
  [
    TKeyword in ProviderSafeJsonSchemaKeyword
  ]: (typeof JSON_SCHEMA_KEYWORD_OMISSION_POLICY)[TKeyword] extends "omit"
    ? TKeyword
    : never;
}[ProviderSafeJsonSchemaKeyword];

const isValueConstraintJsonSchemaKeyword = (
  keyword: ProviderSafeJsonSchemaKeyword,
): keyword is ValueConstraintJsonSchemaKeyword =>
  JSON_SCHEMA_KEYWORD_OMISSION_POLICY[keyword] === "omit";

export const VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS =
  PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS.filter(isValueConstraintJsonSchemaKeyword);

/**
 * Whether an allowlisted keyword constrains the values a schema accepts or
 * only annotates them. Total over the allowlist, so a keyword added there has
 * to state a role rather than inherit one. `format` counts as a constraint:
 * providers enforce it.
 */
const JSON_SCHEMA_KEYWORD_ROLE = {
  type: "constraint",
  format: "constraint",
  title: "annotation",
  description: "annotation",
  nullable: "constraint",
  enum: "constraint",
  properties: "constraint",
  required: "constraint",
  items: "constraint",
  anyOf: "constraint",
  default: "annotation",
  minimum: "constraint",
  maximum: "constraint",
  minItems: "constraint",
  maxItems: "constraint",
  minLength: "constraint",
  maxLength: "constraint",
  pattern: "constraint",
  additionalProperties: "constraint",
  example: "annotation",
} as const satisfies Record<
  ProviderSafeJsonSchemaKeyword,
  "annotation" | "constraint"
>;

const isAnnotationJsonSchemaKeyword = (
  keyword: ProviderSafeJsonSchemaKeyword,
): boolean => JSON_SCHEMA_KEYWORD_ROLE[keyword] === "annotation";

/**
 * Allowlisted keywords that say nothing about the values a schema accepts.
 * Exported so the projection's own assertions read this list instead of a
 * copy of it.
 */
export const ANNOTATION_JSON_SCHEMA_KEYWORDS =
  PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS.filter(isAnnotationJsonSchemaKeyword);

const ALLOWED_KEYWORDS = new Set<string>(PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS);
const VALUE_CONSTRAINT_KEYWORDS = new Set<string>(
  VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS,
);
const ANNOTATION_KEYWORDS = new Set<string>(ANNOTATION_JSON_SCHEMA_KEYWORDS);

/** Keywords outside the allowlist that the projection lowers into it. */
const LOWERED_KEYWORDS = new Set(["$ref", "allOf", "const", "oneOf"]);

/** Keywords that hold schemas, which the projection goes into. */
const SCHEMA_LIST_KEYWORDS = new Set(["allOf", "anyOf", "items", "oneOf"]);
const SCHEMA_KEYWORDS = new Set(["additionalProperties", "items"]);

const VALUE_CONSTRAINT_DESCRIPTIONS = {
  minimum: "Minimum value (inclusive)",
  maximum: "Maximum value (inclusive)",
  minItems: "Minimum number of items",
  maxItems: "Maximum number of items",
  minLength: "Minimum string length in characters",
  maxLength: "Maximum string length in characters",
} as const satisfies Record<ValueConstraintJsonSchemaKeyword, string>;

const isValueConstraintKey = (
  key: string,
): key is ValueConstraintJsonSchemaKeyword =>
  VALUE_CONSTRAINT_KEYWORDS.has(key);
const ALLOWED_TYPE_VALUES = new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string",
]);

type JsonObject = Record<string, unknown>;

export type ProviderSafeJsonSchemaProjection = {
  schema: Record<string, unknown>;
  droppedKeywords: readonly string[];
};

export type NullUnionStrategy = "json-schema" | "openapi";
type EnumValueStrategy = "json-schema" | "string-only";
export type ValueConstraintStrategy = "preserve" | "omit";
/** "describe" says a field's `pattern` in its description instead of leaving it
 *  as a rule that whoever reads the schema would run. */
type PatternStrategy = "preserve" | "describe";
export type ProviderJsonSchemaPurpose =
  "structured-output" | "mock-structured-output" | "tool";

export type ProviderSafeJsonSchemaProjectionOptions = {
  enumValueStrategy?: EnumValueStrategy;
  nullUnionStrategy?: NullUnionStrategy;
  patternStrategy?: PatternStrategy;
  valueConstraintStrategy?: ValueConstraintStrategy;
};

type SchemaDialect = "google" | "openrouter" | "other";

const SCHEMA_DIALECTS = {
  google: { enumValueStrategy: "string-only", nullUnionStrategy: "openapi" },
  openrouter: {
    enumValueStrategy: "string-only",
    nullUnionStrategy: "json-schema",
  },
  other: { enumValueStrategy: "json-schema", nullUnionStrategy: "json-schema" },
} as const satisfies Record<
  SchemaDialect,
  ProviderSafeJsonSchemaProjectionOptions
>;

/** Every dialect a tool's schema may be projected to. */
export const PROVIDER_SCHEMA_DIALECTS = Object.values(SCHEMA_DIALECTS);

const schemaDialectOf = (provider: string): SchemaDialect =>
  provider === "google" || provider === "openrouter" ? provider : "other";

export const providerSafeJsonSchemaOptionsForTanStackProvider = (
  provider: string,
  purpose: ProviderJsonSchemaPurpose,
): ProviderSafeJsonSchemaProjectionOptions => ({
  ...SCHEMA_DIALECTS[schemaDialectOf(provider)],
  // Constrained-decoding compilers reject value constraints outright
  // (Anthropic: HTTP 400 `For 'array' type, property 'maxItems' is not
  // supported`) or count them against an undocumented schema complexity
  // budget (Gemini). The set of rejecting providers is not knowable per
  // request either: an OpenRouter model id resolves to an arbitrary upstream.
  // Constraints are validation, not shape, and the original Standard Schema
  // still validates the returned value locally, so structured output drops
  // them for every provider, preserving their guidance in descriptions.
  //
  // The other two purposes have no schema compiler to protect. Tool arguments
  // are sampled directly, so their bounds stay useful guidance. The mock
  // adapter goes further and *synthesizes* a response by walking these very
  // keywords, so dropping them would hand it a schema it cannot satisfy: a
  // required array would lose `minItems`, synthesize `[]`, and fail the
  // caller's own `v.parse`.
  valueConstraintStrategy:
    purpose === "structured-output" ? "omit" : "preserve",
});

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnknownArray = (value: unknown): value is unknown[] =>
  Array.isArray(value);

const joinPath = (path: string, key: string): string =>
  path ? `${path}.${key}` : key;

const jsonValueEquals = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const decodeJsonPointerSegment = (segment: string): string =>
  segment.replaceAll("~1", "/").replaceAll("~0", "~");

const resolveLocalJsonPointer = (root: JsonObject, ref: string): unknown => {
  if (!ref.startsWith("#/")) {
    return undefined;
  }

  let current: unknown = root;
  for (const segment of ref.slice(2).split("/")) {
    const key = decodeJsonPointerSegment(segment);
    if (!isJsonObject(current) || !Object.hasOwn(current, key)) {
      return undefined;
    }
    current = current[key];
  }
  return current;
};

/**
 * What a projection may still take, in about the characters of JSON it reads
 * and writes. References, unions and type lists copy what they hold, so a
 * short schema can stand for a long one. One budget serves a whole projection.
 */
type SizeBudget = {
  left: number;
  /** How many schemas may still open inside the one being projected. */
  levels: number;
};

/** How deep schemas, and the values in them, may lie in one another: the
 *  deepest of stella's own has fifteen levels. */
const MAX_LEVELS = 100;

/** What one schema of a connected service may take: twelve times the largest
 *  of stella's own, which takes about 40,000. */
export const SERVICE_SCHEMA_MAX_SIZE = 500_000;
/** For stella's own schemas. A service's pass here too, for their provider:
 *  they were found to fit its dialect, and only placeholders for names can
 *  have made their texts longer since. */
const OWN_SCHEMA_MAX_SIZE = 20 * SERVICE_SCHEMA_MAX_SIZE;

/** Whether there was room. Once there is none the projection winds up, and
 *  its result is not used. */
const take = (budget: SizeBudget, size: number): boolean => {
  budget.left -= size;
  return budget.left >= 0;
};

/** Ends the budget of a schema that lies too deep. */
const refuse = (budget: SizeBudget): false => {
  budget.left = -1;
  return false;
};

/** Does the work on a schema that lies one level further in, or gives `closed`
 *  where there is no level or room left. */
const oneLevelIn = <TResult>(
  budget: SizeBudget,
  closed: TResult,
  work: () => TResult,
): TResult => {
  if (budget.levels === 0) {
    refuse(budget);
  }
  if (budget.left < 0) {
    return closed;
  }
  budget.levels -= 1;
  const result = work();
  budget.levels += 1;
  return result;
};

/** Takes a value and everything in it. */
const takeWhole = (budget: SizeBudget, value: unknown): boolean => {
  const waiting = [{ level: 0, next: value }];
  for (let entry = waiting.pop(); entry !== undefined; entry = waiting.pop()) {
    const { next } = entry;
    const level = entry.level + 1;
    if (level > MAX_LEVELS) {
      return refuse(budget);
    }
    const isText = typeof next === "string" || typeof next === "number";
    if (!take(budget, isText ? String(next).length + 1 : 1)) {
      return false;
    }
    if (isUnknownArray(next)) {
      for (const inner of next) {
        waiting.push({ level, next: inner });
      }
    } else if (isJsonObject(next)) {
      for (const [key, inner] of Object.entries(next)) {
        take(budget, key.length);
        waiting.push({ level, next: inner });
      }
    }
  }
  return true;
};

/** What a look at a value's own entries takes. */
const entryCount = (value: unknown): number => {
  if (isUnknownArray(value)) {
    return value.length;
  }
  return isJsonObject(value) ? Object.keys(value).length : 0;
};

/** Takes one schema without the schemas in it, which are taken in turn. The
 *  branches of a union are looked at first, and some go no further. */
const takeSchema = (budget: SizeBudget, schema: JsonObject): boolean => {
  for (const [key, value] of Object.entries(schema)) {
    take(budget, key.length + 1);
    if (key === "properties" && isJsonObject(value)) {
      for (const name of Object.keys(value)) {
        take(budget, name.length + 1);
      }
    } else if (SCHEMA_LIST_KEYWORDS.has(key) && isUnknownArray(value)) {
      for (const branch of value) {
        take(budget, 1 + entryCount(branch));
        if (isJsonObject(branch)) {
          take(budget, entryCount(branch["enum"]) + entryCount(branch["type"]));
        }
      }
    } else if (SCHEMA_KEYWORDS.has(key) && isJsonObject(value)) {
      continue;
    } else if (ALLOWED_KEYWORDS.has(key) || key === "const") {
      takeWhole(budget, value);
    }
    if (budget.left < 0) {
      return false;
    }
  }
  return take(budget, 1);
};

/** Takes the merging of two schemas: a copy of the first, the entries the
 *  second adds, and what both hold under one keyword, which is compared. */
const takeMerge = (
  budget: SizeBudget,
  target: JsonObject,
  source: JsonObject,
): boolean => {
  if (budget.left < 0) {
    return false;
  }
  take(budget, Object.keys(target).length);
  for (const [key, value] of Object.entries(source)) {
    take(budget, 1 + entryCount(value));
    if (Object.hasOwn(target, key)) {
      takeWhole(budget, value);
      takeWhole(budget, target[key]);
    }
    if (budget.left < 0) {
      return false;
    }
  }
  return budget.left >= 0;
};

type ProjectionContext = {
  budget: SizeBudget;
  root: JsonObject;
  dropped: string[];
  enumValueStrategy: EnumValueStrategy;
  nullUnionStrategy: NullUnionStrategy;
  patternStrategy: PatternStrategy;
  valueConstraintStrategy: ValueConstraintStrategy;
};

type NormalizeSchemaDialectParams = {
  node: JsonObject;
  path: string;
  context: ProjectionContext;
  seenRefs: ReadonlySet<string>;
};

type ProjectNodeParams = {
  node: unknown;
  path: string;
  context: ProjectionContext;
  seenRefs: ReadonlySet<string>;
};

type MergeBranchSiblingsOptions = {
  branch: unknown;
  siblings: JsonObject;
  context: ProjectionContext;
  path: string;
};

const withBranchSiblings = ({
  branch,
  siblings,
  context,
  path,
}: MergeBranchSiblingsOptions): unknown => {
  if (!isJsonObject(branch)) {
    return branch;
  }

  if (!takeMerge(context.budget, siblings, branch)) {
    return branch;
  }

  const candidate = { ...siblings };
  if (mergeJsonSchemaObject(candidate, branch)) {
    return candidate;
  }

  // The provider-safe dialect cannot represent this refinement alongside its
  // parent. Keep the parent constraints, which bound every source branch, and
  // record the omitted refinement rather than overwriting the parent.
  context.dropped.push(path);
  return siblings;
};

const branchesForTypes = (
  typeBranches: readonly string[],
  siblings: JsonObject,
): JsonObject[] => {
  const branches: JsonObject[] = [];
  for (const type of typeBranches) {
    branches.push({ type, ...siblings });
  }
  return branches;
};

const isAllowedTypeValue = (value: unknown): value is string =>
  typeof value === "string" && ALLOWED_TYPE_VALUES.has(value);

const normalizeConstKeyword = ({
  context,
  next,
  path,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
}): void => {
  if (!("const" in next)) {
    return;
  }

  const constValue = next["const"];
  delete next["const"];
  const constType = typeof constValue;
  if (
    !("type" in next) &&
    (constType === "boolean" ||
      constType === "number" ||
      constType === "string")
  ) {
    next["type"] = constType;
  }

  if (constValue === null && !("enum" in next) && !("type" in next)) {
    if (context.nullUnionStrategy === "json-schema") {
      next["type"] = "null";
      return;
    }

    next["nullable"] = true;
    return;
  }

  if (
    !("enum" in next) &&
    (typeof constValue === "string" || typeof constValue === "number")
  ) {
    next["enum"] = [constValue];
    return;
  }

  context.dropped.push(joinPath(path, "const"));
};

const filterEnumValues = ({
  context,
  next,
  path,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
}): void => {
  if (!isUnknownArray(next["enum"])) {
    return;
  }

  if (context.enumValueStrategy === "json-schema") {
    return;
  }

  const providerSafeValues: unknown[] = [];
  for (const [index, value] of next["enum"].entries()) {
    if (typeof value === "string") {
      providerSafeValues.push(value);
      continue;
    }
    if (value === null && context.nullUnionStrategy === "openapi") {
      next["nullable"] = true;
      continue;
    }
    context.dropped.push(`${joinPath(path, "enum")}[${index}]`);
  }

  // Google's OpenAPI tool schema rejects an enum containing "", including
  // through OpenRouter. Removing just that member would exclude valid inputs
  // (notably DOCX deletions). Widen the provider schema instead; the original
  // tool/Standard Schema still validates the value at execution.
  if (providerSafeValues.includes("")) {
    delete next["enum"];
    context.dropped.push(joinPath(path, "enum"));
    return;
  }

  if (providerSafeValues.length === 0) {
    delete next["enum"];
    return;
  }

  next["enum"] = providerSafeValues;
};

const normalizeLiteralKeywords = ({
  context,
  next,
  path,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
}): void => {
  normalizeConstKeyword({ context, next, path });
  filterEnumValues({ context, next, path });
};

const stringArrayFrom = (value: unknown): string[] | null => {
  if (!isUnknownArray(value)) {
    return null;
  }

  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return null;
    }
    strings.push(entry);
  }
  return strings;
};

const typeArrayFrom = (value: unknown): string[] | null => {
  if (typeof value === "string") {
    return [value];
  }
  return stringArrayFrom(value);
};

const numberFrom = (value: unknown): number | null =>
  typeof value === "number" ? value : null;

const mergeRequired = (target: JsonObject, value: unknown): boolean => {
  const required = stringArrayFrom(value);
  if (!required) {
    return false;
  }

  const parsedExisting = stringArrayFrom(target["required"]);
  const existing = arrayOrEmpty(parsedExisting);
  target["required"] = Array.from(new Set([...existing, ...required]));
  return true;
};

const mergeEnum = (target: JsonObject, value: unknown): boolean => {
  if (!isUnknownArray(value)) {
    return false;
  }

  const existing = target["enum"];
  if (existing === undefined) {
    target["enum"] = value;
    return true;
  }
  if (!isUnknownArray(existing)) {
    return false;
  }

  const incoming = new Set(value.map((entry) => JSON.stringify(entry)));
  const intersection = existing.filter((entry) =>
    incoming.has(JSON.stringify(entry)),
  );
  if (intersection.length === 0) {
    return false;
  }

  target["enum"] = intersection;
  return true;
};

const mergeAdditionalProperties = (
  target: JsonObject,
  value: unknown,
): boolean => {
  const existing = target["additionalProperties"];
  if (existing === false) {
    return true;
  }
  if (existing === undefined || existing === true) {
    target["additionalProperties"] = value;
    return true;
  }
  if (value === true || jsonValueEquals(existing, value)) {
    return true;
  }
  if (existing !== false && value === false) {
    target["additionalProperties"] = false;
    return true;
  }
  return false;
};

const mergeType = (target: JsonObject, value: unknown): boolean => {
  const incomingTypes = typeArrayFrom(value);
  if (!incomingTypes) {
    return false;
  }

  const existing = target["type"];
  if (existing === undefined) {
    target["type"] = value;
    return true;
  }

  const existingTypes = typeArrayFrom(existing);
  if (!existingTypes) {
    return false;
  }

  const incomingTypeSet = new Set(incomingTypes);
  const sharedTypes = existingTypes.filter((type) => incomingTypeSet.has(type));
  if (sharedTypes.length === 0) {
    return false;
  }

  if (
    existingTypes.includes("null") &&
    sharedTypes.some((type) => type !== "null")
  ) {
    target["type"] = existing;
    return true;
  }

  target["type"] = sharedTypes.length === 1 ? sharedTypes.at(0) : sharedTypes;
  return true;
};

const mergeNumberBound = ({
  mode,
  target,
  key,
  value,
}: {
  mode: "max" | "min";
  target: JsonObject;
  key: string;
  value: unknown;
}): boolean => {
  const next = numberFrom(value);
  if (next === null) {
    return false;
  }

  const existing = Object.hasOwn(target, key) ? target[key] : undefined;
  if (existing === undefined) {
    Object.defineProperty(target, key, {
      value: next,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return true;
  }

  const current = numberFrom(existing);
  if (current === null) {
    return false;
  }

  Object.defineProperty(target, key, {
    value: mode === "max" ? Math.max(current, next) : Math.min(current, next),
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return true;
};

const mergeJsonSchemaKeyword = ({
  key,
  target,
  value,
}: {
  key: string;
  target: JsonObject;
  value: unknown;
}): boolean => {
  if (key === "properties") {
    return mergeProperties(target, value);
  }
  if (key === "required") {
    return mergeRequired(target, value);
  }
  if (key === "enum") {
    return mergeEnum(target, value);
  }
  if (key === "additionalProperties") {
    return mergeAdditionalProperties(target, value);
  }
  if (key === "type") {
    return mergeType(target, value);
  }
  if (key === "minimum" || key === "minItems" || key === "minLength") {
    return mergeNumberBound({ key, mode: "max", target, value });
  }
  if (key === "maximum" || key === "maxItems" || key === "maxLength") {
    return mergeNumberBound({ key, mode: "min", target, value });
  }

  const existing = Object.hasOwn(target, key) ? target[key] : undefined;
  // Descriptions annotate a constraint. Different wording on a parent
  // and a union branch must never discard the branch's type or pattern.
  if (
    key === "description" &&
    typeof existing === "string" &&
    typeof value === "string"
  ) {
    if (existing !== value) {
      target["description"] = `${existing}\n${value}`;
    }
    return true;
  }
  if (existing === undefined) {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return true;
  }
  return jsonValueEquals(existing, value);
};

const mergeJsonSchemaObject = (
  target: JsonObject,
  source: JsonObject,
): boolean => {
  for (const [key, value] of Object.entries(source)) {
    if (!mergeJsonSchemaKeyword({ key, target, value })) {
      return false;
    }
  }
  return true;
};

const mergeProperties = (target: JsonObject, value: unknown): boolean => {
  if (!isJsonObject(value)) {
    return false;
  }

  const existingValue = target["properties"];
  const properties = new Map(
    Object.entries(isJsonObject(existingValue) ? existingValue : {}),
  );

  for (const [key, propertySchema] of Object.entries(value)) {
    const existingPropertySchema = properties.get(key);
    if (existingPropertySchema === undefined) {
      properties.set(key, propertySchema);
      continue;
    }
    if (
      !isJsonObject(existingPropertySchema) ||
      !isJsonObject(propertySchema)
    ) {
      if (!jsonValueEquals(existingPropertySchema, propertySchema)) {
        return false;
      }
      continue;
    }

    const mergedPropertySchema = { ...existingPropertySchema };
    if (!mergeJsonSchemaObject(mergedPropertySchema, propertySchema)) {
      return false;
    }
    properties.set(key, mergedPropertySchema);
  }

  target["properties"] = Object.fromEntries(properties);
  return true;
};

const normalizeAllOfKeyword = ({
  context,
  next,
  path,
  seenRefs,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
  seenRefs: ReadonlySet<string>;
}): JsonObject => {
  if (!isUnknownArray(next["allOf"])) {
    return next;
  }

  const droppedKeywordCount = context.dropped.length;
  const candidate = { ...next };
  delete candidate["allOf"];
  for (const [index, branch] of next["allOf"].entries()) {
    if (!isJsonObject(branch)) {
      context.dropped.length = droppedKeywordCount;
      return next;
    }
    const projectedBranch = projectNode({
      node: branch,
      path: `${joinPath(path, "allOf")}[${index}]`,
      // Merge numeric bounds before lowering them into descriptions: separate
      // branch descriptions would conflict instead of retaining the tighter bound.
      context: { ...context, valueConstraintStrategy: "preserve" },
      seenRefs,
    });
    if (!isJsonObject(projectedBranch)) {
      context.dropped.length = droppedKeywordCount;
      return next;
    }
    if (
      !takeMerge(context.budget, candidate, projectedBranch) ||
      !mergeJsonSchemaObject(candidate, projectedBranch)
    ) {
      context.dropped.length = droppedKeywordCount;
      return next;
    }
  }

  return candidate;
};

const isNullOnlySchema = (entry: JsonObject): boolean => {
  if (entry["type"] === "null" || entry["const"] === null) {
    return true;
  }

  const entryType = entry["type"];
  if (
    isUnknownArray(entryType) &&
    entryType.length > 0 &&
    entryType.every((value) => value === "null")
  ) {
    return true;
  }

  const entryEnum = entry["enum"];
  return (
    isUnknownArray(entryEnum) &&
    entryEnum.length > 0 &&
    entryEnum.every((value) => value === null)
  );
};

/** Whether the projection of `branch` accepts every value. */
const constrainsNothing = (branch: unknown): boolean =>
  branch === true ||
  (isJsonObject(branch) &&
    Object.keys(branch).every(
      (key) => !ALLOWED_KEYWORDS.has(key) && !LOWERED_KEYWORDS.has(key),
    ));

/**
 * Whether a union says nothing its siblings do not: one branch accepts every
 * value, so copying the siblings into each would multiply the schema for
 * nothing. The siblings must hold a shape of their own, and no keyword still to
 * be lowered: only the branches resolve those.
 */
const isVacuousUnion = (
  anyOf: readonly unknown[],
  siblings: JsonObject,
): boolean =>
  isAllowedTypeValue(siblings["type"]) &&
  !Object.keys(siblings).some((key) => LOWERED_KEYWORDS.has(key)) &&
  anyOf.some(constrainsNothing);

const normalizeAnyOfKeyword = ({
  context,
  next,
  path,
  seenRefs,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
  seenRefs: ReadonlySet<string>;
}): JsonObject => {
  if (!isUnknownArray(next["anyOf"])) {
    return next;
  }

  const anyOf = next["anyOf"];
  const unionSiblings = { ...next };
  delete unionSiblings["anyOf"];
  if (isVacuousUnion(anyOf, unionSiblings)) {
    context.dropped.push(joinPath(path, "anyOf"));
    return unionSiblings;
  }

  if (context.nullUnionStrategy === "json-schema") {
    if (Object.keys(next).length <= 1) {
      return next;
    }

    const branchSiblings = { ...next };
    delete branchSiblings["anyOf"];
    return {
      anyOf: anyOf.map((branch, index) =>
        withBranchSiblings({
          branch,
          siblings: branchSiblings,
          context,
          path: `${joinPath(path, "anyOf")}[${index}]`,
        }),
      ),
    };
  }

  const nonNullBranches = anyOf
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => {
      if (!isJsonObject(entry)) {
        return true;
      }
      return !isNullOnlySchema(entry);
    });

  if (nonNullBranches.length !== anyOf.length && !("nullable" in next)) {
    next["nullable"] = true;
  }

  if (nonNullBranches.length === 0) {
    delete next["anyOf"];
    return next;
  }

  const branchSiblings = { ...next };
  delete branchSiblings["anyOf"];
  const firstBranch = nonNullBranches.at(0);
  const branch = firstBranch?.entry;
  if (
    nonNullBranches.length === 1 &&
    firstBranch !== undefined &&
    isJsonObject(branch)
  ) {
    const mergedBranch = withBranchSiblings({
      branch,
      siblings: branchSiblings,
      context,
      path: `${joinPath(path, "anyOf")}[${firstBranch.index}]`,
    });
    return oneLevelIn(context.budget, {}, () =>
      normalizeSchemaDialect({
        node: isJsonObject(mergedBranch) ? mergedBranch : branch,
        path,
        context,
        seenRefs,
      }),
    );
  }

  if (Object.keys(branchSiblings).length > 0) {
    return {
      anyOf: nonNullBranches.map(({ entry, index }) =>
        withBranchSiblings({
          branch: entry,
          siblings: branchSiblings,
          context,
          path: `${joinPath(path, "anyOf")}[${index}]`,
        }),
      ),
    };
  }

  next["anyOf"] = nonNullBranches.map(({ entry }) => entry);
  return next;
};

const normalizeTypeKeyword = ({
  context,
  next,
  path,
}: {
  context: ProjectionContext;
  next: JsonObject;
  path: string;
}): JsonObject => {
  const typeValue = next["type"];
  if (typeValue === "null") {
    if (context.nullUnionStrategy === "json-schema") {
      return next;
    }
    delete next["type"];
    if (!("nullable" in next)) {
      next["nullable"] = true;
    }
    return next;
  }

  if (!isUnknownArray(typeValue)) {
    if (typeValue !== undefined && !isAllowedTypeValue(typeValue)) {
      delete next["type"];
      context.dropped.push(joinPath(path, "type"));
    }
    return next;
  }

  const typeBranches: string[] = [];
  const sawNullType = typeValue.includes("null");
  for (const [index, entry] of typeValue.entries()) {
    if (entry === "null") {
      if (context.nullUnionStrategy === "json-schema") {
        typeBranches.push(entry);
      }
      continue;
    }
    if (isAllowedTypeValue(entry)) {
      typeBranches.push(entry);
      continue;
    }
    context.dropped.push(`${joinPath(path, "type")}[${index}]`);
  }

  if (
    context.nullUnionStrategy === "openapi" &&
    sawNullType &&
    !("nullable" in next)
  ) {
    next["nullable"] = true;
  }

  if (typeBranches.length === 0) {
    delete next["type"];
    return next;
  }

  if (typeBranches.length === 1) {
    next["type"] = typeBranches.at(0);
    return next;
  }

  const branchSiblings = { ...next };
  delete branchSiblings["type"];
  delete next["type"];
  if (
    !("anyOf" in next) &&
    take(
      context.budget,
      typeBranches.length * (Object.keys(branchSiblings).length + 1),
    )
  ) {
    return { anyOf: branchesForTypes(typeBranches, branchSiblings) };
  }

  return next;
};

/**
 * Semantics-preserving rewrites applied before the allowlist filter so common
 * draft-07 shapes survive projection instead of being dropped wholesale.
 */
const normalizeSchemaDialect = ({
  node,
  path,
  context,
  seenRefs,
}: NormalizeSchemaDialectParams): JsonObject => {
  if (!takeSchema(context.budget, node)) {
    return {};
  }

  const next: JsonObject = { ...node };

  normalizeLiteralKeywords({ context, next, path });

  const allOfLowered = normalizeAllOfKeyword({ context, next, path, seenRefs });

  // oneOf: [...] -> anyOf: [...]
  if ("oneOf" in allOfLowered && !("anyOf" in allOfLowered)) {
    allOfLowered["anyOf"] = allOfLowered["oneOf"];
    delete allOfLowered["oneOf"];
  }

  return normalizeTypeKeyword({
    context,
    next: normalizeAnyOfKeyword({
      context,
      next: allOfLowered,
      path,
      seenRefs,
    }),
    path,
  });
};

type ProjectChildParams = {
  key: string;
  value: unknown;
  path: string;
  context: ProjectionContext;
  seenRefs: ReadonlySet<string>;
};

const projectChild = ({
  key,
  value,
  path,
  context,
  seenRefs,
}: ProjectChildParams): unknown => {
  if (key === "properties" && isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([propertyName, propertySchema]) => [
        propertyName,
        projectNode({
          node: propertySchema,
          path: joinPath(path, propertyName),
          context,
          seenRefs,
        }),
      ]),
    );
  }

  if (key === "additionalProperties" && isJsonObject(value)) {
    return projectNode({ node: value, path, context, seenRefs });
  }

  if (key === "items") {
    if (Array.isArray(value)) {
      context.dropped.push(path);
      if (value.length === 0) {
        return {};
      }
      return {
        anyOf: value.map((entry, index) =>
          projectNode({
            node: entry,
            path: `${path}[${index}]`,
            context,
            seenRefs,
          }),
        ),
      };
    }
    return projectNode({ node: value, path, context, seenRefs });
  }

  if (key === "anyOf" && Array.isArray(value)) {
    return value.map((entry, index) =>
      projectNode({
        node: entry,
        path: `${path}[${index}]`,
        context,
        seenRefs,
      }),
    );
  }

  return value;
};

const resolveReferencedNode = ({
  context,
  node,
  path,
  seenRefs,
}: {
  context: ProjectionContext;
  node: JsonObject;
  path: string;
  seenRefs: ReadonlySet<string>;
}): ProjectNodeParams | null => {
  const ref = node["$ref"];
  if (
    typeof ref !== "string" ||
    !take(context.budget, ref.length + seenRefs.size) ||
    seenRefs.has(ref)
  ) {
    return null;
  }

  const referenced = resolveLocalJsonPointer(context.root, ref);
  if (
    !isJsonObject(referenced) ||
    !take(
      context.budget,
      Object.keys(referenced).length + Object.keys(node).length,
    )
  ) {
    return null;
  }

  const overrides = { ...node };
  delete overrides["$ref"];
  context.dropped.push(joinPath(path, "$ref"));
  return {
    node: { ...referenced, ...overrides },
    path,
    context,
    seenRefs: new Set([...seenRefs, ref]),
  };
};

const filterProviderSafeKeywords = ({
  context,
  node,
  path,
  seenRefs,
}: {
  context: ProjectionContext;
  node: JsonObject;
  path: string;
  seenRefs: ReadonlySet<string>;
}): JsonObject => {
  const result = new Map<string, unknown>();
  const constraintDescriptions: string[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (
      context.valueConstraintStrategy === "omit" &&
      isValueConstraintKey(key)
    ) {
      context.dropped.push(joinPath(path, key));
      if (typeof value === "number" && Number.isFinite(value)) {
        constraintDescriptions.push(
          `${VALUE_CONSTRAINT_DESCRIPTIONS[key]}: ${String(value)}.`,
        );
      }
      continue;
    }
    if (key === "pattern" && context.patternStrategy === "describe") {
      context.dropped.push(joinPath(path, key));
      if (typeof value === "string") {
        constraintDescriptions.push(`Pattern (regular expression): ${value}`);
      }
      continue;
    }
    if (!ALLOWED_KEYWORDS.has(key)) {
      context.dropped.push(joinPath(path, key));
      continue;
    }
    result.set(
      key,
      projectChild({
        key,
        value,
        path: joinPath(path, key),
        context,
        seenRefs,
      }),
    );
  }
  if (constraintDescriptions.length > 0) {
    const description = result.get("description");
    result.set(
      "description",
      [
        ...(typeof description === "string" ? [description] : []),
        ...constraintDescriptions,
      ].join("\n"),
    );
  }
  return Object.fromEntries(result);
};

const projectNode = (params: ProjectNodeParams): unknown =>
  oneLevelIn<unknown>(params.context.budget, {}, () => projectOpenNode(params));

const projectOpenNode = ({
  node,
  path,
  context,
  seenRefs,
}: ProjectNodeParams): unknown => {
  if (typeof node === "boolean") {
    take(context.budget, 1);
    if (!node) {
      context.dropped.push(path);
    }
    return {};
  }

  if (!isJsonObject(node)) {
    takeWhole(context.budget, node);
    return node;
  }

  // Provider projection is intentionally staged: resolve local references,
  // normalize JSON Schema dialect features, then apply the provider allowlist.
  const referencedNode = resolveReferencedNode({
    context,
    node,
    path,
    seenRefs,
  });
  if (referencedNode) {
    return projectNode(referencedNode);
  }

  const normalized = normalizeSchemaDialect({ node, path, context, seenRefs });
  return filterProviderSafeKeywords({
    node: normalized,
    path,
    context,
    seenRefs,
  });
};

/**
 * A root left holding nothing but annotations constrains nothing: the
 * permissive `{}` schema projects that way, and so does one whose only other
 * keywords fell outside the provider-safe subset. Such a root is legal JSON
 * Schema but unusable where this projection lands, because a tool input schema
 * has to state `type: "object"` at its root. Both positions the projection
 * feeds describe an object, so say so. Nested nodes still project to `{}`,
 * which remains a valid "any" subschema.
 */
const withRootShape = (schema: JsonObject): JsonObject =>
  Object.keys(schema).some((keyword) => !ANNOTATION_KEYWORDS.has(keyword))
    ? schema
    : { ...schema, type: "object" };

type BoundedSchemaProjection =
  | (ProviderSafeJsonSchemaProjection & {
      status: "projected";
      /** What the projection took of its size. */
      size: number;
    })
  | { status: "too-large" };

/**
 * Project a JSON Schema into the provider-safe subset. Pure: returns a fresh
 * schema plus the dotted paths of every keyword that was dropped, or says that
 * the schema stands for more than `maxSize` or lies deeper than any real one.
 * It is never shortened to fit.
 */
export const projectBoundedJsonSchema = (
  schema: Record<string, unknown>,
  options: ProviderSafeJsonSchemaProjectionOptions & { maxSize: number },
): BoundedSchemaProjection => {
  const nullUnionStrategy = options.nullUnionStrategy ?? "json-schema";
  const budget = { left: options.maxSize, levels: MAX_LEVELS };
  const context: ProjectionContext = {
    budget,
    root: schema,
    dropped: [],
    enumValueStrategy:
      options.enumValueStrategy ??
      (nullUnionStrategy === "openapi" ? "string-only" : "json-schema"),
    nullUnionStrategy,
    patternStrategy: options.patternStrategy ?? "preserve",
    valueConstraintStrategy: options.valueConstraintStrategy ?? "preserve",
  };
  const projected = projectNode({
    node: schema,
    path: "",
    context,
    seenRefs: new Set(),
  });
  if (budget.left < 0) {
    return { status: "too-large" };
  }
  return {
    status: "projected",
    schema: isJsonObject(projected) ? withRootShape(projected) : schema,
    droppedKeywords: context.dropped,
    size: options.maxSize - budget.left,
  };
};

/** The projection of a schema stella wrote or has projected before, so one
 *  that is too large is a mistake in it. */
export const projectToProviderSafeJsonSchema = (
  schema: Record<string, unknown>,
  options: ProviderSafeJsonSchemaProjectionOptions = {},
): ProviderSafeJsonSchemaProjection => {
  const projection = projectBoundedJsonSchema(schema, {
    ...options,
    maxSize: OWN_SCHEMA_MAX_SIZE,
  });
  if (projection.status === "too-large") {
    return panic("A tool schema is larger or deeper than its limit");
  }
  const { droppedKeywords, schema: projected } = projection;
  return { droppedKeywords, schema: projected };
};
