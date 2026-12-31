import { panic } from "better-result";
import type * as v from "valibot";

import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_ABSENCE_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  type AgentInputAbsence,
  type AgentInputNormalizationAnnotation,
  agentInputNormalizationMetadata,
} from "@stll/agent-input";

import { isStrippedObject } from "@/api/lib/chat/projection-fields";
import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { isUnknownArray } from "@/api/lib/type-guards";
import type { NullAsAbsentInputSchema } from "@/api/mcp/input-schemas";
import { advertisedWithoutInputMarkers } from "@/api/mcp/opaque-cursor-markers";
import type {
  McpToolAnnotationReasons,
  McpToolDefinition,
  McpToolInputSchema,
  McpToolOutputContract,
  McpToolOutputSchema,
} from "@/api/mcp/tool-types";

const VALIBOT_MCP_JSON_SCHEMA_CONFIG = {
  errorMode: "throw",
  target: "draft-07",
  typeMode: "input",
} as const;

const CHAT_STRING_ID_CUSTOM_SCHEMA_MESSAGES = new Set([
  "Expected a matter identifier",
  "Expected a contact identifier",
  "Expected a property identifier",
  "Expected an entity identifier",
]);

type ToJsonSchemaConfig = NonNullable<Parameters<typeof toJsonSchema>[1]>;

type JsonSchemaProjectionWaiver = {
  ignoreActions: NonNullable<ToJsonSchemaConfig["ignoreActions"]>;
  reason: string;
};

type ToolWithoutInputSchema<TDefinition> = TDefinition extends McpToolDefinition
  ? Omit<TDefinition, "annotationReasons" | "inputSchema">
  : never;

type ValibotMcpToolInput = ToolWithoutInputSchema<McpToolDefinition> & {
  inputSchema: NullAsAbsentInputSchema;
  annotationReasons?: McpToolAnnotationReasons;
  /** Explicit kinds JSON Schema cannot express, keyed by dotted field path. */
  inputNormalization?: Readonly<
    Record<string, AgentInputNormalizationAnnotation>
  >;
  /**
   * What leaving an optional property out means, keyed by dotted field path.
   * A placeholder ("all", "-") reads as left out only where this says
   * `no_filter`; a property it does not name asks instead. The listing leaves
   * it out, since it is for the input boundary and not for a model.
   */
  inputAbsence?: Readonly<Record<string, AgentInputAbsence>>;
  jsonSchemaProjectionWaiver?: JsonSchemaProjectionWaiver;
};

type ValibotMcpToolDefinition<TDefinition extends ValibotMcpToolInput> = Omit<
  TDefinition,
  | "inputSchema"
  | "inputNormalization"
  | "inputAbsence"
  | "jsonSchemaProjectionWaiver"
  | "annotationReasons"
> & {
  annotationReasons: McpToolAnnotationReasons;
  inputSchema: McpToolInputSchema;
  inputSchemaSource: TDefinition["inputSchema"];
  inputSchemaProjectionWaiver: JsonSchemaProjectionWaiver | undefined;
};

const appendGuidance = (
  schema: Record<string, unknown>,
  annotation: AgentInputNormalizationAnnotation,
): Record<string, unknown> => {
  const description = schema["description"];
  return {
    ...schema,
    ...agentInputNormalizationMetadata(
      annotation,
      typeof description === "string" ? description : undefined,
    ),
  };
};

/** Rebuild only branches containing the declared path; absence stays explicit. */
const annotateSchemaPath = ({
  schema,
  path,
  annotate,
}: {
  schema: Record<string, unknown>;
  path: readonly string[];
  annotate: (schema: Record<string, unknown>) => Record<string, unknown>;
}): Record<string, unknown> | undefined => {
  const segment = path.at(0);
  if (segment === undefined) {
    return annotate(schema);
  }
  let annotated: Record<string, unknown> | undefined;
  for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = schema[keyword];
    if (!isUnknownArray(branches)) {
      continue;
    }
    const updated = branches.map((branch) =>
      isSchemaRecord(branch)
        ? annotateSchemaPath({ schema: branch, path, annotate })
        : undefined,
    );
    if (updated.some((branch) => branch !== undefined)) {
      annotated = {
        ...(annotated ?? schema),
        [keyword]: branches.map((branch, index) => updated[index] ?? branch),
      };
    }
  }
  if (segment === "[]") {
    const items = schema["items"];
    const updated = isSchemaRecord(items)
      ? annotateSchemaPath({ schema: items, path: path.slice(1), annotate })
      : undefined;
    return updated === undefined
      ? annotated
      : { ...(annotated ?? schema), items: updated };
  }
  const arraySegment = segment.endsWith("[]");
  const propertyName = arraySegment ? segment.slice(0, -2) : segment;
  const properties = schema["properties"];
  if (!isSchemaRecord(properties) || !Object.hasOwn(properties, propertyName)) {
    return annotated;
  }
  const property = properties[propertyName];
  if (!isSchemaRecord(property)) {
    return annotated;
  }
  // Resolve the property before its items so nullable arrays traverse their union.
  const updated = annotateSchemaPath({
    schema: property,
    path: arraySegment ? ["[]", ...path.slice(1)] : path.slice(1),
    annotate,
  });
  return updated === undefined
    ? annotated
    : {
        ...(annotated ?? schema),
        properties: { ...properties, [propertyName]: updated },
      };
};

