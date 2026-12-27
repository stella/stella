import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import type { JSONSchema, SchemaInput } from "@tanstack/ai";
import type { ConversionConfig } from "@valibot/to-json-schema";
import { panic } from "better-result";
import type { GenericSchema, InferInput, InferOutput } from "valibot";

import { toJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import type { ProviderSafeJsonSchemaProjectionOptions } from "@/api/lib/provider-safe-json-schema";
import { projectToProviderSafeJsonSchema } from "@/api/lib/provider-safe-json-schema";

export type TanStackValibotSchema<TSchema extends GenericSchema> =
  StandardJSONSchemaV1<InferInput<TSchema>, InferOutput<TSchema>> &
    StandardSchemaV1<InferInput<TSchema>, InferOutput<TSchema>>;

/**
 * The tool schema forms TanStack accepts at every runtime boundary. Its own
 * `SchemaInput` type also admits a Standard JSON Schema with no `validate`
 * member, but the approval-interrupt boundary (`normalizeApprovalSchema`,
 * `hashSchemaInput`) throws on that form, so a chat tool carrying it fails
 * the first time the model calls it. Excluding it here makes the compiler,
 * not the chat loop, reject such a tool: a raw JSON Schema is any plain
 * record, a validator is a Standard Schema, and an object with a `~standard`
 * member must be the latter.
 */
export type ToolSchemaInput =
  StandardSchemaV1 | (JSONSchema & { "~standard"?: never });

type ToolSchemaFields = {
  inputSchema?: SchemaInput | undefined;
  outputSchema?: SchemaInput | undefined;
};

/** A library-typed tool after its schemas are narrowed to `ToolSchemaInput`. */
export type WithToolSchemaInputs<TTool> = TTool & {
  inputSchema?: ToolSchemaInput | undefined;
  outputSchema?: ToolSchemaInput | undefined;
};

type JsonObject = Record<string, unknown>;

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A validator that also states its JSON Schema. */
export const isProjectableJsonSchemaInput = (
  value: unknown,
): value is StandardJSONSchemaV1 & StandardSchemaV1 => {
  if (!isJsonObject(value)) {
    return false;
  }
  const schemaObject: JsonObject = value;
  const standard = schemaObject["~standard"];
  if (!isJsonObject(standard) || typeof standard["validate"] !== "function") {
    return false;
  }
  const jsonSchema = standard["jsonSchema"];
  return (
    isJsonObject(jsonSchema) &&
    typeof jsonSchema["input"] === "function" &&
    typeof jsonSchema["output"] === "function"
  );
};

export const isStandardSchemaInput = (
  value: unknown,
): value is StandardSchemaV1 => {
  if (!isJsonObject(value)) {
    return false;
  }
  const schemaObject: JsonObject = value;
  const standard = schemaObject["~standard"];
  return isJsonObject(standard) && typeof standard["validate"] === "function";
};

const isRawToolJsonSchema = (
  value: unknown,
): value is JSONSchema & { "~standard"?: never } =>
  isJsonObject(value) && !("~standard" in value);

const isToolSchemaInput = (value: unknown): value is ToolSchemaInput =>
  isStandardSchemaInput(value) || isRawToolJsonSchema(value);

/**
 * Narrow a tool whose schemas a library types as the broad `SchemaInput`
 * (Code Mode, MCP) at its registration boundary. Every such library builds
 * its schemas from a validator or raw JSON, so a miss is a contract change in
 * the dependency, not user input.
 */
export const hasToolSchemaInputs = <TTool extends ToolSchemaFields>(
  tool: TTool,
): tool is WithToolSchemaInputs<TTool> =>
  (tool.inputSchema === undefined || isToolSchemaInput(tool.inputSchema)) &&
  (tool.outputSchema === undefined || isToolSchemaInput(tool.outputSchema));

const strictifyObjectSchemas = (schema: unknown): unknown => {
  if (!isJsonObject(schema)) {
    return schema;
  }

  const next = Object.fromEntries(
    Object.entries(schema).map(([key, value]): [string, unknown] => [
      key,
      Array.isArray(value)
        ? value.map(strictifyObjectSchemas)
        : strictifyObjectSchemas(value),
    ]),
  );

  // Nullable object schemas can arrive as a type union (e.g.
  // ["object", "null"]) before the provider-safe projection lowers them,
  // so match "object" inside arrays too.
  const typeValue = next["type"];
  const isObjectType =
    typeValue === "object" ||
    (Array.isArray(typeValue) && typeValue.includes("object"));
  if (isObjectType && next["additionalProperties"] === undefined) {
    next["additionalProperties"] = false;
  }

  return next;
};

const strictifyJsonSchema = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const strictified = strictifyObjectSchemas(schema);
  return isJsonObject(strictified) ? strictified : schema;
};

