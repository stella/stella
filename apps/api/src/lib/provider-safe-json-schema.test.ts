import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { TANSTACK_AI_PROVIDERS } from "@stll/ai-catalog";
import { assertProperty } from "@stll/property-testing";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import {
  ANNOTATION_JSON_SCHEMA_KEYWORDS,
  projectBoundedJsonSchema,
  projectToProviderSafeJsonSchema,
  PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS,
  providerSafeJsonSchemaOptionsForTanStackProvider,
  SERVICE_SCHEMA_MAX_SIZE,
  VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS,
} from "@/api/lib/provider-safe-json-schema";
import {
  projectSchemaInputJsonSchema,
  toTanStackValibotSchema,
} from "@/api/lib/tanstack-ai-schema";

const PROVIDER_SAFE_KEYWORDS = new Set<string>(
  PROVIDER_SAFE_JSON_SCHEMA_KEYWORDS,
);

const collectKeywords = (
  node: unknown,
  keywords = new Set<string>(),
): Set<string> => {
  if (Array.isArray(node)) {
    for (const entry of node) {
      collectKeywords(entry, keywords);
    }
    return keywords;
  }
  if (typeof node !== "object" || node === null) {
    return keywords;
  }

  for (const [key, value] of Object.entries(node)) {
    keywords.add(key);
    collectKeywords(value, keywords);
  }
  return keywords;
};

const collectProjectedSchemaKeywords = (
  node: unknown,
  keywords = new Set<string>(),
  parentKeyword: string | null = null,
): Set<string> => {
  if (Array.isArray(node)) {
    for (const entry of node) {
      collectProjectedSchemaKeywords(entry, keywords, parentKeyword);
    }
    return keywords;
  }
  if (typeof node !== "object" || node === null) {
    return keywords;
  }

  for (const [key, value] of Object.entries(node)) {
    if (parentKeyword !== "properties") {
      keywords.add(key);
    }
    collectProjectedSchemaKeywords(value, keywords, key);
  }
  return keywords;
};

const assertOnlyProviderSafeKeywords = (schema: Record<string, unknown>) => {
  for (const keyword of collectProjectedSchemaKeywords(schema)) {
    expect(PROVIDER_SAFE_KEYWORDS.has(keyword)).toBe(true);
  }
};

const schemaPropertyName = fc.constantFrom(
  "query",
  "limit",
  "mode",
  "kind",
  "__proto__",
  "constructor",
  "toString",
);

const jsonSchemaLiteral = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.integer({ min: -20, max: 20 }),
  fc.boolean(),
  fc.constant(null),
);

const scalarSchema = fc.oneof(
  fc.constant({ type: "string" }),
  fc.constant({ type: "number" }),
  fc.constant({ type: "boolean" }),
  fc.record({
    enum: fc.array(jsonSchemaLiteral, { minLength: 1, maxLength: 4 }),
  }),
  fc.record({
    const: jsonSchemaLiteral,
    type: fc.constantFrom("string", "number", "boolean"),
  }),
);

const objectSchema = fc
  .dictionary(schemaPropertyName, scalarSchema, { minKeys: 1, maxKeys: 4 })
  .map((properties) => ({
    type: "object",
    properties,
    propertyNames: { type: "string" },
    required: Object.keys(properties).slice(0, 2),
  }));

const schemaWithComposition = fc.oneof(
  scalarSchema,
  objectSchema,
  scalarSchema.map((schema) => ({
    anyOf: [schema, { type: "null" }, { const: null }, { enum: [null] }],
  })),
  objectSchema.map((schema) => ({
    allOf: [
      schema,
      {
        additionalProperties: false,
      },
    ],
  })),
  scalarSchema.map((schema) => ({
    oneOf: [schema, { type: "number", exclusiveMinimum: 0 }],
  })),
);

// Roots that constrain nothing once projected: annotations the subset keeps and
// keywords it drops, in every combination including none of them.
const schemaWithoutConstraints = fc.record(
  {
    title: fc.string({ maxLength: 12 }),
    description: fc.string({ maxLength: 12 }),
    default: jsonSchemaLiteral,
    example: jsonSchemaLiteral,
    $schema: fc.constant("https://json-schema.org/draft/2020-12/schema"),
    $comment: fc.string({ maxLength: 12 }),
    propertyNames: fc.constant({ type: "string" }),
  },
  { requiredKeys: [] },
);

const projectableSchema = fc.oneof(
  schemaWithComposition,
  schemaWithoutConstraints,
);