/**
 * Kinds a property's name declares on every tool, so a new tool inherits them
 * instead of opting in:
 *
 * - `limit` is a page size: a server limit, not a meaning. A caller asking for
 *   500 rows where a page holds 100 wants the most there is, so the value is
 *   clamped with a note rather than refused.
 * - `date_from` / `date_to` are the ends of a range: a bare year or month
 *   names its first day on the start and its last on the end, and an
 *   open-ended sentinel (`0001-01-01`, `9999-12-31`) reads as no bound.
 *
 * A tool's own plan for the same property wins.
 */
const CONVENTIONAL_PROPERTY_NORMALIZATION = [
  {
    property: "limit",
    applies: (schema: Record<string, unknown>) =>
      typeof schema["maximum"] === "number",
    annotation: { kind: AGENT_INPUT_NORMALIZATION_KIND.number, range: "clamp" },
  },
  {
    property: "date_from",
    applies: (schema: Record<string, unknown>) => schema["format"] === "date",
    annotation: { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "start" },
  },
  {
    property: "date_to",
    applies: (schema: Record<string, unknown>) => schema["format"] === "date",
    annotation: { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "end" },
  },
] as const satisfies readonly {
  property: string;
  applies: (schema: Record<string, unknown>) => boolean;
  annotation: AgentInputNormalizationAnnotation;
}[];

/** The plan with the conventional kinds added for the properties carrying them. */
const withConventionalNormalization = (
  schema: McpToolInputSchema,
  plan: Readonly<Record<string, AgentInputNormalizationAnnotation>> | undefined,
): Readonly<Record<string, AgentInputNormalizationAnnotation>> | undefined => {
  const conventional = CONVENTIONAL_PROPERTY_NORMALIZATION.filter((rule) => {
    const property = schema.properties?.[rule.property];
    if (plan?.[rule.property] !== undefined) {
      return false;
    }
    return isSchemaRecord(property) && rule.applies(property);
  });
  return conventional.length === 0
    ? plan
    : {
        ...plan,
        ...Object.fromEntries(
          conventional.map((rule) => [rule.property, rule.annotation]),
        ),
      };
};

/** Ends of a range: leaving one out leaves that side of the range open. */
const CONVENTIONAL_NO_FILTER_PROPERTIES = ["date_from", "date_to"] as const;

const applyInputAbsencePlan = (
  schema: McpToolInputSchema,
  plan: Readonly<Record<string, AgentInputAbsence>> | undefined,
): McpToolInputSchema => {
  const conventional = CONVENTIONAL_NO_FILTER_PROPERTIES.filter((name) =>
    isSchemaRecord(schema.properties?.[name]),
  ).map((name) => [name, AGENT_INPUT_ABSENCE.noFilter] as const);
  let marked = schema;
  for (const [path, absence] of Object.entries({
    ...Object.fromEntries(conventional),
    ...plan,
  })) {
    const updated = annotateSchemaPath({
      schema: marked,
      path: path.split("."),
      annotate: (property) => ({
        ...property,
        [AGENT_INPUT_ABSENCE_KEY]: absence,
      }),
    });
    if (updated === undefined) {
      return panic(`Agent input absence path does not exist: ${path}`);
    }
    marked = { ...updated, type: schema.type };
  }
  return marked;
};

const applyInputNormalizationPlan = (
  schema: McpToolInputSchema,
  explicitPlan:
    Readonly<Record<string, AgentInputNormalizationAnnotation>> | undefined,
): McpToolInputSchema => {
  const plan = withConventionalNormalization(schema, explicitPlan);
  if (plan === undefined) {
    return schema;
  }
  let annotatedSchema = schema;
  for (const [path, annotation] of Object.entries(plan)) {
    const annotated = annotateSchemaPath({
      schema: annotatedSchema,
      path: path.split("."),
      annotate: (property) => appendGuidance(property, annotation),
    });
    if (annotated === undefined) {
      return panic(`Agent input normalization path does not exist: ${path}`);
    }
    annotatedSchema = { ...annotated, type: schema.type };
  }
  return annotatedSchema;
};

const deriveMcpInputSchema = (
  schema: v.GenericSchema,
  projectionWaiver: JsonSchemaProjectionWaiver | undefined,
): McpToolInputSchema => {
  const { $schema: _dialect, ...jsonSchema } = toJsonSchema(
    schema,
    projectionWaiver === undefined
      ? VALIBOT_MCP_JSON_SCHEMA_CONFIG
      : {
          ...VALIBOT_MCP_JSON_SCHEMA_CONFIG,
          ignoreActions: projectionWaiver.ignoreActions,
        },
  );
  if (jsonSchema.type !== "object") {
    return panic("A native MCP tool input schema must accept an object root");
  }
  if (jsonSchema.additionalProperties !== false) {
    return panic(
      "A native MCP tool input schema must reject unknown root properties",
    );
  }

  const { properties, ...objectSchema } = jsonSchema;
  const cleaned = projectSchemaKeywords(objectSchema);
  return properties === undefined
    ? { ...cleaned, type: "object" }
    : {
        ...cleaned,
        properties: projectSchemaKeywordsInMap(properties),
        type: "object",
      };
};

