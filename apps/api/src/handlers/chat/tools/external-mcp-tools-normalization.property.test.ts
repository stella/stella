import { validateJsonSchema } from "@tanstack/ai";
import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { withModelPlaceholdersOmitted } from "@stll/agent-input";
import { assertProperty } from "@stll/property-testing";

import { normalizeExternalMcpToolsForChat } from "@/api/handlers/chat/tools/external-mcp-tools-normalization";
import {
  projectBoundedJsonSchema,
  SERVICE_SCHEMA_MAX_SIZE,
} from "@/api/lib/provider-safe-json-schema";
import { isRecord } from "@/api/lib/type-guards";
import { ownJsonKey, ownKeyJsonObject } from "@/api/tests/helpers/own-key-json";

test("external tool normalization retains every schema property name", async () => {
  await assertProperty(
    "external tool normalization retains every schema property name",
    fc.property(
      fc.uniqueArray(ownJsonKey, { maxLength: 8 }),
      fc.constantFrom("json-schema", "openapi"),
      (keys, nullUnionStrategy) => {
        const names = [...new Set([...keys, "__proto__", "constructor"])];
        const properties = Object.fromEntries(
          names.map((name) => [name, { type: "string" }]),
        );
        const schema = { type: "object", properties, required: names };
        const normalized = normalizeExternalMcpToolsForChat({
          allowedTools: null,
          connectorSlug: "fixture",
          nullUnionStrategy,
          tools: [
            {
              name: "lookup",
              description: "Lookup",
              inputSchema: schema,
              outputSchema: schema,
            },
          ],
        });
        const exposed = normalized.tools["mcp__fixture__lookup"];
        expect(exposed).toBeDefined();
        for (const projected of [exposed?.inputSchema, exposed?.outputSchema]) {
          expect(isRecord(projected)).toBe(true);
          if (!isRecord(projected) || !isRecord(projected.properties)) {
            panic("expected an object schema with properties");
          }
          expect(Object.keys(projected.properties).toSorted()).toEqual(
            names.toSorted(),
          );
          expect(projected.required).toEqual(names);
          for (const name of names) {
            expect(Object.hasOwn(projected.properties, name)).toBe(true);
            expect(projected.properties[name]).toEqual({ type: "string" });
          }
        }
      },
    ),
  );
});

test("external tool normalization retains every execution input entry", async () => {
  await assertProperty(
    "external tool normalization retains every execution input entry",
    fc.property(ownKeyJsonObject({ nulls: true }), async (input) => {
      const args = Object.fromEntries([
        ...Object.entries(input),
        ["__proto__", input],
        ["constructor", input],
      ]);
      const originalArgs = structuredClone(args);
      const calls: unknown[] = [];
      const normalized = normalizeExternalMcpToolsForChat({
        allowedTools: null,
        connectorSlug: "fixture",
        nullUnionStrategy: "json-schema",
        tools: [
          {
            name: "lookup",
            description: "Lookup",
            execute: (value: unknown) => {
              calls.push(value);
              return "complete";
            },
          },
        ],
      });
      await normalized.tools["mcp__fixture__lookup"]?.execute?.(
        args,
        undefined,
      );
      expect(calls).toEqual([originalArgs]);
      expect(args).toEqual(originalArgs);
      for (const value of [...calls, args]) {
        expect(isRecord(value)).toBe(true);
        if (!isRecord(value)) {
          panic("expected object execution input");
        }
        expect(Object.hasOwn(value, "__proto__")).toBe(true);
        expect(Object.hasOwn(value, "constructor")).toBe(true);
      }
    }),
  );
});

/** Definitions that each name the next one twice. */
const doublingSchema = (steps: number) => ({
  type: "object",
  properties: { root: { $ref: "#/$defs/Step0" } },
  $defs: Object.fromEntries(
    Array.from({ length: steps }, (_, step) => {
      const next = { $ref: `#/$defs/Step${step + 1}` };
      return [
        `Step${step}`,
        step === steps - 1
          ? { type: "string" }
          : { type: "object", properties: { left: next, right: next } },
      ];
    }),
  ),
});

const plainTool = (name: string) => ({
  name,
  description: "Lookup",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
});

/** Lists of lists, each level a schema of its own. */
const deepSchema = (levels: number) => {
  let value: Record<string, unknown> = { type: "string" };
  for (let level = 0; level < levels; level += 1) {
    value = { type: "array", items: value };
  }
  return { type: "object", properties: { value } };
};

