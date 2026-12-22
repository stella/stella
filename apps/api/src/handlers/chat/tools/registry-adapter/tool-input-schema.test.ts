import { describe, expect, test } from "bun:test";

import { AGENT_INPUT_NORMALIZATION_KEY } from "@stll/agent-input";

import type { JsonSchema } from "@/api/mcp/tool-types";

import { toToolInputSchema } from "./tool-input-schema";

describe("toToolInputSchema", () => {
  test("preserves unrelated JSON Schema keywords and boolean subschema", () => {
    const schema = {
      additionalProperties: false,
      properties: {
        choice: {
          anyOf: [false, { const: null }, { type: "string" }],
        },
        count: { maximum: 20, minimum: 1, type: "integer" },
        query: { format: "text", maxLength: 500, type: "string" },
      },
      required: ["query"],
      type: "object",
    } as const satisfies JsonSchema;

    expect(JSON.stringify(toToolInputSchema(schema, { inputRefs: [] }))).toBe(
      JSON.stringify(schema),
    );
  });

  test("returns a detached mutable projection", () => {
    const schema = {
      properties: { query: { enum: ["one", "two"], type: "string" } },
      required: ["query"],
      type: "object",
    } as const satisfies JsonSchema;

    const projected = toToolInputSchema(schema, { inputRefs: [] });
    expect(projected.required).toBeDefined();
    expect(projected.properties?.["query"]?.enum).toBeDefined();
    if (
      projected.required === undefined ||
      projected.properties?.["query"]?.enum === undefined
    ) {
      throw new Error("Expected the projected schema paths to exist");
    }
    projected.required.push("other");
    projected.properties["query"].enum.push("three");

    expect(schema.required).toEqual(["query"]);
    expect(schema.properties.query.enum).toEqual(["one", "two"]);
  });

  test("removes server-only normalization metadata but keeps its guidance", () => {
    const normalizationMetadata = {
      [AGENT_INPUT_NORMALIZATION_KEY]: { kind: "locale" },
    } as const;
    const schema = {
      properties: {
        locale: {
          description: "Use a BCP-47 language tag.",
          ...normalizationMetadata,
          type: "string",
        },
      },
      type: "object",
    } as const satisfies JsonSchema;

    expect(
      toToolInputSchema(schema, { inputRefs: [] }).properties?.["locale"],
    ).toEqual({
      description: "Use a BCP-47 language tag.",
      type: "string",
    });
    expect(schema.properties.locale[AGENT_INPUT_NORMALIZATION_KEY]).toEqual({
      kind: "locale",
    });
  });

  test("omits unavailable top-level properties without changing the source schema", () => {
    const schema = {
      properties: {
        docx_base64: { type: "string" },
        file: { type: "object" },
        template_id: { type: "string" },
      },
      required: ["file", "template_id"],
      type: "object",
    } as const satisfies JsonSchema;

    const projected = toToolInputSchema(schema, {
      inputRefs: [],
      unavailableInputParams: ["file"],
    });

    expect(projected.properties?.["file"]).toBeUndefined();
    expect(projected.required).toEqual(["template_id"]);
    expect(projected.properties?.["docx_base64"]).toEqual({
      type: "string",
    });
    expect(schema.properties.file).toEqual({ type: "object" });
    expect(schema.required).toEqual(["file", "template_id"]);
  });

  test("a renamed reference path cannot fall back to the MCP id", () => {
    expect(() =>
      toToolInputSchema(
        {
          type: "object",
          properties: { matter_id: { type: "string", format: "uuid" } },
        },
        { inputRefs: [{ kind: "matter", param: "workspace_id" }] },
      ),
    ).toThrow("workspace_id");
  });

  test("keeps null and drops storage id constraints only on a ref", () => {
    const id = {
      type: "string",
      format: "uuid",
      minLength: 36,
      maxLength: 36,
    } as const;
    const schema = {
      type: "object",
      properties: {
        matter_id: { anyOf: [id, { type: "null" }] },
        playbook_id: id,
      },
    } as const satisfies JsonSchema;
    const projected = toToolInputSchema(schema, {
      inputRefs: [{ kind: "matter", param: "matter_id" }],
    });
    expect(projected.properties?.["playbook_id"]).toEqual(id);
    expect(projected.properties?.["matter_id"]).toEqual({
      anyOf: [
        {
          type: "string",
          pattern: expect.any(String),
          description: expect.stringContaining("mat_N"),
        },
        { type: "null" },
      ],
    });
    expect(schema.properties.matter_id.anyOf[0].format).toBe("uuid");
  });
});