/**
 * `equivalent` folds alternatives into shorter schemas that accept exactly the
 * same values; `none` is the projection without those folds, kept only so a
 * test can prove the equivalence on the real registry.
 */
type OutputSchemaCompaction = "equivalent" | "none";

type McpOutputSchemaOptions = {
  customSchemaProjection?: "none" | "chat-string-ids";
  compaction?: OutputSchemaCompaction;
  objectUnionDisposition?: "compact" | "preserve";
};

type RenderedOutputOptions = Required<McpOutputSchemaOptions> & {
  /** A `strippedObject` as a client reads it, or with the parts it declares. */
  strippedObjects: "any value" | "as declared";
};

const renderOutputSchema = (
  schema: v.GenericSchema,
  {
    customSchemaProjection,
    compaction,
    objectUnionDisposition,
    strippedObjects,
  }: RenderedOutputOptions,
): Record<string, unknown> => {
  const { $schema: _dialect, ...jsonSchema } = toJsonSchema(schema, {
    ...VALIBOT_MCP_JSON_SCHEMA_CONFIG,
    overrideSchema: ({ valibotSchema }) => {
      if (strippedObjects === "any value" && isStrippedObject(valibotSchema)) {
        return {};
      }
      if (
        customSchemaProjection === "none" ||
        valibotSchema.type !== "custom"
      ) {
        return undefined;
      }
      const message =
        "message" in valibotSchema ? valibotSchema.message : undefined;
      return typeof message === "string" &&
        CHAT_STRING_ID_CUSTOM_SCHEMA_MESSAGES.has(message)
        ? { type: "string" }
        : undefined;
    },
  });
  return simplifyMcpOutputSchema(projectSchemaKeywords(jsonSchema), {
    compaction,
    objectUnionDisposition,
  });
};

type OutputExamplePolicy = "all" | "none" | { omitUnder: string };

export const deriveMcpOutputSchema = (
  schema: v.GenericSchema,
  {
    customSchemaProjection = "none",
    compaction = "equivalent",
    objectUnionDisposition = "compact",
    examples = "all",
  }: McpOutputSchemaOptions & { examples?: OutputExamplePolicy } = {},
): McpToolOutputSchema => {
  const options = {
    customSchemaProjection,
    compaction,
    objectUnionDisposition,
  };
  const projected = compactMcpOutputSchema(
    renderOutputSchema(schema, { ...options, strippedObjects: "any value" }),
    { objectUnionDisposition },
  );
  const acceptsObject =
    projected["type"] === "object" ||
    ["anyOf", "allOf"].some((keyword) => {
      const branches = projected[keyword];
      return (
        Array.isArray(branches) &&
        branches.length > 0 &&
        branches.every(
          (branch) => isSchemaRecord(branch) && branch["type"] === "object",
        )
      );
    });
  if (!acceptsObject) {
    return panic("A native MCP tool output schema must accept an object root");
  }
  const published = tolerateOutputWidening(
    compaction === "equivalent" ? nullableAsTypeArray(projected) : projected,
    examples,
  );
  outputSchemaSources.set(published, () =>
    renderOutputSchema(schema, { ...options, strippedObjects: "as declared" }),
  );
  return published;
};

const outputSchemaSources = new WeakMap<
  object,
  () => Record<string, unknown>
>();

/**
 * The schema a published output schema stands for: every nested field, where
 * the published one widens what lies deep and leaves a stripped object's parts
 * unsaid.
 */
export const mcpOutputSchemaSource = (
  published: object,
): Record<string, unknown> | undefined =>
  outputSchemaSources.get(published)?.();

/**
 * A part of an output schema's source, published as it would be `depth`
 * levels below a response's root.
 */
export const publishMcpOutputSchemaPart = (
  part: Record<string, unknown>,
  depth: number,
): Record<string, unknown> =>
  tolerateOutputWidening(
    nullableAsTypeArray(compactMcpOutputSchema(part, { depth })),
  );

const isSchemaRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Keywords whose value is data rather than a schema, so a nested keyword
 * inside them is never rewritten.
 */
const SCHEMA_DATA_KEYWORDS = new Set([
  "const",
  "default",
  "examples",
  "required",
]);

/**
 * Keywords whose subschema does not widen the result when it widens: `not`
 * rejects what its subschema matches, and `if` picks which branch applies.
 * Opening either would narrow the schema around it (`not: { examples }`
 * rejects every value), so their subschemas stay exact. An exact `not`
 * already admits every value it does not name.
 */
