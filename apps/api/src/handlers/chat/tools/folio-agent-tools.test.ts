import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { describe, expect, test } from "bun:test";

import {
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
  docxReviewScopeError,
} from "@stll/api-contract/chat-docx-suggestions";
import { parseSuggestChangesInput } from "@stll/folio-agents";

import { AUTO_APPLY_DESCRIPTION_SUFFIX } from "./auto-apply-suggest-changes-tools.js";
import {
  ADD_COMMENT_TOOL_NAME,
  createFolioAgentDocTools,
  createSuggestChangesTools,
  FIND_TEXT_TOOL_NAME,
  HARD_PAGE_BREAK_RULE,
  READ_DOCUMENT_TOOL_NAME,
  SUGGEST_CHANGES_TOOL_NAME,
} from "./folio-agent-tools.js";

type ToolInputJsonSchema = {
  type?: string;
  properties?: Record<string, unknown>;
  additionalProperties?: boolean;
};

const hasToolInputJsonSchema = (
  schema: unknown,
): schema is ToolInputJsonSchema =>
  typeof schema === "object" && schema !== null;

// `createFolioAgentDocTools()` takes no gating input — it always builds the
// full live-editor tool set. The `hasActiveDocxFileClient`-gated registration
// (only the file overlay, never Template Studio) is exercised where the gate
// actually lives: `getChatTools` in `tool-schema.test.ts`.
describe("createFolioAgentDocTools", () => {
  test("does not register suggest_changes or the navigation-only tools", () => {
    const tools = createFolioAgentDocTools();
    expect("suggest_changes" in tools).toBe(false);
    expect("read_page" in tools).toBe(false);
    expect("read_selection" in tools).toBe(false);
    expect("scroll_to_block" in tools).toBe(false);
  });

  test("no `.server()` is applied — every tool is client-executed", () => {
    const tools = createFolioAgentDocTools();
    for (const tool of Object.values(tools)) {
      expect(tool.execute).toBeUndefined();
    }
  });

  test("survives JSON-Schema conversion for read_document (empty object schema)", () => {
    const tools = createFolioAgentDocTools();
    const jsonSchema = convertSchemaToJsonSchema(
      tools[READ_DOCUMENT_TOOL_NAME].inputSchema,
    );
    if (!hasToolInputJsonSchema(jsonSchema)) {
      throw new Error("Expected read_document JSON schema");
    }
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toEqual({});
    expect(jsonSchema.additionalProperties).toBe(false);
  });

  test("survives JSON-Schema conversion for find_text (query + matchCase)", () => {
    const tools = createFolioAgentDocTools();
    const jsonSchema = convertSchemaToJsonSchema(
      tools[FIND_TEXT_TOOL_NAME].inputSchema,
    );
    if (!hasToolInputJsonSchema(jsonSchema)) {
      throw new Error("Expected find_text JSON schema");
    }
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toBeDefined();
    expect(jsonSchema.properties?.["query"]).toBeDefined();
    expect(jsonSchema.properties?.["matchCase"]).toBeDefined();
    expect(jsonSchema.additionalProperties).toBe(false);
  });

  test("survives JSON-Schema conversion for add_comment (has a schema)", () => {
    const tools = createFolioAgentDocTools();
    const jsonSchema = convertSchemaToJsonSchema(
      tools[ADD_COMMENT_TOOL_NAME].inputSchema,
    );
    if (!hasToolInputJsonSchema(jsonSchema)) {
      throw new Error("Expected add_comment JSON schema");
    }
    expect(jsonSchema.type).toBe("object");
    expect(jsonSchema.properties).toBeDefined();
  });

  test("registers exactly the 12 read/comment tool names", () => {
    const tools = createFolioAgentDocTools();
    expect(Object.keys(tools).toSorted()).toEqual(
      [
        "read_document",
        "get_document_outline",
        "read_section",
        "list_stories",
        "read_story",
        "find_text",
        "read_changes",
        "read_comments",
        "show_in_document",
        "add_comment",
        "reply_comment",
        "resolve_comment",
      ].toSorted(),
    );
  });
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

type OperationItemSchema = {
  required: string[];
  typeEnum: string[];
};

const readOperationItemSchema = (
  inputSchema: Parameters<typeof convertSchemaToJsonSchema>[0],
): OperationItemSchema => {
  const jsonSchema = convertSchemaToJsonSchema(inputSchema);
  if (!isRecord(jsonSchema) || !isRecord(jsonSchema.properties)) {
    throw new Error("Expected suggest_changes JSON schema with properties");
  }
  const operations = jsonSchema.properties["operations"];
  if (!isRecord(operations) || !isRecord(operations.items)) {
    throw new Error("Expected an `operations` array schema with `items`");
  }
  const { anyOf, properties, required } = operations.items;
  if (!isRecord(properties) || !isRecord(properties["type"])) {
    throw new Error("Expected an operation with a type property");
  }
  // One operation schema: a union here would repeat every field per branch.
  expect(anyOf).toBeUndefined();
  const typeEnum = properties["type"].enum;
  if (!isStringArray(typeEnum) || !isStringArray(required)) {
    throw new Error("Expected operation types and required properties");
  }
  return { required, typeEnum };
};

describe("createSuggestChangesTools", () => {
  test("review exposes and accepts only body operations on both surfaces", () => {
    for (const surface of Object.values(DOCX_SUGGESTION_SURFACE)) {
      const tool =
        createSuggestChangesTools(surface)[SUGGEST_CHANGES_TOOL_NAME];
      expect(tool.execute).toBeUndefined();
      expect(tool.needsApproval).not.toBe(true);
      const schema = convertSchemaToJsonSchema(tool.inputSchema);
      if (!isRecord(schema) || !isRecord(schema.properties)) {
        throw new Error("Missing review tool properties");
      }
      expect(Object.keys(schema.properties)).toEqual(["operations"]);
      expect(schema.required).toEqual(["operations"]);
      expect(schema.additionalProperties).toBe(false);
      expect(tool.description).toContain("document body only");
      expect(tool.description).not.toContain("list_stories");
      expect(tool.description).not.toContain("existingRevisions");
    }
    const input = {
      operations: [
        { type: "deleteBlock", blockId: "B1", severity: "low", area: "Terms" },
      ],
    };
    for (const invalid of [[], "[]", [input], null, "{"]) {
      expect(docxReviewScopeError(invalid)?.ok).toBe(false);
    }
    expect(docxReviewScopeError(input)).toBeNull();
    expect(docxReviewScopeError(JSON.stringify(input))).toBeNull();
    for (const policy of [
      { story: { type: "header", relationshipId: "rId1" } },
      { story: { type: "footer", relationshipId: "rId2" } },
      { existingRevisions: "refuse-cross-author" },
      { existingRevisions: "allow" },
      { documentVersion: "v2" },
    ]) {
      const batch = { ...input, ...policy };
      expect(docxReviewScopeError(batch)?.ok).toBe(false);
      expect(docxReviewScopeError(JSON.stringify(batch))?.ok).toBe(false);
    }
  });

  test("file-overlay surface exposes the 15-type operation enum, no formatRange", () => {
    const tools = createSuggestChangesTools(
      DOCX_SUGGESTION_SURFACE.fileOverlay,
    );
    expect(Object.keys(tools)).toEqual([SUGGEST_CHANGES_TOOL_NAME]);

    const { required, typeEnum } = readOperationItemSchema(
      tools[SUGGEST_CHANGES_TOOL_NAME].inputSchema,
    );
    expect(typeEnum).toEqual([
      "replaceInBlock",
      "replaceRange",
      "commentOnRange",
      "insertAfterBlock",
      "insertBeforeBlock",
      "replaceBlock",
      "deleteBlock",
      "commentOnBlock",
      "insertSignatureTable",
      "insertTableRow",
      "deleteTableRow",
      "insertTableColumn",
      "deleteTableColumn",
      "mergeTableCells",
      "splitTableCell",
    ]);
    expect(typeEnum).not.toContain("formatRange");
    expect(required).toEqual(
      expect.arrayContaining(["type", "severity", "area"]),
    );
  });

  test("a hard page break needs empty text, and the tool says so", () => {
    const surface = DOCX_SUGGESTION_SURFACE.fileOverlay;
    const accepts = (text: { text?: string }) =>
      parseSuggestChangesInput(
        {
          operations: [
            {
              type: "insertAfterBlock",
              blockId: "b-1",
              severity: "low",
              area: "Layout",
              hardPageBreak: {},
              ...text,
            },
          ],
        },
        DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[surface],
      ).ok;

    expect(accepts({ text: "" })).toBe(true);
    expect(accepts({})).toBe(false);
    expect(accepts({ text: "Next" })).toBe(false);
    expect(
      createSuggestChangesTools(surface)[SUGGEST_CHANGES_TOOL_NAME].description,
    ).toContain(HARD_PAGE_BREAK_RULE);
    expect(AUTO_APPLY_DESCRIPTION_SUFFIX).toContain(HARD_PAGE_BREAK_RULE);
  });

  test("template-studio surface exposes only the text-replacement operation types", () => {
    const tools = createSuggestChangesTools(
      DOCX_SUGGESTION_SURFACE.templateStudio,
    );
    expect(Object.keys(tools)).toEqual([SUGGEST_CHANGES_TOOL_NAME]);

    const { required, typeEnum } = readOperationItemSchema(
      tools[SUGGEST_CHANGES_TOOL_NAME].inputSchema,
    );
    expect(typeEnum).toEqual(["replaceInBlock", "replaceBlock", "deleteBlock"]);
    expect(required).toEqual(
      expect.arrayContaining(["type", "severity", "area"]),
    );
  });
});
