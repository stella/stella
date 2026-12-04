import { panic } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import {
  mcpToolArgs,
  mcpToolDefinition,
} from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { seedEntityReadScaling } from "@/api/tests/read-scaling/entity-fixture";
import {
  measurePlainWebHandoff,
  measureWebHandoff,
} from "@/api/tests/read-scaling/handoff";

import {
  measureBusinessRegistryFilingRead,
  measureBusinessRegistryFilings,
} from "./business-registry-filings";
import { measureCourtCatalogTool } from "./case-law-courts";
import { measureInfoSoudLookup } from "./infosoud";
import { measureCompareDocumentsDownload } from "./mcp-compare-download";
import { measureReadFileDeliveryText } from "./mcp-file-delivery-text";
import { measureReformatDownloadTool } from "./mcp-reformat-download";
import { measureCreateOrganizationTool } from "./organization-create";
import { measureReadSiteNotesTool } from "./site-notes";
import { measureReadGuidanceTool, measureSearchGuidanceTool } from "./soft-law";
import { measureVerifyQuote } from "./verify-quote";

type ReadFixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;

export const mcpScalingScenarios = [
  {
    name: "lookup_court_proceeding" satisfies McpToolName,
    kind: "external-read" as const,
    measure: measureInfoSoudLookup,
  },
  {
    name: "list_business_registry_filings" satisfies McpToolName,
    kind: "upstream-page" as const,
    measure: measureBusinessRegistryFilings,
  },
  {
    name: "read_business_registry_filing" satisfies McpToolName,
    kind: "upstream-file" as const,
    measure: measureBusinessRegistryFilingRead,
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
        const response = await DOCUMENT_TOOL_SET.handlers.list_documents({
          args: mcpToolArgs(
            mcpToolDefinition(DOCUMENT_TOOL_SET, "list_documents"),
            { matter_id: fixture.workspaceId, limit: 10 },
          ),
          context: asTestRaw<
            Parameters<
              typeof DOCUMENT_TOOL_SET.handlers.list_documents
            >[0]["context"]
          >({
            userId: fixture.userId,
            organizationId: fixture.organizationId,
            memberRole: "owner",
            accessibleWorkspaceIdSet: new Set([fixture.workspaceId]),
            scopedDb,
          }),
        });
        if (
          !("egress" in response) ||
          response.egress !== "structured" ||
          !isRecord(response.payload) ||
          !isUnknownArray(response.payload["documents"])
        ) {
          return panic(
            "list_documents scaling requires a successful egress payload",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response.payload)),
          rows: response.payload["documents"].length,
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