// Pure string normalization is applied by Valibot after the provider response
// returns. It has no JSON Schema representation, so omit it from the provider
// contract while retaining every representable constraint around it. All
// other unsupported actions still fail conversion at this boundary.
const PROVIDER_SCHEMA_IGNORED_ACTIONS = ["trim"];

const valibotJsonSchemaTarget = (
  target: StandardJSONSchemaV1.Target,
): NonNullable<ConversionConfig["target"]> => {
  if (target === "draft-07") {
    return "draft-07";
  }
  if (target === "draft-2020-12") {
    return "draft-2020-12";
  }
  if (target === "openapi-3.0") {
    return "openapi-3.0";
  }
  return panic(`Unsupported JSON Schema target: ${target}`);
};

// Providers (notably Google Gemini) reject tool schemas that carry keywords
// outside their OpenAPI-3.0 subset. Project into the portable subset after
// strictification injects `additionalProperties: false`. Dropped keywords here
// are expected for known valibot shapes (e.g. `v.record` -> `propertyNames`);
// this pure path does not log.
const toProviderSafeJsonSchema = (
  schema: unknown,
  options: ProviderSafeJsonSchemaProjectionOptions,
): Record<string, unknown> => {
  if (!isJsonObject(schema)) {
    return panic("Valibot produced a non-object JSON Schema");
  }
  return projectToProviderSafeJsonSchema(strictifyJsonSchema(schema), options)
    .schema;
};

type ToolSchemaProjectionOptions = ProviderSafeJsonSchemaProjectionOptions & {
  // JSON Schema cannot express predicates or type-only brands. Their canonical
  // Standard Schema validator still runs at the tool execution boundary.
  omitValidationActions?: readonly ("check" | "brand")[];
};

export const toTanStackValibotSchema = <TSchema extends GenericSchema>(
  schema: TSchema,
  projectionOptions?: ToolSchemaProjectionOptions,
): TanStackValibotSchema<TSchema> => {
  const { omitValidationActions = [], ...providerProjectionOptions } =
    projectionOptions ?? { nullUnionStrategy: "json-schema" };
  const ignoredActions = [
    ...PROVIDER_SCHEMA_IGNORED_ACTIONS,
    ...omitValidationActions,
  ];
  return {
    "~standard": {
      ...schema["~standard"],
      jsonSchema: {
        input: (options) =>
          toProviderSafeJsonSchema(
            toJsonSchema(schema, {
              target: valibotJsonSchemaTarget(options.target),
              typeMode: "input",
              ignoreActions: ignoredActions,
            }),
            providerProjectionOptions,
          ),
        output: (options) =>
          toProviderSafeJsonSchema(
            toJsonSchema(schema, {
              target: valibotJsonSchemaTarget(options.target),
              typeMode: "output",
              ignoreActions: ignoredActions,
            }),
            providerProjectionOptions,
          ),
      },
    },
  };
};

export const projectSchemaInputJsonSchema = (
  schema: unknown,
  projectionOptions: ProviderSafeJsonSchemaProjectionOptions,
): ToolSchemaInput | undefined => {
  if (isProjectableJsonSchemaInput(schema)) {
    const projected: StandardJSONSchemaV1 & StandardSchemaV1 = {
      ...schema,
      "~standard": {
        ...schema["~standard"],
        jsonSchema: {
          input: (options) =>
            toProviderSafeJsonSchema(
              schema["~standard"].jsonSchema.input(options),
              projectionOptions,
            ),
          output: (options) =>
            toProviderSafeJsonSchema(
              schema["~standard"].jsonSchema.output(options),
              projectionOptions,
            ),
        },
      },
    };
    return projected;
  }

  if (schema === undefined || isStandardSchemaInput(schema)) {
    return schema;
  }

  if (!isJsonObject(schema)) {
    return undefined;
  }

  return projectToProviderSafeJsonSchema(schema, projectionOptions).schema;
};