test.each([
  ["inputSchema", "large", doublingSchema(30)],
  ["outputSchema", "large", doublingSchema(30)],
  ["inputSchema", "deep", deepSchema(5000)],
  ["outputSchema", "deep", deepSchema(5000)],
] as const)(
  "a tool whose %s is too %s is not offered, and the service's others are",
  (field, _, schema) => {
    const normalized = normalizeExternalMcpToolsForChat({
      allowedTools: null,
      connectorSlug: "fixture",
      nullUnionStrategy: "json-schema",
      tools: [
        plainTool("first"),
        { ...plainTool("refused"), [field]: schema },
        plainTool("last"),
      ],
    });
    expect(normalized.toolNames).toEqual(["first", "last"]);
    expect(Object.keys(normalized.tools)).toEqual([
      "mcp__fixture__first",
      "mcp__fixture__last",
    ]);
  },
);

test("a tool too large for one provider's dialect is not offered for any", () => {
  // Projected for one dialect this fits; for another every branch also says
  // that it may be null.
  const branches = Array.from({ length: 60_000 }, () => ({}));
  const inputSchema = {
    type: "object",
    properties: { value: { anyOf: [{ type: "null" }, { anyOf: branches }] } },
  };
  expect(
    projectBoundedJsonSchema(inputSchema, {
      maxSize: SERVICE_SCHEMA_MAX_SIZE,
      nullUnionStrategy: "json-schema",
    }).status,
  ).toBe("projected");
  const normalized = normalizeExternalMcpToolsForChat({
    allowedTools: null,
    connectorSlug: "fixture",
    nullUnionStrategy: "json-schema",
    tools: [plainTool("first"), { ...plainTool("large"), inputSchema }],
  });
  expect(normalized.toolNames).toEqual(["first"]);
  expect(Object.keys(normalized.tools)).toEqual(["mcp__fixture__first"]);
});

test("the tools of one service share a bounded amount of work", () => {
  let looks = 0;
  const large = doublingSchema(30);
  const first = large.$defs["Step0"] ?? panic("expected a first step");
  const counted = {
    ...large,
    $defs: {
      ...large.$defs,
      get Step0() {
        looks += 1;
        return first;
      },
    },
  };
  const normalized = normalizeExternalMcpToolsForChat({
    allowedTools: null,
    connectorSlug: "fixture",
    nullUnionStrategy: "json-schema",
    tools: Array.from({ length: 200 }, (_, index) => ({
      ...plainTool(`large${index}`),
      inputSchema: counted,
    })),
  });
  expect(normalized.toolNames).toEqual([]);
  // Each of the first tools takes all it may; the rest find no room.
  expect(looks).toBeGreaterThan(0);
  expect(looks).toBeLessThan(50);
});

/** The arguments schema the chat holds for a service's tool. */
const offeredInputSchema = (
  inputSchema: Record<string, unknown>,
  nullUnionStrategy: "json-schema" | "openapi" = "json-schema",
) => {
  const { tools } = normalizeExternalMcpToolsForChat({
    allowedTools: null,
    connectorSlug: "fixture",
    nullUnionStrategy,
    tools: [{ ...plainTool("lookup"), inputSchema }],
  });
  const offered = tools["mcp__fixture__lookup"]?.inputSchema;
  return isRecord(offered) ? offered : panic("expected an object schema");
};

const CODE = { type: "string", pattern: "^[A-Z]{2}$", description: "Country" };
const CODE_DESCRIPTION = "Country\nPattern (regular expression): ^[A-Z]{2}$";

test.each([
  ["a field", CODE],
  ["a list", { type: "array", items: CODE }],
  ["a union", { anyOf: [CODE, { type: "integer" }] }],
  ["allOf", { allOf: [{ type: "string" }, CODE] }],
  ["a reference", { $ref: "#/$defs/Code" }],
])("a service's pattern is said in the description, through %s", (_, field) => {
  for (const nullUnionStrategy of ["json-schema", "openapi"] as const) {
    const offered = JSON.stringify(
      offeredInputSchema(
        { type: "object", properties: { field }, $defs: { Code: CODE } },
        nullUnionStrategy,
      ),
    );
    expect(offered).toContain(JSON.stringify(CODE_DESCRIPTION));
    expect(offered).not.toContain('"pattern":');
  }
});

