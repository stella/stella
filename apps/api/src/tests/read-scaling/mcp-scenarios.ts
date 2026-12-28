import { panic } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";
import {
  measurePlainWebHandoff,
  measureWebHandoff,
} from "@/api/tests/read-scaling/handoff";

import { measureCourtCatalogTool } from "./case-law-courts";
import { measureInfoSoudLookup } from "./infosoud";
import {
  measureReadLibrarySectionTool,
  measureSearchLibraryTool,
} from "./library-tools";
import { measureCompareDocumentsDownload } from "./mcp-compare-download";
import { measureDocumentReview } from "./mcp-document-review";
import { measureReadFileDeliveryText } from "./mcp-file-delivery-text";
import { measureReformatDownloadTool } from "./mcp-reformat-download";
import { measureCreateOrganizationTool } from "./organization-create";
import { measureSearchMemoryTool } from "./search-memory";
import { measureReadSiteNotesTool } from "./site-notes";
import { measureReadGuidanceTool, measureSearchGuidanceTool } from "./soft-law";
import { measureVerifyQuote } from "./verify-quote";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

export const mcpScalingScenarios = [
  {
    name: "run_document_review" as const satisfies McpToolName,
    kind: "document-review" as const,
    budget: { maxStatements: 12, maxTransactionRoundTrips: 6 },
    measure: measureDocumentReview,
  },
  {
    name: "read_document_review" as const satisfies McpToolName,
    kind: "document-review" as const,
    budget: { maxStatements: 6, maxTransactionRoundTrips: 6 },
    measure: measureDocumentReview,
  },
  {
    name: "lookup_court_proceeding" satisfies McpToolName,
    kind: "external-read" as const,
    measure: measureInfoSoudLookup,
  },
  {
    name: "create_organization" satisfies McpToolName,
    kind: "account-create" as const,
    measure: measureCreateOrganizationTool,
  },
  {
    name: "verify_quote" satisfies McpToolName,
    kind: "stored-decision" as const,
    measure: measureVerifyQuote,
  },
  {
    name: "compare_documents_download" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureCompareDocumentsDownload,
  },
  {
    name: "read_file_delivery_text" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureReadFileDeliveryText,
  },
  {
    name: "list_documents" satisfies McpToolName,
    kind: "database-page" as const,
    measure: async (fixture: ReadFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const scopedDb: ScopedDb = async (work) =>
          (await fixture.safeDb(work)).unwrap();
        const response = await mcpToolHandler(
          DOCUMENT_TOOL_SET,
          "list_documents",
        )({
          args: { matter_id: fixture.workspaceId, limit: 10 },
          context: asTestRaw<AuthorizedMcpRequestContext>({
            userId: fixture.userId,
            organizationId: fixture.organizationId,
            memberRole: "owner",
            accessibleWorkspaceIdSet: new Set([fixture.workspaceId]),
            scopedDb,
          }),
        });
        if (
          !("egress" in response) ||
          !isRecord(response.payload) ||
          !isUnknownArray(response.payload.documents)
        ) {
          return panic(
            "list_documents scaling requires a successful egress payload",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response.payload)),
          rows: response.payload.documents.length,
        };
      }),
  },
  {
    name: "search_guidance" satisfies McpToolName,
    kind: "database-page" as const,
    measure: measureSearchGuidanceTool,
  },
  {
    name: "read_guidance" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureReadGuidanceTool,
  },
  {
    name: "read_site_notes" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureReadSiteNotesTool,
  },
  {
    name: "search_memory" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureSearchMemoryTool,
  },
  {
    name: "search_library" satisfies McpToolName,
    kind: "database-page" as const,
    measure: measureSearchLibraryTool,
  },
  {
    name: "read_library_section" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureReadLibrarySectionTool,
  },
  {
    name: "list_case_law_courts" satisfies McpToolName,
    kind: "database-page" as const,
    measure: measureCourtCatalogTool,
  },
  {
    name: "reformat_into_template_download" satisfies McpToolName,
    kind: "database-read" as const,
    measure: measureReformatDownloadTool,
  },
  {
    name: "mint_web_handoff" satisfies McpToolName,
    kind: "credential-mint" as const,
    measure: measureWebHandoff,
    measurePlain: measurePlainWebHandoff,
  },
];
