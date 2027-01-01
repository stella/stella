/**
 * The read_statute calls `statute-coverage.ts` makes: the production MCP tool
 * pipeline (`handleMcpToolCall`), with the corpus reads it would make
 * answered by the synthetic consolidation
 * (`src/tests/fixtures/business-corporations-act-excerpt.ts`). No corpus,
 * database or network is read, so the same calls run in a unit test.
 */
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";

import {
  projectStatuteReader,
  projectStatuteVersion,
} from "@/api/handlers/legislation/reader-response";
import { toSafeId } from "@/api/lib/branded-types";
import { AMENDMENTS_NOT_TRACKED } from "@/api/lib/legal-search/legislation-amendments";
import { isRecord } from "@/api/lib/type-guards";
import type {
  McpRequestContext,
  McpRequestDataAccess,
} from "@/api/mcp/context";
import { handleMcpToolCall } from "@/api/mcp/tools";
import {
  BUSINESS_CORPORATIONS_ACT_ELI,
  BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS,
} from "@/api/tests/fixtures/business-corporations-act-excerpt";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

export const READ_STATUTE = "read_statute";

const STATUTE_ID = toSafeId<"legislationDocument">(
  "01a019c1-dac8-7000-86c9-5d3ec8b4022b",
);

/** The day every call reads the act on. */
const READ_DAY = "2026-01-01";

/** The consolidation every call reads, as the public statute read projects it. */
const STATUTE_DOCUMENT = {
  pendingChanges: AMENDMENTS_NOT_TRACKED,
  allowsDerivedAi: true,
  citedBy: {
    status: "counted" as const,
    count: 0,
    tracking: "partly_tracked" as const,
  },
  country: "CZE",
  createdAt: new Date("2024-07-19T00:00:00.000Z"),
  documentAst: {
    blocks: [...BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS],
    metadata: {
      caseNumber: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      ecli: null,
      keywords: [],
      statutes: [],
    },
    source: { documentId: "", printUrl: "", system: "eval", webUrl: "" },
    version: 1,
  },
  documentType: "act",
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  documentUrl: null,
  effectiveDate: "2014-01-01",
  eli: BUSINESS_CORPORATIONS_ACT_ELI,
  fulltext: null,
  id: STATUTE_ID,
  language: "cs",
  sections: null,
  slug: "90-2012-sb-zakon-o-obchodnich-korporacich",
  sourceUrl: `${BUSINESS_CORPORATIONS_ACT_ELI}/2024-07-19`,
  status: "current",
  statusDay: "2026-12-01",
  title: "Zákon o obchodních společnostech a družstvech",
  updatedAt: new Date("2024-07-19T00:00:00.000Z"),
  versionValidFrom: "2024-07-19",
  versionValidTo: null,
  claimCutoff: null,
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
} satisfies Parameters<typeof projectStatuteReader>[0];

/** The production pipeline, with the corpus reads answered by the fixture. */
export const callReadStatute = async (args: unknown) => {
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      organizationSettings: {
        findFirst: async () => await Promise.resolve(undefined),
      },
    },
  });
  const context: McpRequestContext & McpRequestDataAccess = {
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_statute_coverage"),
    userId: toSafeId<"user">("user_statute_coverage"),
    userEmail: "statute-coverage@example.invalid",
    recordAuditEvent: asTestRaw(async () => await Promise.resolve()),
    safeDb,
    scopedDb,
    testDependencies: {
      resolveStatuteExpression: async () =>
        await Promise.resolve({
          type: "expression",
          id: STATUTE_ID,
          asOf: READ_DAY,
        }),
      readPublicLegislationHandler: async (_id, _db, _surface, options) =>
        await Promise.resolve(
          projectStatuteReader(STATUTE_DOCUMENT, options?.asOf),
        ),
      listStatuteVersionsHandler: async () =>
        await Promise.resolve({
          items: [
            projectStatuteVersion({
              ...STATUTE_DOCUMENT,
              amendedBy: AMENDMENTS_NOT_TRACKED,
              isDefault: true,
            }),
          ],
          limit: 1,
          nextCursor: null,
        }),
    },
  };
  return await handleMcpToolCall({
    args: isRecord(args) ? args : {},
    context: authorizedMcpContextForTest(context),
    toolName: uncheckedMcpToolName(
      READ_STATUTE,
      "forwards the model's raw input, which the tool's schema checks when it runs",
    ),
  });
};

/** The JSON a tool result carries, or null when it carries none. */
export const payloadOf = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): unknown => {
  const item = result.content.at(0);
  return item?.type === "text" ? JSON.parse(item.text) : null;
};

type MatchedProvision = { anchor: string; headingPath: string[] };

/** The provisions a `query` answer listed; empty for any other answer. */
export const matchedProvisionsIn = (payload: unknown): MatchedProvision[] => {
  const statute = isRecord(payload) ? payload["statute"] : null;
  const matches = isRecord(statute) ? statute["matches"] : null;
  const provisions = isRecord(matches) ? matches["provisions"] : null;
  return Array.isArray(provisions)
    ? provisions.flatMap((provision) => {
        if (
          !isRecord(provision) ||
          typeof provision["anchor"] !== "string" ||
          !Array.isArray(provision["headingPath"])
        ) {
          return [];
        }
        return [
          {
            anchor: provision["anchor"],
            headingPath: provision["headingPath"].filter(
              (title) => typeof title === "string",
            ),
          },
        ];
      })
    : [];
};

/** A refusal's message. */
export const errorMessageIn = (payload: unknown): string => {
  const error = isRecord(payload) ? payload["error"] : null;
  return isRecord(error) && typeof error["message"] === "string"
    ? error["message"]
    : "refused";
};