describe("projectToProviderSafeJsonSchema", () => {
  test("selects explicit schema dialects for provider adapters", () => {
    expect(
      providerSafeJsonSchemaOptionsForTanStackProvider(
        "google",
        "structured-output",
      ),
    ).toEqual({
      enumValueStrategy: "string-only",
      nullUnionStrategy: "openapi",
      valueConstraintStrategy: "omit",
    });
    expect(
      providerSafeJsonSchemaOptionsForTanStackProvider("google", "tool"),
    ).toEqual({
      enumValueStrategy: "string-only",
      nullUnionStrategy: "openapi",
      valueConstraintStrategy: "preserve",
    });
    expect(
      providerSafeJsonSchemaOptionsForTanStackProvider("openrouter", "tool"),
    ).toEqual({
      enumValueStrategy: "string-only",
      nullUnionStrategy: "json-schema",
      valueConstraintStrategy: "preserve",
    });
    expect(
      providerSafeJsonSchemaOptionsForTanStackProvider(
        "openai",
        "structured-output",
      ),
    ).toEqual({
      enumValueStrategy: "json-schema",
      nullUnionStrategy: "json-schema",
      valueConstraintStrategy: "omit",
    });
  });

  test("omits value constraints from every provider's structured output", () => {
    for (const provider of TANSTACK_AI_PROVIDERS) {
      expect(
        providerSafeJsonSchemaOptionsForTanStackProvider(
          provider,
          "structured-output",
        ).valueConstraintStrategy,
      ).toBe("omit");
      expect(
        providerSafeJsonSchemaOptionsForTanStackProvider(provider, "tool")
          .valueConstraintStrategy,
      ).toBe("preserve");
    }
  });

  test("drops every allowlisted value constraint under the omit strategy", () => {
    const constrained = {
      type: "object",
      properties: Object.fromEntries(
        VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS.map((keyword, index) => [
          `field${String(index)}`,
          { type: "string", [keyword]: 4 },
        ]),
      ),
    };

    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      constrained,
      { valueConstraintStrategy: "omit" },
    );

    const projectedKeywords = collectKeywords(schema);
    for (const [
      index,
      keyword,
    ] of VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS.entries()) {
      expect(projectedKeywords.has(keyword)).toBe(false);
      expect(droppedKeywords).toContain(
        `properties.field${String(index)}.${keyword}`,
      );
    }
  });

  test("preserves every omitted bound as guidance without changing authored descriptions", async () => {
    const boundCases = {
      minimum: { type: "number", guidance: "Minimum value (inclusive)" },
      maximum: { type: "number", guidance: "Maximum value (inclusive)" },
      minItems: { type: "array", guidance: "Minimum number of items" },
      maxItems: { type: "array", guidance: "Maximum number of items" },
      minLength: {
        type: "string",
        guidance: "Minimum string length in characters",
      },
      maxLength: {
        type: "string",
        guidance: "Maximum string length in characters",
      },
    } as const satisfies Record<
      (typeof VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS)[number],
      { type: string; guidance: string }
    >;

    await assertProperty(
      "preserves every omitted bound as guidance without changing authored descriptions",
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.option(fc.string(), { nil: undefined }),
        (bound, description) => {
          for (const keyword of VALUE_CONSTRAINT_JSON_SCHEMA_KEYWORDS) {
            const { type, guidance } = boundCases[keyword];
            const field = {
              type,
              ...(type === "array" ? { items: { type: "string" } } : {}),
              ...(description === undefined ? {} : { description }),
              [keyword]: bound,
            };
            const input = { type: "object", properties: { field } };
            const options = { valueConstraintStrategy: "omit" } as const;
            const projected = projectToProviderSafeJsonSchema(input, options);
            const expectedDescription = `${guidance}: ${String(bound)}.`;
            const expectedField = {
              type,
              ...(type === "array" ? { items: { type: "string" } } : {}),
              description:
                description === undefined
                  ? expectedDescription
                  : `${description}\n${expectedDescription}`,
            };

            expect(projected.schema).toEqual({
              type: "object",
              properties: { field: expectedField },
            });
            expect(projected.droppedKeywords).toEqual([
              `properties.field.${keyword}`,
            ]);
            expect(
              projectToProviderSafeJsonSchema(projected.schema, options),
            ).toEqual({ schema: projected.schema, droppedKeywords: [] });
            expect(
              projectToProviderSafeJsonSchema(input, {
                valueConstraintStrategy: "preserve",
              }),
            ).toEqual({ schema: input, droppedKeywords: [] });
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  test("describes the tighter bounds after combining allOf branches", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "array",
        description: "Supporting evidence.",
        items: { type: "string" },
        allOf: [{ minItems: 1, maxItems: 10 }, { maxItems: 4 }],
      },
      { valueConstraintStrategy: "omit" },
    );

    expect(schema).toEqual({
      type: "array",
      description:
        "Supporting evidence.\nMinimum number of items: 1.\nMaximum number of items: 4.",
      items: { type: "string" },
    });
    expect(droppedKeywords).toEqual(["minItems", "maxItems"]);
    expect(
      projectToProviderSafeJsonSchema(schema, {
        valueConstraintStrategy: "omit",
      }),
    ).toEqual({ schema, droppedKeywords: [] });
  });

  test("keeps structured-output array bounds local to the app", () => {
    const evidenceSchema = v.strictObject({
      source: v.string(),
      locator: v.string(),
    });
    const sourceSchema = v.strictObject({
      entries: v.pipe(
        v.array(
          v.strictObject({
            heading: v.string(),
            status: v.picklist(["accepted", "needs-work", "not-applicable"]),
            explanation: v.string(),
            primaryEvidence: v.pipe(v.array(evidenceSchema), v.maxLength(8)),
            secondaryEvidence: v.pipe(v.array(evidenceSchema), v.maxLength(8)),
            suggestedRevision: v.nullable(v.string()),
          }),
        ),
        v.minLength(1),
        v.maxLength(200),
      ),
    });
    for (const provider of TANSTACK_AI_PROVIDERS) {
      const providerSchema = convertSchemaToJsonSchema(
        toTanStackValibotSchema(
          sourceSchema,
          providerSafeJsonSchemaOptionsForTanStackProvider(
            provider,
            "structured-output",
          ),
        ),
      );

      expect(providerSchema).toBeDefined();
      const providerKeywords = collectProjectedSchemaKeywords(providerSchema);
      expect(providerKeywords.has("minItems")).toBe(false);
      expect(providerKeywords.has("maxItems")).toBe(false);
    }

    expect(() => v.parse(sourceSchema, { entries: [] })).toThrow(
      "Invalid length: Expected >=1 but received 0",
    );

    const tooManyEntries = {
      entries: Array.from({ length: 201 }, (_, index) => ({
        heading: `Section ${String(index + 1)}`,
        status: "accepted",
        explanation: "Synthetic review note.",
        primaryEvidence: [],
        secondaryEvidence: [],
        suggestedRevision: null,
      })),
    };
    expect(() => v.parse(sourceSchema, tooManyEntries)).toThrow(
      "Invalid length: Expected <=200 but received 201",
    );
  });

  test("drops propertyNames from the fill_template repro while keeping additionalProperties", () => {
    const input = {
      type: "object",
      properties: {
        templateId: { type: "string" },
        values: {
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: {},
        },
      },
      required: ["templateId", "values"],
    };

    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(input);

    expect(collectKeywords(schema).has("propertyNames")).toBe(false);
    expect(droppedKeywords).toContain("properties.values.propertyNames");

    expect(schema).toEqual({
      type: "object",
      properties: {
        templateId: { type: "string" },
        values: { type: "object", additionalProperties: {} },
      },
      required: ["templateId", "values"],
    });
  });

  test("lowers const to enum", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "string",
      const: "cz",
    });

    expect(schema).toEqual({ type: "string", enum: ["cz"] });
    expect(droppedKeywords).toEqual([]);
  });

  test("lowers null const to null type for JSON Schema providers", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        const: null,
      },
      { nullUnionStrategy: "json-schema" },
    );

    expect(schema).toEqual({ type: "null" });
    expect(droppedKeywords).toEqual([]);
  });

  test("preserves the inferred boolean type when dropping a const constraint", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      const: true,
    });

    expect(schema).toEqual({ type: "boolean" });
    expect(droppedKeywords).toEqual(["const"]);
  });

  test("projects numeric literals without weakening local tool validation", async () => {
    const sourceInputSchema = toTanStackToolSchema(
      v.strictObject({ count: v.literal(7) }),
    );
    const inputSchema = projectSchemaInputJsonSchema(sourceInputSchema, {
      nullUnionStrategy: "openapi",
    });

    expect(inputSchema).toHaveProperty(
      "~standard.validate",
      sourceInputSchema["~standard"].validate,
    );
    const invalidResult = await sourceInputSchema["~standard"].validate({
      count: 8,
    });
    expect(invalidResult.issues).toBeDefined();
    expect(convertSchemaToJsonSchema(inputSchema)).toEqual({
      type: "object",
      properties: {
        count: { type: "number" },
      },
      required: ["count"],
      additionalProperties: false,
    });
  });

  test("records const when enum already carries the allowed values", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "string",
      const: "cz",
      enum: ["cz", "sk"],
    });

    expect(schema).toEqual({ type: "string", enum: ["cz", "sk"] });
    expect(droppedKeywords).toEqual(["const"]);
  });

  test("preserves enum literals for JSON Schema providers", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        enum: ["ready", true, null, 1],
      },
      { nullUnionStrategy: "json-schema" },
    );

    expect(schema).toEqual({ enum: ["ready", true, null, 1] });
    expect(droppedKeywords).toEqual([]);
  });

  test("filters enum literals that OpenAPI provider schemas do not support", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        enum: ["ready", true, null, 1],
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({ enum: ["ready"], nullable: true });
    expect(droppedKeywords).toEqual(["enum[1]", "enum[3]"]);
  });

  test("applies string-only enums independently of the null dialect", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "number",
        enum: [7],
      },
      {
        enumValueStrategy: "string-only",
        nullUnionStrategy: "json-schema",
      },
    );

    expect(schema).toEqual({ type: "number" });
    expect(droppedKeywords).toEqual(["enum[0]"]);
  });

  test("property: empty string enums remain admissible for Google-compatible providers", async () => {
    await assertProperty(
      "property: empty string enums remain admissible for Google-compatible providers",
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 12 }), { maxLength: 4 }),
        fc.constantFrom("google", "openrouter"),
        fc.constantFrom("tool", "structured-output" as const),
        (otherValues, provider, purpose) => {
          const options = providerSafeJsonSchemaOptionsForTanStackProvider(
            provider,
            purpose,
          );
          for (const literal of [
            { const: "" },
            { enum: ["", ...otherValues] },
          ]) {
            const input = { type: "string", ...literal };
            const projected = projectToProviderSafeJsonSchema(input, options);
            expect(projected.schema).toEqual({ type: "string" });
            expect(projected.droppedKeywords).toContain("enum");
            expect(
              projectToProviderSafeJsonSchema(projected.schema, options),
            ).toEqual({
              schema: projected.schema,
              droppedKeywords: [],
            });
            expect(projectToProviderSafeJsonSchema(input).schema).toEqual({
              type: "string",
              enum: "enum" in literal ? literal.enum : [""],
            });
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  test.each(["google", "openrouter"])(
    "%s keeps empty-literal validation local",
    async (provider) => {
      const source = toTanStackToolSchema(
        v.strictObject({ text: v.literal("") }),
      );
      const projected = projectSchemaInputJsonSchema(
        source,
        providerSafeJsonSchemaOptionsForTanStackProvider(provider, "tool"),
      );
      expect(convertSchemaToJsonSchema(projected)).toHaveProperty(
        "properties.text",
        { type: "string" },
      );
      expect(projected).toHaveProperty(
        "~standard.validate",
        source["~standard"].validate,
      );
      const validResult = await source["~standard"].validate({ text: "" });
      expect(validResult.issues).toBeUndefined();
      expect(validResult).toMatchObject({ value: { text: "" } });
      expect(
        (await source["~standard"].validate({ text: "replacement" })).issues,
      ).toBeDefined();
    },
  );

  test("lowers oneOf to anyOf and recurses into branches", () => {
    const { schema } = projectToProviderSafeJsonSchema({
      oneOf: [
        { type: "object", properties: { a: { type: "string", const: "x" } } },
        { type: "number", exclusiveMinimum: 0 },
      ],
    });

    expect(schema).toEqual({
      anyOf: [
        {
          type: "object",
          properties: { a: { type: "string", enum: ["x"] } },
        },
        { type: "number" },
      ],
    });
    expect(collectKeywords(schema).has("oneOf")).toBe(false);
    expect(collectKeywords(schema).has("exclusiveMinimum")).toBe(false);
  });

  test("merges compatible allOf object constraints before projection", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "object",
      required: ["query"],
      allOf: [
        {
          properties: {
            query: { type: "string", minLength: 1 },
          },
        },
        {
          properties: {
            limit: { type: "number", minimum: 1 },
          },
          required: ["limit"],
        },
      ],
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "number", minimum: 1 },
      },
      required: ["query", "limit"],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test.each(["__proto__", "constructor", "toString", "ordinary"])(
    "allOf retains and refines the own property %s",
    (key) => {
      const source = {
        type: "object",
        properties: { retained: { type: "boolean" } },
        allOf: [
          { properties: { [key]: { type: "string", maxLength: 10 } } },
          {
            properties: { [key]: { minLength: 2, maxLength: 8 } },
            required: [key],
          },
        ],
      };
      const before = JSON.stringify(source);
      const { schema, droppedKeywords } =
        projectToProviderSafeJsonSchema(source);
      expect(schema).toEqual({
        type: "object",
        properties: {
          retained: { type: "boolean" },
          [key]: { type: "string", maxLength: 8, minLength: 2 },
        },
        required: [key],
      });
      expect(Object.keys(schema["properties"] ?? {})).toEqual([
        "retained",
        key,
      ]);
      expect(Object.getPrototypeOf(schema["properties"])).toBe(
        Object.prototype,
      );
      expect(droppedKeywords).toEqual([]);
      expect(JSON.stringify(source)).toBe(before);
    },
  );

  test.each(["__proto__", "constructor", "toString", "ordinary", "a/b", "a~b"])(
    "local references resolve only the own %s definition",
    (key) => {
      const pointer = key.replaceAll("~", "~0").replaceAll("/", "~1");
      const definition = { type: "string", minLength: 2 };
      const definitions = { [key]: definition };
      const source = {
        type: "object",
        $defs: definitions,
        properties: { value: { $ref: `#/$defs/${pointer}` } },
      };
      expect(projectToProviderSafeJsonSchema(source)).toEqual({
        schema: { type: "object", properties: { value: definition } },
        droppedKeywords: ["$defs", "properties.value.$ref"],
      });

      const inheritedDefinitions = {};
      Object.setPrototypeOf(inheritedDefinitions, definitions);
      expect(
        projectToProviderSafeJsonSchema({
          ...source,
          $defs: inheritedDefinitions,
        }),
      ).toEqual({
        schema: { type: "object", properties: { value: {} } },
        droppedKeywords: ["$defs", "properties.value.$ref"],
      });
      expect(Object.getPrototypeOf(inheritedDefinitions)).toBe(definitions);
      expect(Object.keys(inheritedDefinitions)).toEqual([]);
      expect(definition).toEqual({ type: "string", minLength: 2 });
    },
  );

  test("merges allOf property refinements before projection", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "object",
      properties: {
        query: { type: "string" },
      },
      allOf: [
        {
          properties: {
            query: { minLength: 1 },
          },
          required: ["query"],
        },
      ],
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
      },
      required: ["query"],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("keeps merging allOf branches when additionalProperties false is stricter", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "object",
      additionalProperties: false,
      allOf: [
        {
          additionalProperties: { type: "string" },
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
        },
      ],
    });

    expect(schema).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("projects allOf branches before merging their constraints", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "object",
        allOf: [{ $ref: "#/$defs/base" }],
        $defs: {
          base: {
            properties: {
              kind: { const: "lookup" },
              mode: { enum: ["auto", null] },
            },
            required: ["kind"],
          },
        },
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      type: "object",
      properties: {
        kind: { type: "string", enum: ["lookup"] },
        mode: { enum: ["auto"], nullable: true },
      },
      required: ["kind"],
    });
    expect(droppedKeywords).toEqual(["allOf[0].$ref", "$defs"]);
  });

  test("preserves nullable type arrays for JSON Schema providers", () => {
    const { schema } = projectToProviderSafeJsonSchema(
      {
        type: ["string", "null"],
        description: "maybe a string",
      },
      { nullUnionStrategy: "json-schema" },
    );

    expect(schema).toEqual({
      anyOf: [
        { type: "string", description: "maybe a string" },
        { type: "null", description: "maybe a string" },
      ],
    });
  });

  test.each(["json-schema", "openapi"] as const)(
    "a branch description preserves nullable input constraints in %s",
    (nullUnionStrategy) => {
      const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
        {
          description: "Pass null to clear.",
          anyOf: [
            { type: "string", pattern: "^x+$", description: "Which item." },
            { type: "null" },
          ],
        },
        { nullUnionStrategy },
      );
      const text = {
        type: "string",
        pattern: "^x+$",
        description: "Pass null to clear.\nWhich item.",
      };
      expect(schema).toEqual(
        nullUnionStrategy === "openapi"
          ? { ...text, nullable: true }
          : {
              anyOf: [
                text,
                { type: "null", description: "Pass null to clear." },
              ],
            },
      );
      expect(droppedKeywords).toEqual([]);
    },
  );

  test("lowers nullable anyOf branches to nullable: true in OpenAPI mode", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
        description: "optional instructions",
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      type: "string",
      minLength: 1,
      description: "optional instructions",
      nullable: true,
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("treats null literal anyOf branches as nullable in OpenAPI mode", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        anyOf: [
          { type: "string", minLength: 1 },
          { const: null },
          { enum: [null] },
        ],
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      type: "string",
      minLength: 1,
      nullable: true,
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("preserves literal-null branches across JSON Schema then OpenAPI projection", () => {
    const jsonSchemaPass = projectToProviderSafeJsonSchema(
      {
        anyOf: [{ type: "string", minLength: 1 }, { const: null }],
      },
      { nullUnionStrategy: "json-schema" },
    );
    const openApiPass = projectToProviderSafeJsonSchema(jsonSchemaPass.schema, {
      nullUnionStrategy: "openapi",
    });

    expect(jsonSchemaPass.schema).toEqual({
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
    });
    expect(openApiPass.schema).toEqual({
      type: "string",
      minLength: 1,
      nullable: true,
    });
    expect(jsonSchemaPass.droppedKeywords).toEqual([]);
    expect(openApiPass.droppedKeywords).toEqual([]);
  });

  test("merges parent object constraints into anyOf branches without clobbering branch refinements", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "object",
        properties: {
          mode: { type: "string" },
          query: { type: "string" },
        },
        required: ["query"],
        anyOf: [
          {
            properties: {
              query: { minLength: 3 },
            },
            required: ["mode"],
          },
        ],
      },
      { nullUnionStrategy: "json-schema" },
    );

    expect(schema).toEqual({
      anyOf: [
        {
          type: "object",
          properties: {
            mode: { type: "string" },
            query: { type: "string", minLength: 3 },
          },
          required: ["query", "mode"],
        },
      ],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("preserves parent operation constraints when an anyOf refinement is disjoint", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["replaceBlock", "deleteBlock"],
          },
        },
        required: ["type"],
        additionalProperties: false,
        anyOf: [
          {
            properties: {
              type: { enum: ["insertAfterBlock", "insertBeforeBlock"] },
            },
          },
          {
            properties: {
              type: { enum: ["replaceBlock"] },
            },
          },
        ],
      },
      { nullUnionStrategy: "json-schema" },
    );

    expect(schema).toEqual({
      anyOf: [
        {
          type: "object",
          properties: {
            type: {
              type: "string",
              enum: ["replaceBlock", "deleteBlock"],
            },
          },
          required: ["type"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            type: { type: "string", enum: ["replaceBlock"] },
          },
          required: ["type"],
          additionalProperties: false,
        },
      ],
    });
    expect(droppedKeywords).toEqual(["anyOf[0]"]);
  });

  test.each([1, 2])(
    "reports source indices after filtering null branches (%i refinements)",
    (count) => {
      const { droppedKeywords } = projectToProviderSafeJsonSchema(
        {
          type: "object",
          properties: { kind: { type: "string", enum: ["allowed"] } },
          anyOf: [
            { type: "null" },
            ...Array.from({ length: count }, () => ({
              properties: { kind: { enum: ["excluded"] } },
            })),
          ],
        },
        { nullUnionStrategy: "openapi" },
      );
      expect(droppedKeywords).toEqual(
        Array.from({ length: count }, (_, index) => `anyOf[${index + 1}]`),
      );
    },
  );

  test("merges parent object constraints before collapsing nullable OpenAPI anyOf branches", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "object",
        properties: {
          query: { type: "string" },
        },
        required: ["query"],
        anyOf: [
          {
            properties: {
              query: { minLength: 3 },
            },
          },
          { const: null },
        ],
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      type: "object",
      properties: {
        query: { type: "string", minLength: 3 },
      },
      required: ["query"],
      nullable: true,
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("lowers a scalar null type to nullable: true in OpenAPI mode", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: "null",
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({ nullable: true });
    expect(droppedKeywords).toEqual([]);
  });

  test("lowers a multi-type union with null in OpenAPI mode", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        type: ["null", "string", "number"],
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      anyOf: [
        { type: "string", nullable: true },
        { type: "number", nullable: true },
      ],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("lowers a bare type union to anyOf", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: ["string", "number"],
    });

    expect(schema).toEqual({
      anyOf: [{ type: "string" }, { type: "number" }],
    });
    expect(droppedKeywords).toEqual([]);
  });

  test("drops unsupported type values", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: ["uuid", "string", 1],
    });

    expect(schema).toEqual({ type: "string" });
    expect(droppedKeywords).toEqual(["type[0]", "type[2]"]);
  });

  test("re-enters lowerings after collapsing a nullable anyOf branch in OpenAPI mode", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema(
      {
        anyOf: [
          {
            type: ["string", "number"],
            propertyNames: { type: "string" },
          },
          { type: "null" },
        ],
      },
      { nullUnionStrategy: "openapi" },
    );

    expect(schema).toEqual({
      anyOf: [
        { type: "string", nullable: true },
        { type: "number", nullable: true },
      ],
    });
    expect(droppedKeywords).toEqual([
      "anyOf[0].propertyNames",
      "anyOf[1].propertyNames",
    ]);
  });

  test("recurses through items and anyOf", () => {
    const { schema } = projectToProviderSafeJsonSchema({
      type: "array",
      items: {
        anyOf: [
          { type: "string", pattern: "^a", propertyNames: { type: "string" } },
          { type: "integer", minimum: 0 },
        ],
      },
    });

    expect(collectKeywords(schema).has("propertyNames")).toBe(false);
    expect(schema).toEqual({
      type: "array",
      items: {
        anyOf: [
          { type: "string", pattern: "^a" },
          { type: "integer", minimum: 0 },
        ],
      },
    });
  });

  test("collapses tuple-form items to a single provider-safe schema", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "array",
      items: [{ type: "string", propertyNames: {} }, { type: "number" }],
    });

    expect(schema).toEqual({
      type: "array",
      items: {
        anyOf: [{ type: "string" }, { type: "number" }],
      },
    });
    expect(droppedKeywords).toEqual(["items", "items[0].propertyNames"]);
  });

  test("normalizes boolean schema nodes before returning them", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "object",
      properties: {
        allowed: true,
        forbidden: false,
      },
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        allowed: {},
        forbidden: {},
      },
    });
    expect(droppedKeywords).toEqual(["properties.forbidden"]);
  });

  test("dereferences local definitions before dropping unsupported ref keywords", () => {
    const { schema, droppedKeywords } = projectToProviderSafeJsonSchema({
      type: "object",
      properties: {
        id: { $ref: "#/$defs/Id" },
      },
      $defs: {
        Id: { type: "string", minLength: 1 },
      },
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
      },
    });
    expect(droppedKeywords).toEqual(["properties.id.$ref", "$defs"]);
  });

  test("is idempotent: projecting a projected schema drops nothing", () => {
    const input = {
      type: "object",
      properties: {
        values: {
          type: "object",
          propertyNames: { type: "string" },
          additionalProperties: {},
        },
      },
      required: ["values"],
    };

    const once = projectToProviderSafeJsonSchema(input);
    const twice = projectToProviderSafeJsonSchema(once.schema);

    expect(twice.droppedKeywords).toEqual([]);
    expect(twice.schema).toEqual(once.schema);
  });

  test("projects the valibot v.record shape through the tool funnel", () => {
    const inputSchema = toTanStackToolSchema(
      v.strictObject({ values: v.record(v.string(), v.unknown()) }),
    );

    const serialized = convertSchemaToJsonSchema(inputSchema);

    expect(collectKeywords(serialized).has("propertyNames")).toBe(false);
  });

  test("property: projection only emits provider-safe schema keywords", async () => {
    await assertProperty(
      "property: projection only emits provider-safe schema keywords",
      fc.property(
        projectableSchema,
        fc.constantFrom("json-schema", "openapi" as const),
        (input, nullUnionStrategy) => {
          const { schema } = projectToProviderSafeJsonSchema(input, {
            nullUnionStrategy,
          });

          assertOnlyProviderSafeKeywords(schema);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("gives a root left without a shape an object type", () => {
    for (const input of [
      {},
      { $schema: "https://json-schema.org/draft/2020-12/schema" },
      { propertyNames: { type: "string" } },
      { title: "Arguments", description: "Takes no arguments" },
    ]) {
      expect(projectToProviderSafeJsonSchema(input).schema).toMatchObject({
        type: "object",
      });
    }
  });

  test("property: no projected root is left holding only annotations", async () => {
    const annotations = new Set<string>(ANNOTATION_JSON_SCHEMA_KEYWORDS);

    await assertProperty(
      "property: no projected root is left holding only annotations",
      fc.property(
        projectableSchema,
        fc.constantFrom("json-schema", "openapi" as const),
        (input, nullUnionStrategy) => {
          const { schema } = projectToProviderSafeJsonSchema(input, {
            nullUnionStrategy,
          });

          expect(
            Object.keys(schema).some((keyword) => !annotations.has(keyword)),
          ).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("property: projecting an already projected schema is stable", async () => {
    await assertProperty(
      "property: projecting an already projected schema is stable",
      fc.property(
        projectableSchema,
        fc.constantFrom("json-schema", "openapi" as const),
        (input, nullUnionStrategy) => {
          const first = projectToProviderSafeJsonSchema(input, {
            nullUnionStrategy,
          });
          const second = projectToProviderSafeJsonSchema(first.schema, {
            nullUnionStrategy,
          });

          expect(second.schema).toEqual(first.schema);
          expect(second.droppedKeywords).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });

  test("property: a union with a branch that accepts everything projects as its siblings alone", async () => {
    await assertProperty(
      "property: a union with a branch that accepts everything projects as its siblings alone",
      fc.property(
        objectSchema,
        objectSchema,
        fc.constantFrom<unknown>(
          {},
          true,
          { not: { required: ["left"] } },
          { $comment: "no constraint" },
        ),
        fc.boolean(),
        fc.constantFrom("json-schema", "openapi" as const),
        (base, refinement, open, openFirst, nullUnionStrategy) => {
          const union = openFirst ? [open, refinement] : [refinement, open];
          const alone = projectToProviderSafeJsonSchema(base, {
            nullUnionStrategy,
          });

          for (const keyword of ["anyOf", "oneOf"]) {
            const { droppedKeywords, schema } = projectToProviderSafeJsonSchema(
              { ...base, [keyword]: union },
              { nullUnionStrategy },
            );
            expect(schema).toEqual(alone.schema);
            expect(droppedKeywords).toContain("anyOf");
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("keeps a union whose siblings hold no shape of their own", () => {
    const project = (input: Record<string, unknown>) =>
      projectToProviderSafeJsonSchema(input, { nullUnionStrategy: "openapi" })
        .schema;

    expect(
      project({ description: "Any value.", anyOf: [{}, { type: "null" }] }),
    ).toEqual({ description: "Any value.", nullable: true });
    expect(
      project({ type: "unknown", anyOf: [{}, { type: "string" }] }),
    ).toHaveProperty("anyOf");
  });

  test.each([
    { allOf: [{ anyOf: [{ required: ["x"] }, { required: ["y"] }] }] },
    { oneOf: [{ required: ["x"] }, { required: ["y"] }] },
  ])("a union that accepts everything leaves %j in force", (sibling) => {
    const { schema } = projectToProviderSafeJsonSchema({
      type: "object",
      ...sibling,
      anyOf: [{}, { required: ["z"] }],
    });

    expect(JSON.stringify(schema)).toContain('"required":["x"]');
  });

  test("property: OpenAPI enum nulls become nullable instead of disappearing", async () => {
    await assertProperty(
      "property: OpenAPI enum nulls become nullable instead of disappearing",
      fc.property(
        fc.array(fc.oneof(fc.string({ maxLength: 8 }), fc.integer()), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.boolean(),
        (values, includeUnsupportedBoolean) => {
          const enumValues = includeUnsupportedBoolean
            ? [...values, null, true]
            : [...values, null];
          const { schema } = projectToProviderSafeJsonSchema(
            { enum: enumValues },
            { nullUnionStrategy: "openapi" },
          );

          expect(schema["nullable"]).toBe(true);
          const stringValues = values.filter(
            (value): value is string => typeof value === "string",
          );
          expect(schema["enum"]).toEqual(
            stringValues.length === 0 || stringValues.includes("")
              ? undefined
              : stringValues,
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  test("property: compatible allOf property refinements survive projection", async () => {
    await assertProperty(
      "property: compatible allOf property refinements survive projection",
      fc.property(
        schemaPropertyName,
        fc.integer({ min: 1, max: 20 }),
        fc.boolean(),
        (propertyName, minLength, closeObject) => {
          const { schema } = projectToProviderSafeJsonSchema({
            type: "object",
            additionalProperties: !closeObject,
            properties: {
              [propertyName]: { type: "string" },
            },
            allOf: [
              {
                additionalProperties: { type: "string" },
                properties: {
                  [propertyName]: { minLength },
                },
                required: [propertyName],
              },
            ],
          });

          expect(schema).toEqual({
            type: "object",
            additionalProperties: closeObject ? false : { type: "string" },
            properties: {
              [propertyName]: { type: "string", minLength },
            },
            required: [propertyName],
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  test("property: OpenAPI nullable allOf object wrappers keep property contracts", async () => {
    await assertProperty(
      "property: OpenAPI nullable allOf object wrappers keep property contracts",
      fc.property(
        schemaPropertyName,
        fc.integer({ min: 1, max: 20 }),
        (propertyName, minLength) => {
          const { schema } = projectToProviderSafeJsonSchema(
            {
              type: ["object", "null"],
              allOf: [
                {
                  type: "object",
                  properties: {
                    [propertyName]: { type: "string", minLength },
                  },
                  required: [propertyName],
                },
              ],
            },
            { nullUnionStrategy: "openapi" },
          );

          expect(schema).toEqual({
            type: "object",
            nullable: true,
            properties: {
              [propertyName]: { type: "string", minLength },
            },
            required: [propertyName],
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  test("property: OpenAPI nullable oneOf branches collapse to nullable schemas", async () => {
    await assertProperty(
      "property: OpenAPI nullable oneOf branches collapse to nullable schemas",
      fc.property(
        fc.constantFrom("string", "number", "boolean" as const),
        (type) => {
          const { schema } = projectToProviderSafeJsonSchema(
            {
              oneOf: [{ type }, { type: "null" }],
            },
            { nullUnionStrategy: "openapi" },
          );

          expect(schema).toEqual({ type, nullable: true });
        },
      ),
      { numRuns: 100 },
    );
  });
});

/** Definitions that each name the next one twice, and how often they are
 *  looked at. */
const doublingDefinitions = (steps: number) => {
  const looks = { count: 0 };
  const definitions = Array.from({ length: steps }, (_, step) => {
    const next = { $ref: `#/$defs/Step${step + 1}` };
    const properties = { left: next, right: next };
    return [
      `Step${step}`,
      step === steps - 1
        ? { type: "string" }
        : {
            type: "object",
            get properties() {
              looks.count += 1;
              return properties;
            },
          },
    ] as const;
  });
  return {
    looks,
    schema: {
      type: "object",
      properties: { root: { $ref: "#/$defs/Step0" } },
      $defs: Object.fromEntries(definitions),
    },
  };
};

const nullUnionStrategies = ["json-schema", "openapi"] as const;

const nested = (
  depth: number,
  around: (inner: Record<string, unknown>) => Record<string, unknown>,
) => {
  let schema: Record<string, unknown> = { type: "string" };
  for (let level = 0; level < depth; level += 1) {
    schema = around(schema);
  }
  return schema;
};

const definitionName = fc.constantFrom("A", "B", "C");

/** Schemas that name definitions, themselves included, and combine them. */
const { schema: referringSchema } = fc.letrec<{
  schema: Record<string, unknown>;
}>((tie) => ({
  schema: fc.oneof(
    { maxDepth: 3, withCrossShrink: true },
    scalarSchema,
    definitionName.map((name) => ({ $ref: `#/$defs/${name}` })),
    fc.record(
      {
        type: fc.constantFrom("object", ["object", "null"], ["string", "null"]),
        description: fc.string({ maxLength: 12 }),
        properties: fc.dictionary(schemaPropertyName, tie("schema"), {
          maxKeys: 3,
        }),
        additionalProperties: fc.oneof(fc.boolean(), tie("schema")),
        items: fc.oneof(
          tie("schema"),
          fc.array(tie("schema"), { maxLength: 2 }),
        ),
        anyOf: fc.array(tie("schema"), { minLength: 1, maxLength: 3 }),
        allOf: fc.array(tie("schema"), { minLength: 1, maxLength: 2 }),
        enum: fc.array(jsonSchemaLiteral, { minLength: 1, maxLength: 3 }),
      },
      { requiredKeys: [] },
    ),
  ),
}));

const schemaWithDefinitions = fc
  .tuple(referringSchema, referringSchema, referringSchema, referringSchema)
  .map(([root, A, B, C]) => ({ ...root, $defs: { A, B, C } }));

describe("the size of a projected tool schema", () => {
  test("is bounded where definitions name each other", () => {
    const { looks, schema } = doublingDefinitions(30);
    expect(
      projectBoundedJsonSchema(schema, { maxSize: SERVICE_SCHEMA_MAX_SIZE }),
    ).toEqual({ status: "too-large" });
    expect(looks.count).toBeGreaterThan(0);
    expect(looks.count).toBeLessThan(100_000);
  });

  const names = Array.from({ length: 2000 }, (_, index) => `name${index}`);
  const usedManyTimes = (definition: Record<string, unknown>) => ({
    properties: Object.fromEntries(
      names.map((name) => [name, { $ref: "#/$defs/Shared" }]),
    ),
    $defs: { Shared: definition },
  });

  test.each([
    [
      "nested type lists",
      nested(40, (inner) => ({
        type: ["object", "null"],
        properties: { inner },
      })),
    ],
    [
      "one long text in many places",
      usedManyTimes({ type: "string", description: "x".repeat(10_000) }),
    ],
    ["one long enum in many places", usedManyTimes({ enum: names })],
    [
      "a union whose parent is copied into every branch",
      {
        properties: Object.fromEntries(names.map((name) => [name, {}])),
        anyOf: names.map((description) => ({ description })),
      },
    ],
    [
      "a union no branch of which is written",
      usedManyTimes({
        type: "string",
        anyOf: [...names.map(() => ({ type: "string", maxLength: 1 })), {}],
      }),
    ],
    [
      "a list of required names whose merge fails",
      usedManyTimes({
        type: "object",
        anyOf: [{ required: names, type: "string" }],
      }),
    ],
    [
      "properties whose merge fails",
      usedManyTimes({
        type: "object",
        anyOf: [
          {
            properties: Object.fromEntries(names.map((name) => [name, {}])),
            type: "string",
          },
        ],
      }),
    ],
  ])("is bounded for %s", (_, schema) => {
    expect(
      projectBoundedJsonSchema(schema, {
        maxSize: SERVICE_SCHEMA_MAX_SIZE,
        nullUnionStrategy: "json-schema",
      }),
    ).toEqual({ status: "too-large" });
  });

  test.each([
    ["properties", { type: "object" }, "properties"],
    ["items", { type: "array" }, "items"],
    ["allOf", {}, "allOf"],
    ["anyOf", { description: "Either" }, "anyOf"],
    ["a union with null", {}, "nullable"],
    ["a union of one", {}, "single"],
    ["oneOf", { description: "One" }, "oneOf"],
  ] as const)("is bounded in depth through %s", (_, around, form) => {
    const schema = (depth: number) =>
      nested(depth, (inner) => {
        const held = {
          properties: { properties: { inner } },
          items: { items: inner },
          allOf: { allOf: [inner] },
          anyOf: { anyOf: [inner, { type: "number" }] },
          nullable: { anyOf: [inner, { type: "null" }] },
          single: { anyOf: [inner] },
          oneOf: { oneOf: [inner] },
        };
        return { ...around, ...held[form] };
      });
    for (const nullUnionStrategy of nullUnionStrategies) {
      const statusAt = (depth: number) =>
        projectBoundedJsonSchema(schema(depth), {
          maxSize: SERVICE_SCHEMA_MAX_SIZE,
          nullUnionStrategy,
        }).status;
      expect(statusAt(45)).toBe("projected");
      expect(statusAt(200)).toBe("too-large");
      expect(statusAt(60_000)).toBe("too-large");
    }
  });

  test("is bounded in depth through the values it compares", () => {
    const statusAt = (depth: number) => {
      const value = nested(depth, (inner) => ({ inner }));
      return projectBoundedJsonSchema(
        { enum: [value, 1], anyOf: [{ enum: [value, 2] }] },
        { maxSize: SERVICE_SCHEMA_MAX_SIZE },
      ).status;
    };
    expect(statusAt(45)).toBe("projected");
    expect(statusAt(200)).toBe("too-large");
    expect(statusAt(60_000)).toBe("too-large");
  });

  test("looks at no further branch once there is no room", () => {
    let looks = 0;
    const branches = Array.from({ length: 3000 }, () => ({
      get maxLength() {
        looks += 1;
        return 1;
      },
    }));
    const siblings = Object.fromEntries(
      Array.from({ length: 3000 }, (_, index) => [`x-${index}`, 0]),
    );
    expect(
      projectBoundedJsonSchema(
        { ...siblings, anyOf: branches },
        { maxSize: SERVICE_SCHEMA_MAX_SIZE },
      ),
    ).toEqual({ status: "too-large" });
    expect(looks).toBeGreaterThan(0);
    expect(looks).toBeLessThan(1000);
  });

  test("is bounded where null branches are only looked at", () => {
    const definition = {
      anyOf: [{ enum: names.map(() => null) }, { type: "string" }],
    };
    expect(
      projectBoundedJsonSchema(usedManyTimes(definition), {
        maxSize: SERVICE_SCHEMA_MAX_SIZE,
        nullUnionStrategy: "openapi",
      }),
    ).toEqual({ status: "too-large" });
  });

  test("leaves a definition used in several places whole in each", () => {
    const person = {
      type: "object",
      properties: { mail: { type: "string", description: "Address" } },
      required: ["mail"],
    };
    const use = { $ref: "#/$defs/Person" };
    expect(
      projectBoundedJsonSchema(
        {
          type: "object",
          properties: {
            from: use,
            to: { type: "array", items: use },
            reply: { ...use, description: "Where answers go" },
          },
          $defs: { Person: person },
        },
        { maxSize: SERVICE_SCHEMA_MAX_SIZE },
      ),
    ).toMatchObject({
      status: "projected",
      schema: {
        type: "object",
        properties: {
          from: person,
          to: { type: "array", items: person },
          reply: { ...person, description: "Where answers go" },
        },
      },
    });
  });

  test("api.provider-schema.size-never-changes-the-result", async () => {
    await assertProperty(
      "api.provider-schema.size-never-changes-the-result",
      fc.property(
        schemaWithDefinitions,
        fc.constantFrom(...nullUnionStrategies),
        (schema, nullUnionStrategy) => {
          const project = (maxSize: number) =>
            projectBoundedJsonSchema(schema, { maxSize, nullUnionStrategy });
          const roomy = project(SERVICE_SCHEMA_MAX_SIZE);
          fc.pre(roomy.status === "projected");
          expect(project(roomy.size)).toEqual(roomy);
          expect(project(roomy.size - 1)).toEqual({ status: "too-large" });
          // What was taken stands for what is written, up to its punctuation.
          expect(JSON.stringify(roomy.schema).length).toBeLessThan(
            4 * roomy.size + 20,
          );
        },
      ),
      { numRuns: 500 },
    );
  });
});
