import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "mcp-tool-handler-maps",
  capability: "Calling an MCP tool handler directly from a test",
  owner: ["apps/api/src/tests/helpers/mcp-tool-args.ts"],
  summary:
    "A test reaches a tool's handler through `mcpToolHandler(<SET>, name)`, " +
    "which takes the input that tool advertises and keeps the handler's " +
    "result type, so a renamed or retired input fails typecheck where a test " +
    "still sends it. A call that sends what the schema refuses goes through " +
    "`uncheckedMcpToolHandler` with its reason. The raw handler maps carry " +
    "no input type, so only the runtime modules that dispatch through them " +
    "import them. This row covers source files, `.type-test.ts` included; " +
    "apps/api/src/tests/helpers/mcp-tool-args.census.test.ts " +
    "covers `*.test.ts` and `tests/**`, which `confine-owner` skips.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@/api/mcp/billing-tools",
      "@/api/mcp/capability-tools",
      "@/api/mcp/compat-tools",
      "@/api/mcp/document-edit-tools",
      "@/api/mcp/document-tools",
      "@/api/mcp/feedback-tools",
      "@/api/mcp/knowledge-tools",
      "@/api/mcp/legal-resolve-tools",
      "@/api/mcp/legislation-tools",
      "@/api/mcp/library-tools",
      "@/api/mcp/matter-tools",
      "@/api/mcp/memory-tools",
      "@/api/mcp/reader-annotation-tools",
      "@/api/mcp/research-admin-tools",
      "@/api/mcp/site-notes-tools",
      "@/api/mcp/soft-law-tools",
      "@/api/mcp/stella-tools",
      "@/api/mcp/template-tools",
      "@/api/mcp/verify-quote-tools",
      "@/api/handlers/chat/tools/registry-adapter/run-registry-tool",
      "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool",
    ],
    names: [
      "BILLING_TOOL_HANDLERS",
      "CAPABILITY_TOOL_HANDLERS",
      "COMPAT_TOOL_HANDLERS",
      "DOCUMENT_EDIT_TOOL_HANDLERS",
      "DOCUMENT_TOOL_HANDLERS",
      "FEEDBACK_TOOL_HANDLERS",
      "KNOWLEDGE_TOOL_HANDLERS",
      "LEGAL_RESOLVE_TOOL_HANDLERS",
      "LEGISLATION_TOOL_HANDLERS",
      "LIBRARY_TOOL_HANDLERS",
      "MATTER_TOOL_HANDLERS",
      "MEMORY_TOOL_HANDLERS",
      "READER_ANNOTATION_TOOL_HANDLERS",
      "REGISTRY_READ_TOOL_HANDLERS",
      "REGISTRY_WRITE_TOOL_HANDLERS",
      "RESEARCH_ADMIN_TOOL_HANDLERS",
      "SITE_NOTES_TOOL_HANDLERS",
      "SOFT_LAW_TOOL_HANDLERS",
      "STELLA_TOOL_HANDLERS",
      "TEMPLATE_TOOL_HANDLERS",
      "VERIFY_QUOTE_TOOL_HANDLERS",
    ],
    allowed: [
      {
        path: "apps/api/src/handlers/chat/tools/registry-adapter/run-registry-tool.ts",
        reason: "Chat's read registry dispatches to the MCP handlers.",
      },
      {
        path: "apps/api/src/handlers/chat/tools/registry-adapter/run-registry-write-tool.ts",
        reason: "Chat's write registry dispatches to the MCP handlers.",
      },
      {
        path: "apps/api/src/handlers/chat/tools/registry-adapter/registry-output-contract.type-test.ts",
        reason:
          "Type-imports the chat registry maps to check each handler's result against its chat projection; the registry maps pick handlers across tool sets, so no single set holds them.",
      },
      {
        path: "apps/api/src/mcp/document-file-upload.ts",
        reason: "Files a host upload through the write capability handler.",
      },
      {
        path: "apps/api/src/mcp/research-admin-tools.ts",
        reason:
          "create_organization delegates to the write capability handler.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