test("both patterns of one field are said", () => {
  const field = { allOf: [CODE, { type: "string", pattern: "^C" }] };
  const offered = offeredInputSchema({ type: "object", properties: { field } });
  expect(offered.properties).toEqual({
    field: {
      type: "string",
      description: `${CODE_DESCRIPTION}\nPattern (regular expression): ^C`,
    },
  });
});

test("a field named pattern stays", () => {
  const schema = {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: ["pattern"],
  };
  expect(offeredInputSchema(schema)).toEqual(schema);
});

test("a text that does not match a service's pattern reaches the service", () => {
  const schema = { type: "object", properties: { code: CODE } };
  const args = { code: "Czechia" };
  expect(validateJsonSchema(schema, args)).toHaveProperty("issues");
  expect(validateJsonSchema(offeredInputSchema(schema), args)).toEqual({
    value: args,
  });
});

test.each([
  { given: null, before: {}, now: {} },
  // The service decides about an empty text its pattern refuses.
  { given: "", before: {}, now: { code: "" } },
  { given: "Czechia", before: { code: "Czechia" }, now: { code: "Czechia" } },
])("an optional field with a pattern, given $given", (row) => {
  const schema = { type: "object", properties: { code: CODE } };
  const args = { code: row.given };
  expect(withModelPlaceholdersOmitted(schema, args)).toEqual(row.before);
  expect(
    withModelPlaceholdersOmitted(offeredInputSchema(schema), args),
  ).toEqual(row.now);
});

test("only an empty optional value that the service itself refuses is left out", async () => {
  const leaf = fc.record(
    {
      type: fc.constantFrom("string", ["string", "null"]),
      pattern: fc.constantFrom("^[A-Z]{2}$", "^C", "^$", ".*"),
      minLength: fc.constantFrom(0, 1),
    },
    { requiredKeys: ["type"] },
  );
  const field = fc.oneof(
    leaf,
    fc.record({ anyOf: fc.array(leaf, { minLength: 1, maxLength: 3 }) }),
    fc.record({ allOf: fc.array(leaf, { minLength: 1, maxLength: 2 }) }),
  );
  await assertProperty(
    "only an empty optional value that the service itself refuses is left out",
    fc.property(
      field,
      fc.boolean(),
      fc.constantFrom(null, "", "CZ", "Czechia"),
      fc.constantFrom("json-schema", "openapi"),
      (code, isRequired, given, nullUnionStrategy) => {
        const offered = offeredInputSchema(
          {
            type: "object",
            properties: { code },
            required: isRequired ? ["code"] : [],
          },
          nullUnionStrategy,
        );
        const read = withModelPlaceholdersOmitted(offered, { code: given });
        if (isRecord(read) && Object.hasOwn(read, "code")) {
          expect(read).toEqual({ code: given });
          return;
        }
        expect(isRequired).toBe(false);
        expect([null, ""]).toContain(given);
        expect(validateJsonSchema(code, given)).toHaveProperty("issues");
      },
    ),
  );
});

test.each([
  ["a text", "validate"],
  ["an object", { validate: "validate" }],
  ["a flag", { validate: true }],
  ["a function", { validate: () => ({ value: {} }), vendor: "x", version: 1 }],
])("a service's schema marked as a validator by %s is projected", (_, mark) => {
  const marked = {
    type: "object",
    properties: { code: CODE },
    "~standard": mark,
  };
  const { tools, toolNames } = normalizeExternalMcpToolsForChat({
    allowedTools: null,
    connectorSlug: "fixture",
    nullUnionStrategy: "json-schema",
    tools: [
      { ...plainTool("marked"), inputSchema: marked, outputSchema: marked },
      {
        ...plainTool("large"),
        inputSchema: { ...doublingSchema(30), "~standard": mark },
      },
      {
        ...plainTool("answers"),
        outputSchema: { ...doublingSchema(30), "~standard": mark },
      },
    ],
  });
  expect(toolNames).toEqual(["marked"]);
  const projected = {
    type: "object",
    properties: { code: { type: "string", description: CODE_DESCRIPTION } },
  };
  expect(tools["mcp__fixture__marked"]).toMatchObject({
    inputSchema: projected,
    outputSchema: projected,
  });
  expect(JSON.stringify(tools)).not.toContain("~standard");
});