const EXACT_SUBSCHEMA_KEYWORDS = new Set(["if", "not"]);

/**
 * An advertised output schema tolerates what a later deploy may add. A client
 * keeps the `tools/list` it fetched for its whole session and validates every
 * result against that copy; a stateless connection is never told the list
 * changed. A closed object or a closed value list would turn each field or
 * value a deploy adds into a rejection of every call from every session listed
 * before it. So an object admits keys it does not declare, and a value list is
 * published as `examples`: the values known today, documented rather than
 * enforced. The executable Valibot source stays exact: dispatch parses each
 * result through it and strips and reports a key it does not declare, and
 * rejects a value outside its list, so a client never receives either.
 */
const tolerateOutputWidening = (
  schema: Record<string, unknown>,
  examples: OutputExamplePolicy = "all",
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(schema).flatMap(([key, value]): [string, unknown][] => {
      if (key === "additionalProperties" && value === false) {
        return [];
      }
      if (key === "enum" && isUnknownArray(value)) {
        if (examples === "none") {
          return [];
        }
        const known: unknown = schema["examples"];
        return [
          [
            "examples",
            isUnknownArray(known) ? [...new Set([...known, ...value])] : value,
          ],
        ];
      }
      if (key === "examples" && isUnknownArray(schema["enum"])) {
        return [];
      }
      if (SCHEMA_DATA_KEYWORDS.has(key) || EXACT_SUBSCHEMA_KEYWORDS.has(key)) {
        return [[key, value]];
      }
      if (SCHEMA_MAP_KEYWORDS.has(key) && isSchemaRecord(value)) {
        return [
          [
            key,
            Object.fromEntries(
              Object.entries(value).map(([name, nested]): [string, unknown] => [
                name,
                tolerateOutputWideningIn(
                  nested,
                  typeof examples === "object" && examples.omitUnder === name
                    ? "none"
                    : examples,
                ),
              ]),
            ),
          ],
        ];
      }
      return [[key, tolerateOutputWideningIn(value, examples)]];
    }),
  );

const tolerateOutputWideningIn = (
  value: unknown,
  examples: OutputExamplePolicy,
): unknown => {
  if (Array.isArray(value)) {
    return value.map((nested: unknown) =>
      tolerateOutputWideningIn(nested, examples),
    );
  }
  return isSchemaRecord(value)
    ? tolerateOutputWidening(value, examples)
    : value;
};

/**
 * Keywords whose value maps names to schemas rather than being a schema. The
 * map is walked by value so a property that happens to be named
 * `propertyNames` is never mistaken for the keyword.
 */
const SCHEMA_MAP_KEYWORDS = new Set([
  "$defs",
  "definitions",
  "patternProperties",
  "properties",
]);

/**
 * Two keyword rewrites the wire schema needs that the Valibot export does not
 * make on its own:
 *
 * - `v.record(v.string(), ...)` projects `propertyNames: { type: "string" }`,
 *   which every JSON object satisfies. The keyword says nothing to a caller
 *   and sits on the CLI trust boundary's deny list, so it is dropped wherever
 *   it is trivial; a non-trivial `propertyNames` (a pattern, an enum) is kept.
 * - `v.variant` projects `oneOf` and `v.literal` projects `const`. Neither
 *   keyword is in the provider-safe dialect the chat tool surface serializes
 *   these same definitions into. Variant branches are discriminated, hence
 *   mutually exclusive, so `anyOf` accepts exactly the same values; a
 *   one-value `enum` is the literal.
 */
const projectSchemaKeywords = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const { oneOf, propertyNames, ...rest } = schema;
  const keep =
    isSchemaRecord(propertyNames) &&
    !(
      Object.keys(propertyNames).length === 1 &&
      propertyNames["type"] === "string"
    );
  if (oneOf !== undefined && rest["anyOf"] !== undefined) {
    return panic("A schema node carries both oneOf and anyOf; cannot fold");
  }
  if ("const" in rest && rest["enum"] !== undefined) {
    return panic("A schema node carries both const and enum; cannot fold");
  }
  const entries = Object.entries(rest).map(
    ([key, value]): [string, unknown] => {
      if (key === "const") {
        return ["enum", [value]];
      }
      return [
        key,
        SCHEMA_MAP_KEYWORDS.has(key) && isSchemaRecord(value)
          ? projectSchemaKeywordsInMap(value)
          : projectSchemaKeywordsIn(value),
      ];
    },
  );
  if (oneOf !== undefined) {
    entries.push(["anyOf", projectSchemaKeywordsIn(oneOf)]);
  }
  if ("const" in rest && rest["type"] === undefined) {
    const literalType = jsonLiteralType(rest["const"]);
    if (literalType !== undefined) {
      entries.push(["type", literalType]);
    }
  }
  const cleaned = Object.fromEntries(entries);
  return keep ? { ...cleaned, propertyNames } : cleaned;
};

const jsonLiteralType = (value: unknown): string | undefined => {
  if (value === null) {
    return "null";
  }
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean"
    ? type
    : undefined;
};

