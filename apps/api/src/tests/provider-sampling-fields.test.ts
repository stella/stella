import { panic } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";

import {
  PROVIDER_SAMPLING_FIELDS,
  SAMPLING_FIELDS,
  TANSTACK_AI_PROVIDERS,
} from "@stll/ai-catalog";
import type { BYOKProvider, SamplingField } from "@stll/ai-catalog";

import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import anthropicMessages from "@/api/tests/fixtures/provider-request-schemas/anthropic.messages.schema.json";
import bedrockConverseStream from "@/api/tests/fixtures/provider-request-schemas/bedrock.converse-stream.schema.json";
import bedrockConverse from "@/api/tests/fixtures/provider-request-schemas/bedrock.converse.schema.json";
import googleGenerateContent from "@/api/tests/fixtures/provider-request-schemas/google.generate-content.schema.json";
import mistralChatCompletions from "@/api/tests/fixtures/provider-request-schemas/mistral.chat-completions.schema.json";
import openaiResponses from "@/api/tests/fixtures/provider-request-schemas/openai.responses.schema.json";
import openrouterChatCompletions from "@/api/tests/fixtures/provider-request-schemas/openrouter.chat-completions.schema.json";

// `PROVIDER_SAMPLING_FIELDS` (@stll/ai-catalog) decides which sampling fields
// may reach each provider. This file holds that decision to each provider's
// vendored request schema: a provider may list a field only where its schema
// declares it, so listing one the endpoint does not take fails typecheck and
// this test before any request is sent.

/** How a provider's wire format spells each sampling field. */
const WIRE_NAMES = {
  snake: { temperature: "temperature", top_p: "top_p", top_k: "top_k" },
  camel: { temperature: "temperature", top_p: "topP", top_k: "topK" },
} as const satisfies Record<string, Record<SamplingField, string>>;

/**
 * Where each provider's request carries its sampling fields: every endpoint
 * schema its requests are held to, the schema definition declaring the
 * fields, and the request property that definition sits under (`null` for
 * the request body itself).
 */
const SAMPLING_LOCATIONS = {
  anthropic: {
    schemas: { "anthropic.messages": anthropicMessages },
    definition: "BetaCreateMessageParams",
    container: null,
    wire: "snake",
  },
  bedrock: {
    schemas: {
      "bedrock.converse": bedrockConverse,
      "bedrock.converse-stream": bedrockConverseStream,
    },
    definition: "InferenceConfiguration",
    container: "inferenceConfig",
    wire: "camel",
  },
  google: {
    schemas: { "google.generate-content": googleGenerateContent },
    definition: "GenerationConfig",
    container: "generationConfig",
    wire: "camel",
  },
  mistral: {
    schemas: { "mistral.chat-completions": mistralChatCompletions },
    definition: "ChatCompletionRequest",
    container: null,
    wire: "snake",
  },
  openai: {
    schemas: { "openai.responses": openaiResponses },
    definition: "ModelResponseProperties",
    container: null,
    wire: "snake",
  },
  openrouter: {
    schemas: { "openrouter.chat-completions": openrouterChatCompletions },
    definition: "ChatRequest",
    container: null,
    wire: "snake",
  },
} as const satisfies Record<
  BYOKProvider,
  {
    schemas: Record<string, unknown>;
    definition: string;
    container: string | null;
    wire: keyof typeof WIRE_NAMES;
  }
>;

type Locations = typeof SAMPLING_LOCATIONS;

/** The property names a schema definition declares. */
type DefinitionProperties<
  TSchema,
  TDefinition extends string,
> = TSchema extends { $defs: Record<TDefinition, { properties: infer TProps }> }
  ? keyof TProps
  : never;

/** The property names every one of a provider's schemas declares. */
type ProviderProperties<TProvider extends BYOKProvider> = {
  [TSchema in keyof Locations[TProvider]["schemas"]]: DefinitionProperties<
    Locations[TProvider]["schemas"][TSchema],
    Locations[TProvider]["definition"]
  >;
}[keyof Locations[TProvider]["schemas"]];

/** The sampling fields a provider's vendored request schemas accept. */
type SchemaAcceptedSamplingField<TProvider extends BYOKProvider> = {
  [
    TField in SamplingField
  ]: (typeof WIRE_NAMES)[Locations[TProvider]["wire"]][TField] extends ProviderProperties<TProvider>
    ? TField
    : never;
}[SamplingField];

type SchemaAcceptedSamplingFields = {
  readonly [
    TProvider in BYOKProvider
  ]: readonly SchemaAcceptedSamplingField<TProvider>[];
};

const REF_PREFIX = "#/$defs/";

const definitionOf = (schema: unknown, name: string): unknown => {
  const definitions = isRecord(schema) ? schema["$defs"] : undefined;
  return isRecord(definitions) && Object.hasOwn(definitions, name)
    ? definitions[name]
    : panic(`The schema has no definition ${name}`);
};

/**
 * The properties `node` declares, following `$ref` and merging `allOf`, so a
 * definition composed from others reads as the request does.
 */
const propertiesOf = (
  schema: unknown,
  node: unknown,
): ReadonlyMap<string, unknown> => {
  const properties = new Map<string, unknown>();
  if (!isRecord(node)) {
    return properties;
  }
  const ref = node["$ref"];
  const members = [
    ...(typeof ref === "string"
      ? [
          ref.startsWith(REF_PREFIX)
            ? definitionOf(schema, ref.slice(REF_PREFIX.length))
            : panic(`Unsupported schema reference ${ref}`),
        ]
      : []),
    ...(isUnknownArray(node["allOf"]) ? node["allOf"] : []),
  ];
  for (const member of members) {
    for (const [name, value] of propertiesOf(schema, member)) {
      properties.set(name, value);
    }
  }
  const own = node["properties"];
  if (isRecord(own)) {
    for (const [name, value] of Object.entries(own)) {
      properties.set(name, value);
    }
  }
  return properties;
};

describe("provider sampling fields", () => {
  test("every provider lists only sampling fields its request schema accepts", () => {
    expectTypeOf(
      PROVIDER_SAMPLING_FIELDS,
    ).toExtend<SchemaAcceptedSamplingFields>();
    // The derivation reaches the schemas: a field a schema lacks is refused.
    expectTypeOf<"top_k">().not.toExtend<
      SchemaAcceptedSamplingField<"bedrock">
    >();
    expectTypeOf<"temperature">().toExtend<
      SchemaAcceptedSamplingField<"openai">
    >();

    for (const provider of TANSTACK_AI_PROVIDERS) {
      const { schemas, definition, container, wire } =
        SAMPLING_LOCATIONS[provider];
      const declared: readonly SamplingField[] =
        PROVIDER_SAMPLING_FIELDS[provider];
      for (const [id, schema] of Object.entries(schemas)) {
        const definitionProperties = propertiesOf(
          schema,
          definitionOf(schema, definition),
        );
        // The named definition is where the request carries the fields.
        const requestProperties = propertiesOf(schema, schema);
        const carrier =
          container === null
            ? requestProperties
            : propertiesOf(
                schema,
                requestProperties.get(container) ??
                  panic(`${id}: the request has no ${container} property`),
              );
        for (const name of definitionProperties.keys()) {
          expect(carrier.has(name), `${id}: ${name} in the request`).toBe(true);
        }
        const accepted = SAMPLING_FIELDS.filter((field) =>
          definitionProperties.has(WIRE_NAMES[wire][field]),
        );
        for (const field of declared) {
          expect(accepted, `${id} accepts ${field}`).toContain(field);
        }
      }
    }
  });
});
