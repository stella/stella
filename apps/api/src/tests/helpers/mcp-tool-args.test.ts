import { describe, expect, test } from "bun:test";

import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { REFORMAT_INTO_TEMPLATE_DOWNLOAD_TOOL_DEFINITION } from "@/api/mcp/reformat-into-template-tool";

import { mcpToolArgs, mcpToolDefinition } from "./mcp-tool-args";

const DOCUMENT_ID = "00000000-0000-4000-8000-000000000001";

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