const projectSchemaKeywordsInMap = (
  map: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(map).map(([key, value]): [string, unknown] => [
      key,
      projectSchemaKeywordsIn(value),
    ]),
  );

const projectSchemaKeywordsIn = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(projectSchemaKeywordsIn);
  }
  return isSchemaRecord(value) ? projectSchemaKeywords(value) : value;
};

const schemaKey = (schema: Record<string, unknown>): string =>
  JSON.stringify(schema);

const uniqueSchemas = (
  schemas: readonly Record<string, unknown>[],
): Record<string, unknown>[] => {
  const seen = new Set<string>();
  return schemas.filter((schema) => {
    const key = schemaKey(schema);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

/**
 * The type of a branch that is exactly `{ type, enum }`, a literal list
 * `projectSchemaKeywords` makes of `v.literal` and `v.picklist`. A branch
 * carrying any other keyword is never a literal list here.
 */
const literalListType = (
  schema: Record<string, unknown>,
): string | undefined => {
  const type = schema["type"];
  return typeof type === "string" &&
    Array.isArray(schema["enum"]) &&
    Object.keys(schema).length === 2
    ? type
    : undefined;
};

/**
 * Folds literal-list alternatives of one type into a single list: a value
 * matches some `{ type: T, enum: Ei }` exactly when it is a `T` in the union
 * of the `Ei`. Every other alternative stays as it is and where it is.
 */
const mergeLiteralAlternatives = (
  schemas: readonly Record<string, unknown>[],
): Record<string, unknown>[] => {
  const merged: Record<string, unknown>[] = [];
  const listIndexByType = new Map<string, number>();
  for (const schema of schemas) {
    const type = literalListType(schema);
    const index = type === undefined ? undefined : listIndexByType.get(type);
    const list = index === undefined ? undefined : merged[index];
    if (type === undefined || index === undefined || list === undefined) {
      if (type !== undefined) {
        listIndexByType.set(type, merged.length);
      }
      merged.push(schema);
      continue;
    }
    merged[index] = {
      ...list,
      enum: unionOfLiterals(list["enum"], schema["enum"]),
    };
  }
  return merged;
};

const unionOfLiterals = (left: unknown, right: unknown): unknown[] => {
  const seen = new Set<string>();
  return [
    ...(isUnknownArray(left) ? left : []),
    ...(isUnknownArray(right) ? right : []),
  ].filter((literal) => {
    const key = JSON.stringify(literal);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

const combineSchemas = (
  schemas: readonly Record<string, unknown>[],
  compaction: OutputSchemaCompaction,
): Record<string, unknown> => {
  const unique = uniqueSchemas(schemas);
  const combined =
    compaction === "equivalent" ? mergeLiteralAlternatives(unique) : unique;
  // Normalize newly combined property unions before the depth limit counts
  // their alternatives as another level of object detail.
  return combined.length === 1
    ? (combined.at(0) ?? {})
    : simplifyMcpOutputSchema({ anyOf: combined }, { compaction });
};

const MERGEABLE_OBJECT_SCHEMA_KEYS = new Set([
  "additionalProperties",
  "properties",
  "required",
  "type",
]);

/**
 * Safely widens a union of closed object outputs into one compact object. It
 * never drops a possible property or narrows a value schema: properties seen
 * in only some branches become optional, while differing property schemas stay
 * as `anyOf`, their literal lists of one type folded into one. The executable
 * Valibot source remains exact at dispatch.
 */
const mergeObjectUnion = (
  branches: readonly unknown[],
  compaction: OutputSchemaCompaction,
): Record<string, unknown> | undefined => {
  if (
    branches.length === 0 ||
    !branches.every(
      (branch) =>
        isSchemaRecord(branch) &&
        branch["type"] === "object" &&
        Object.keys(branch).every((key) =>
          MERGEABLE_OBJECT_SCHEMA_KEYS.has(key),
        ) &&
        (branch["properties"] === undefined ||
          isSchemaRecord(branch["properties"])),
    )
  ) {
    return undefined;
  }

  const objectBranches = branches.filter(isSchemaRecord);
  const propertyNames = new Set<string>();
  for (const branch of objectBranches) {
    const properties = branch["properties"];
    if (isSchemaRecord(properties)) {
      for (const name of Object.keys(properties)) {
        propertyNames.add(name);
      }
    }
  }

  const properties = new Map<string, unknown>();
  for (const name of propertyNames) {
    const schemas = objectBranches.flatMap((branch) => {
      const branchProperties = branch["properties"];
      const property = isSchemaRecord(branchProperties)
        ? branchProperties[name]
        : undefined;
      return isSchemaRecord(property) ? [property] : [];
    });
    properties.set(name, combineSchemas(schemas, compaction));
  }

  const required = [...propertyNames].filter((name) =>
    objectBranches.every(
      (branch) =>
        Array.isArray(branch["required"]) && branch["required"].includes(name),
    ),
  );

  return {
    type: "object",
    properties: Object.fromEntries(properties),
    ...(required.length === 0 ? {} : { required }),
    ...(objectBranches.every(
      (branch) => branch["additionalProperties"] === false,
    )
      ? { additionalProperties: false }
      : {}),
  };
};

/**
 * Provider-facing output schemas favor a compact safe superset. This recursive
 * pass only deduplicates alternatives, folds literal lists and merges object
 * unions with the widening rule above; it never guesses which domain fields
 * are unimportant.
 */
const simplifyMcpOutputSchema = (
  schema: Record<string, unknown>,
  {
    compaction,
    objectUnionDisposition = "compact",
  }: Required<Pick<McpOutputSchemaOptions, "compaction">> &
    Pick<McpOutputSchemaOptions, "objectUnionDisposition">,
): Record<string, unknown> => {
  const entries = new Map<string, unknown>();
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAP_KEYWORDS.has(key) && isSchemaRecord(value)) {
      const mapped = new Map<string, unknown>();
      for (const [name, nested] of Object.entries(value)) {
        mapped.set(
          name,
          isSchemaRecord(nested)
            ? simplifyMcpOutputSchema(nested, { compaction })
            : nested,
        );
      }
      entries.set(key, Object.fromEntries(mapped));
      continue;
    }
    if (Array.isArray(value)) {
      entries.set(
        key,
        value.map((nested: unknown) =>
          isSchemaRecord(nested)
            ? simplifyMcpOutputSchema(nested, { compaction })
            : nested,
        ),
      );
      continue;
    }
    entries.set(
      key,
      isSchemaRecord(value)
        ? simplifyMcpOutputSchema(value, { compaction })
        : value,
    );
  }

  const simplified = Object.fromEntries(entries);
  const alternatives = simplified["anyOf"];
  if (!Array.isArray(alternatives) || !alternatives.every(isSchemaRecord)) {
    return simplified;
  }
  const unique = uniqueSchemas(alternatives);
  const combined =
    compaction === "equivalent" ? mergeLiteralAlternatives(unique) : unique;
  const { anyOf: _alternatives, ...siblings } = simplified;
  // Literal lists that merged into one alternative replace the `anyOf`.
  const literalList =
    combined.length === 1 && unique.length > 1 ? combined.at(0) : undefined;
  if (
    literalList !== undefined &&
    Object.keys(literalList).every((key) => !(key in siblings))
  ) {
    return { ...siblings, ...literalList };
  }
  const normalized =
    combined.length !== alternatives.length
      ? { ...simplified, anyOf: combined }
      : simplified;
  // The omission envelope must remain an alternative to the normal output,
  // rather than making both branches' required fields optional.
  if (objectUnionDisposition === "preserve") {
    return normalized;
  }
  const merged = mergeObjectUnion(combined, compaction);
  if (merged === undefined) {
    return normalized;
  }
  return { ...siblings, ...merged };
};

const MCP_OUTPUT_SCHEMA_MAX_DETAIL_DEPTH = 3;

/**
 * Keep root fields and list-item fields visible to models, then widen deeper
 * object internals. This bounds registry cost without hand-selecting domain
 * fields: the exact source schema still validates every nested value at
 * dispatch, and the published schema remains a truthful superset.
 */
const compactMcpOutputSchema = (
  schema: Record<string, unknown>,
  {
    depth = 0,
    objectUnionDisposition = "compact",
  }: Pick<McpOutputSchemaOptions, "objectUnionDisposition"> & {
    depth?: number;
  } = {},
): Record<string, unknown> => {
  if (
    depth >= MCP_OUTPUT_SCHEMA_MAX_DETAIL_DEPTH &&
    schema["type"] === "object"
  ) {
    return { type: "object", additionalProperties: true };
  }

  const compacted = new Map<string, unknown>();
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAP_KEYWORDS.has(key) && isSchemaRecord(value)) {
      const mapped = new Map<string, unknown>();
      for (const [name, nested] of Object.entries(value)) {
        mapped.set(
          name,
          isSchemaRecord(nested)
            ? compactMcpOutputSchema(nested, { depth: depth + 1 })
            : nested,
        );
      }
      compacted.set(key, Object.fromEntries(mapped));
      continue;
    }
    if (Array.isArray(value)) {
      compacted.set(
        key,
        value.map((nested: unknown) =>
          isSchemaRecord(nested)
            ? compactMcpOutputSchema(nested, {
                // Root alternatives describe the same instance as their parent.
                depth:
                  key === "anyOf" && objectUnionDisposition === "preserve"
                    ? depth
                    : depth + 1,
              })
            : nested,
        ),
      );
      continue;
    }
    compacted.set(
      key,
      isSchemaRecord(value)
        ? compactMcpOutputSchema(value, { depth: depth + 1 })
        : value,
    );
  }
  return Object.fromEntries(compacted);
};

/**
 * Keywords that constrain only instances of one JSON type, so `null` satisfies
 * each of them vacuously. A branch built from `type` and these alone accepts
 * `null` exactly when its `type` admits it.
 */
const TYPE_SCOPED_KEYWORDS = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "dependencies",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "items",
  "maxItems",
  "maxLength",
  "maxProperties",
  "maximum",
  "minItems",
  "minLength",
  "minProperties",
  "minimum",
  "multipleOf",
  "pattern",
  "patternProperties",
  "properties",
  "propertyNames",
  "required",
  "uniqueItems",
]);

