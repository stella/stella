import { toStandardJsonSchema } from "@valibot/to-json-schema";
import type { OverrideSchemaContext } from "@valibot/to-json-schema";
import type { GenericSchema } from "valibot";

import {
  BROWSER_CONTROL_TOOL_NAME,
  browserControlCommandSchema,
  browserControlRetainedResultSchema,
} from "./browser-control";
import {
  BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  CHAT_TOOL_POLICY_REQUIRES_APPROVAL,
} from "./chat-tool-policy";
import { keepUnicodePatternSource } from "./json-schema-regex";

type StandardJsonSchema = ReturnType<typeof toStandardJsonSchema>;
type JsonSchemaOptions = Parameters<
  StandardJsonSchema["~standard"]["jsonSchema"]["input"]
>[0];

/**
 * A union of objects as `anyOf`, a text literal as a one-value `enum`, and a
 * number literal as equal bounds: the forms every provider accepts.
 */
const portableKeywords = ({
  jsonSchema,
  valibotSchema,
}: OverrideSchemaContext) => {
  if (valibotSchema.type === "variant") {
    const { oneOf, ...rest } = jsonSchema;
    return { ...rest, anyOf: oneOf };
  }
  if (valibotSchema.type === "literal") {
    const { const: literal, ...rest } = jsonSchema;
    if (typeof literal === "string") {
      return { ...rest, enum: [literal], type: "string" as const };
    }
    if (typeof literal === "number") {
      return {
        ...rest,
        maximum: literal,
        minimum: literal,
        type: "number" as const,
      };
    }
  }
  return undefined;
};

const withPortableKeywords = (
  options: JsonSchemaOptions,
): JsonSchemaOptions => ({
  ...options,
  libraryOptions: {
    ...options.libraryOptions,
    overrideAction: keepUnicodePatternSource,
    overrideSchema: portableKeywords,
  },
});

const withoutDialect = ({
  $schema: _dialect,
  ...jsonSchema
}: Record<string, unknown>) => jsonSchema;

/** Named and exported so a tool that spreads it has a declarable type. */
export type PortableToolSchema<TSchema extends GenericSchema> = {
  readonly "~standard": TSchema["~standard"] & {
    readonly jsonSchema: {
      readonly input: (options: JsonSchemaOptions) => Record<string, unknown>;
      readonly output: (options: JsonSchemaOptions) => Record<string, unknown>;
    };
  };
};

/**
 * A page tool's schema in the portable form: the one the server's
 * preparation for each provider leaves as it is.
 */
const portableToolSchema = <TSchema extends GenericSchema>(
  schema: TSchema,
): PortableToolSchema<TSchema> => {
  const { jsonSchema } = toStandardJsonSchema(schema)["~standard"];
  return {
    "~standard": {
      ...schema["~standard"],
      jsonSchema: {
        input: (options: JsonSchemaOptions) =>
          withoutDialect(jsonSchema.input(withPortableKeywords(options))),
        output: (options: JsonSchemaOptions) =>
          withoutDialect(jsonSchema.output(withPortableKeywords(options))),
      },
    },
  };
};

/**
 * Every tool the web page runs itself, as the server offers it and the page
 * registers it. Both spread this object: the runtime lets a page answer a
 * call only when the page's schemas are, byte for byte, those the server
 * offered. The server prepares each schema for the turn's provider first, so
 * a schema here is in the portable form that preparation keeps
 * (`tool-schema.test.ts` in `apps/api` checks it for every provider).
 */
export const CHAT_PAGE_TOOLS = {
  [BROWSER_CONTROL_TOOL_NAME]: {
    name: BROWSER_CONTROL_TOOL_NAME,
    inputSchema: portableToolSchema(browserControlCommandSchema),
    // Chat keeps an earlier page read as its superseded projection
    // (`chat-tool-result-retention`), so a stored call holds either shape.
    outputSchema: portableToolSchema(browserControlRetainedResultSchema),
    needsApproval:
      CHAT_TOOL_POLICY_REQUIRES_APPROVAL[
        BUILT_IN_CHAT_TOOL_POLICY_KINDS[BROWSER_CONTROL_TOOL_NAME]
      ],
  },
} as const;
