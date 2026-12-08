import { describe, expect, test } from "bun:test";

import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { LEGAL_RESOLVE_TOOL_SET } from "@/api/mcp/legal-resolve-tools";
import { REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION } from "@/api/mcp/reformat-into-template-tool";
import { handleMcpToolCall, type McpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import {
  mcpToolArgs,
  mcpToolDefinition,
  mcpToolHandler,
  type McpToolSetInput,
  uncheckedMcpToolHandler,
} from "./mcp-tool-args";

const DOCUMENT_ID = "00000000-0000-4000-8000-000000000001";
const OPEN_ARGS: Record<string, unknown> = { document_id: DOCUMENT_ID };
const PLAIN_NAME: string = "read_document";

describe("direct tool arguments", () => {
  test("pass through what the tool's input schema declares", () => {
    expect(
      mcpToolArgs(REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION, {
        document_id: DOCUMENT_ID,
      }),
    ).toEqual({ document_id: DOCUMENT_ID });
    expect(
      mcpToolArgs(mcpToolDefinition(DOCUMENT_TOOL_SET, "read_document"), {
        document_id: DOCUMENT_ID,
      }),
    ).toEqual({ document_id: DOCUMENT_ID });
  });

  test("a name the schema does not declare fails typecheck", () => {
    const sent = mcpToolArgs(REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION, {
      document_id: DOCUMENT_ID,
      // @ts-expect-error entity_id was renamed to document_id
      entity_id: DOCUMENT_ID,
    });
    expect(sent).toEqual({ document_id: DOCUMENT_ID, entity_id: DOCUMENT_ID });
    expect(() =>
      // @ts-expect-error the tool set registers no such tool
      mcpToolDefinition(DOCUMENT_TOOL_SET, "read_documents"),
    ).toThrow("The tool set registers no read_documents");
  });
});

describe("direct tool handlers", () => {
  test("are the handlers the set dispatches to", () => {
    const read = mcpToolHandler(DOCUMENT_TOOL_SET, "read_document");
    const args: McpToolSetInput<typeof DOCUMENT_TOOL_SET, "read_document"> = {
      document_id: DOCUMENT_ID,
    };
    expect(args).toEqual({ document_id: DOCUMENT_ID });
    expect(typeof read).toBe("function");
    expect(
      uncheckedMcpToolHandler(
        DOCUMENT_TOOL_SET,
        "read_document",
        "checks the unchecked accessor",
      ),
    ).toBe(DOCUMENT_TOOL_SET.handlers.read_document);
  });

  test("a renamed input or an unregistered name fails typecheck", () => {
    const args: McpToolSetInput<typeof DOCUMENT_TOOL_SET, "read_document"> = {
      document_id: DOCUMENT_ID,
      // @ts-expect-error entity_id was renamed to document_id
      entity_id: DOCUMENT_ID,
    };
    expect(Object.keys(args)).toEqual(["document_id", "entity_id"]);
    expect(() =>
      // @ts-expect-error the tool set registers no such tool
      mcpToolHandler(DOCUMENT_TOOL_SET, "read_documents"),
    ).toThrow("The tool set registers no read_documents handler");
    expect(() =>
      uncheckedMcpToolHandler(
        DOCUMENT_TOOL_SET,
        // @ts-expect-error the unchecked accessor still checks the name
        "read_documents",
        "checks the name check",
      ),
    ).toThrow("The tool set registers no read_documents handler");
  });
});

// Calls built only to be typechecked: each directive fails the build if the
// call it marks stops being an error. None of them runs.
const typedOnly = {
  open: (context: AuthorizedMcpRequestContext) => {
    const read = mcpToolHandler(DOCUMENT_TOOL_SET, "read_document");
    const withExtraKey = { document_id: DOCUMENT_ID, entity_id: DOCUMENT_ID };
    return [
      read({
        // @ts-expect-error an open record may carry any key, so it is refused
        args: OPEN_ARGS,
        context,
      }),
      read({
        // @ts-expect-error a key the input lacks is refused even when the object is not fresh
        args: withExtraKey,
        context,
      }),
      mcpToolHandler(
        LEGAL_RESOLVE_TOOL_SET,
        "resolve_law_citation",
      )({
        args: {
          country: "CZE",
          source: {
            type: "citation",
            citation: "89/2012 Sb.",
            // @ts-expect-error a key the input lacks is refused at any depth
            collection: "sb",
          },
          section: "1",
        },
        context,
      }),
    ];
  },
  dispatch: (
    context: McpToolCall["context"],
    listName: "list_matters" | "list_tasks",
  ) => [
    handleMcpToolCall({
      args: {},
      context,
      // @ts-expect-error a plain string is neither a registered nor an unchecked name
      toolName: PLAIN_NAME,
    }),
    handleMcpToolCall({
      // @ts-expect-error a key one named tool lacks is refused for the union
      args: { assignee: "me" },
      context,
      toolName: listName,
    }),
    handleMcpToolCall({
      // @ts-expect-error a value outside the input's enum is refused
      args: { detail: "everything" },
      context,
      toolName: "list_matters",
    }),
    handleMcpToolCall({
      // @ts-expect-error a required input left out is refused
      args: {},
      context,
      toolName: "read_document",
    }),
    handleMcpToolCall({
      // @ts-expect-error an open record may carry any key, so it is refused
      args: OPEN_ARGS,
      context,
      toolName: "read_document",
    }),
    handleMcpToolCall({
      args: {
        country: "CZE",
        source: {
          type: "citation",
          citation: "89/2012 Sb.",
          // @ts-expect-error a key the input lacks is refused at any depth
          collection: "sb",
        },
        section: "1",
      },
      context,
      toolName: "resolve_law_citation",
    }),
    handleMcpToolCall({
      // @ts-expect-error entity_id was renamed to document_id
      args: { entity_id: DOCUMENT_ID },
      context,
      toolName: "read_document",
    }),
    handleMcpToolCall({
      args: { document_id: DOCUMENT_ID },
      context,
      // @ts-expect-error a name no set registers is no call name
      toolName: "read_documents",
    }),
  ],
};

describe("typed calls", () => {
  test("refuse open records, extra keys, wrong values, plain or unregistered names and unions a member refuses at typecheck", () => {
    // The directives above are the assertions; this keeps the calls compiled.
    expect(Object.keys(typedOnly)).toEqual(["open", "dispatch"]);
  });
});