/**
 * Keywords that describe a value without constraining it. Only these may sit
 * beside an `anyOf` that folds: any other sibling applies to the whole value
 * together with the branch, and merging them into one node would change what
 * either accepts (`additionalProperties` beside a branch's `properties`).
 */
const ANNOTATION_KEYWORDS = new Set([
  "$comment",
  "default",
  "deprecated",
  "description",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

const isNullSchema = (schema: unknown): boolean =>
  isSchemaRecord(schema) &&
  schema["type"] === "null" &&
  Object.keys(schema).length === 1;

/**
 * `anyOf: [S, { type: "null" }]` becomes S with `type: [T, "null"]` when S is
 * one `type: T` plus type-scoped keywords only, and S itself when its type
 * list already holds `null`: both accept `null`, and both
 * accept a `T` exactly when S does. A branch with `enum`, a combinator or any
 * other keyword that also constrains `null` keeps its `anyOf`, as does a node
 * that carries any keyword beside the `anyOf` other than an annotation, or
 * whose annotations would collide with S's. Runs after the depth widening,
 * which reads `type: "object"` literally.
 */
const nullableAsTypeArray = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const entries = new Map<string, unknown>();
  for (const [key, value] of Object.entries(schema)) {
    if (SCHEMA_MAP_KEYWORDS.has(key) && isSchemaRecord(value)) {
      entries.set(
        key,
        Object.fromEntries(
          Object.entries(value).map(([name, nested]): [string, unknown] => [
            name,
            isSchemaRecord(nested) ? nullableAsTypeArray(nested) : nested,
          ]),
        ),
      );
      continue;
    }
    if (Array.isArray(value)) {
      entries.set(
        key,
        value.map((nested: unknown) =>
          isSchemaRecord(nested) ? nullableAsTypeArray(nested) : nested,
        ),
      );
      continue;
    }
    entries.set(
      key,
      isSchemaRecord(value) ? nullableAsTypeArray(value) : value,
    );
  }

  const rewritten = Object.fromEntries(entries);
  const { anyOf, ...siblings } = rewritten;
  if (!Array.isArray(anyOf) || anyOf.length !== 2) {
    return rewritten;
  }
  const nullIndex = anyOf.findIndex(isNullSchema);
  const branch: unknown = anyOf.at(1 - nullIndex);
  if (nullIndex === -1 || !isSchemaRecord(branch)) {
    return rewritten;
  }
  const type = branch["type"];
  if (
    !Object.keys(siblings).every((key) => ANNOTATION_KEYWORDS.has(key)) ||
    !Object.keys(branch).every(
      (key) =>
        (key === "type" || TYPE_SCOPED_KEYWORDS.has(key)) && !(key in siblings),
    )
  ) {
    return rewritten;
  }
  // A branch that already names `null` among its types accepts it as it is.
  if (Array.isArray(type) && type.includes("null")) {
    return { ...siblings, ...branch };
  }
  if (typeof type !== "string" || type === "null") {
    return rewritten;
  }
  return { ...siblings, ...branch, type: [type, "null"] };
};

type ValibotMcpToolInputContract = Pick<
  ValibotMcpToolInput,
  | "inputSchema"
  | "inputNormalization"
  | "inputAbsence"
  | "jsonSchemaProjectionWaiver"
>;

/**
 * The JSON Schema a tool advertises for its declared input. Reading it needs
 * only the input contract, not the tool's handler or its registry.
 */
export const deriveValibotMcpInputSchema = ({
  inputSchema,
  inputNormalization,
  inputAbsence,
  jsonSchemaProjectionWaiver,
}: ValibotMcpToolInputContract): McpToolInputSchema =>
  advertisedWithoutInputMarkers(
    applyInputAbsencePlan(
      applyInputNormalizationPlan(
        deriveMcpInputSchema(
          inputSchema.advertisedSchema,
          jsonSchemaProjectionWaiver,
        ),
        inputNormalization,
      ),
      inputAbsence,
    ),
    inputSchema,
  );

/**
 * Defines a native tool from the same Valibot schema its handler parses.
 * `inputSchemaSource` retains that actual schema as internal registry metadata:
 * handlers parse through the definition, while wire projection selects only
 * MCP protocol fields. A compile-time check in `static-tool-definitions.ts`
 * requires its presence on every native tool.
 *
 * `inputSchema` must be wrapped in `nullAsAbsent`, so that a strict
 * tool-schema client's `null` for an unset optional property reads as
 * absence for every consumer of the schema rather than in one handler. The
 * wrapper is input-side only: projection reads the declared object it wraps,
 * so the advertised schema is exactly what the object declares.
 */
export const defineValibotMcpTool = <
  const TDefinition extends ValibotMcpToolInput,
>(
  definition: TDefinition,
): ValibotMcpToolDefinition<TDefinition> => {
  const {
    inputNormalization,
    inputAbsence,
    inputSchema,
    jsonSchemaProjectionWaiver,
    annotationReasons,
    ...toolDefinition
  } = definition;
  const { annotations } = toolDefinition;
  const subject = annotations.title;
  let destructiveHintReason = `${subject} is additive and does not overwrite or remove existing state.`;
  if (annotations.readOnlyHint) {
    destructiveHintReason = `${subject} does not change state.`;
  }
  if (annotations.destructiveHint) {
    destructiveHintReason =
      toolDefinition.destructiveBehavior?.type === "outbound"
        ? toolDefinition.destructiveBehavior.reason
        : `${subject} can overwrite, delete, cancel, revoke, or otherwise irreversibly change existing state.`;
  }
  return {
    ...toolDefinition,
    annotationReasons: annotationReasons ?? {
      readOnlyHint: annotations.readOnlyHint
        ? `${subject} only retrieves or computes data.`
        : `${subject} changes state or starts stateful work.`,
      destructiveHint: destructiveHintReason,
      openWorldHint: annotations.openWorldHint
        ? `${subject} can access public or external entities outside the private workspace.`
        : `${subject} is confined to the private workspace or a bounded computation.`,
    },
    inputSchema: deriveValibotMcpInputSchema({
      inputSchema,
      ...(inputNormalization === undefined ? {} : { inputNormalization }),
      ...(inputAbsence === undefined ? {} : { inputAbsence }),
      ...(jsonSchemaProjectionWaiver === undefined
        ? {}
        : { jsonSchemaProjectionWaiver }),
    }),
    inputSchemaSource: inputSchema,
    inputSchemaProjectionWaiver: jsonSchemaProjectionWaiver,
  };
};

/**
 * Defines the input contract of a dynamic tool family, whose definitions are
 * built per tenant rather than through `defineValibotMcpTool`: the advertised
 * JSON Schema and the schema dispatch parses with come from one Valibot source.
 */
export const defineMcpToolInput = <
  const TSchema extends NullAsAbsentInputSchema,
>(
  inputSchemaSource: TSchema,
): { inputSchema: McpToolInputSchema; inputSchemaSource: TSchema } => ({
  inputSchema: advertisedWithoutInputMarkers(
    applyInputAbsencePlan(
      applyInputNormalizationPlan(
        deriveMcpInputSchema(inputSchemaSource.advertisedSchema, undefined),
        undefined,
      ),
      undefined,
    ),
    inputSchemaSource,
  ),
  inputSchemaSource,
});

/**
 * Defines the one output contract used for handler typing, tools/list, and
 * post-egress validation. Keeping the Valibot source in the returned value is
 * deliberate: publishing only its JSON Schema projection would lose the
 * executable contract and permit runtime drift.
 */
export const defineMcpToolOutput = <const TSchema extends v.GenericSchema>(
  outputSchemaSource: TSchema,
  options?: { examples: OutputExamplePolicy },
): McpToolOutputContract<v.InferInput<TSchema>, TSchema, "identity"> => ({
  outputSchema: deriveMcpOutputSchema(outputSchemaSource, options),
  outputSchemaSource,
  project: (data) => data,
  projection: "identity",
});

/**
 * Chat projection schemas brand tenant ids with `v.custom` validators. Their
 * closed annotation vocabulary guarantees those custom nodes are strings; the
 * wire schema can therefore publish `type: string` while the original custom
 * validator remains authoritative at runtime. No other unsupported schema is
 * ignored or guessed.
 */
export const defineChatProjectionMcpToolOutput = <
  const TSchema extends v.GenericSchema,
>(
  outputSchemaSource: TSchema,
): McpToolOutputContract<v.InferInput<TSchema>, TSchema, "identity"> => ({
  outputSchema: deriveMcpOutputSchema(outputSchemaSource, {
    customSchemaProjection: "chat-string-ids",
  }),
  outputSchemaSource,
  project: (data) => data,
  projection: "identity",
});

/**
 * The published output projection without its equivalent compaction, read
 * only by the test that proves the compaction accepts exactly the same values.
 * The chat string-id projection is safe for every source: a schema it changes
 * cannot be defined without it.
 */
export const deriveUncompactedMcpOutputSchema = (
  outputSchemaSource: v.GenericSchema,
): McpToolOutputSchema =>
  deriveMcpOutputSchema(outputSchemaSource, {
    customSchemaProjection: "chat-string-ids",
    compaction: "none",
  });

export const defineProjectedMcpToolOutput = <
  const TSchema extends v.GenericSchema,
>(
  outputSchemaSource: TSchema,
  project: (data: unknown) => v.InferInput<TSchema>,
): McpToolOutputContract<unknown, TSchema, "explicit"> => ({
  outputSchema: deriveMcpOutputSchema(outputSchemaSource),
  outputSchemaSource,
  project,
  projection: "explicit",
});
