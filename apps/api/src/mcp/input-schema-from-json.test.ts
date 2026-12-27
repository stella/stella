import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  DOCX_REVIEW_OPERATIONS_KEY,
  DOCX_SUGGESTION_SURFACE,
} from "@stll/api-contract/chat-docx-suggestions";

import {
  createSuggestChangesTools,
  LOCAL_RUN_SUGGEST_CHANGES_OPTIONS,
  SUGGEST_CHANGES_TOOL_NAME,
} from "@/api/handlers/chat/tools/folio-agent-tools";
import { inputSchemaFromJson } from "@/api/mcp/input-schema-from-json";
import { ALL_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";

describe("a parser made from a tool's JSON Schema", () => {
  test("a run's `suggest_changes` advertises the operations of the cloud chat's", () => {
    const cloud = createSuggestChangesTools(
      DOCX_SUGGESTION_SURFACE.fileOverlay,
      LOCAL_RUN_SUGGEST_CHANGES_OPTIONS,
    )[SUGGEST_CHANGES_TOOL_NAME];
    const served = ALL_MCP_TOOL_DEFINITIONS.find(
      ({ name }) => name === SUGGEST_CHANGES_TOOL_NAME,
    );
    // An object with nothing required says so in one projection only.
    const withoutEmptyRequired: unknown = JSON.parse(
      JSON.stringify(served?.inputSchema),
      (key, value: unknown) =>
        key === "required" && Array.isArray(value) && value.length === 0
          ? undefined
          : value,
    );
    expect(withoutEmptyRequired).toEqual({
      type: "object",
      properties: {
        [DOCX_REVIEW_OPERATIONS_KEY]:
          cloud.inputSchema.properties[DOCX_REVIEW_OPERATIONS_KEY],
      },
      required: [DOCX_REVIEW_OPERATIONS_KEY],
      additionalProperties: false,
    });
  });

  test("a keyword it does not read stops the start, at any depth", () => {
    const nested = (item: Record<string, unknown>) => () =>
      inputSchemaFromJson({
        type: "object",
        properties: { items: { type: "array", items: item } },
        additionalProperties: false,
      });
    expect(nested({ type: "string", minLength: 1 })).toThrow("minLength");
    expect(nested({ type: "object", properties: {} })).toThrow(
      "refuse unknown properties",
    );
    expect(nested({ type: "number" })).toThrow("no known type");
    expect(nested({ anyOf: [{ type: "string" }], type: "string" })).toThrow(
      "type",
    );
  });

  test("an omitted optional property and an explicit null stay apart", () => {
    const schema = inputSchemaFromJson({
      type: "object",
      properties: {
        style: { anyOf: [{ type: "string" }, { type: "null" }] },
        level: { type: "integer", minimum: 0, maximum: 8 },
      },
      required: ["style"],
      additionalProperties: false,
    });
    expect(v.is(schema, { style: null })).toBe(true);
    expect(v.is(schema, { style: null, level: 8 })).toBe(true);
    for (const refused of [
      {},
      { style: null, level: null },
      { style: null, level: 9 },
      { style: null, level: 1.5 },
      { style: null, other: 1 },
    ]) {
      expect(v.is(schema, refused), JSON.stringify(refused)).toBe(false);
    }
  });
});
