import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { buildSearchQuery, searchConsolidatedLegislation } from "@stll/boe";
import { sha256Hex } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import type { ThirdPartyOutboundReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { isirDocketPageHtml } from "@/api/lib/business-registries/__fixtures__/isir-docket-page";
import { lookupIsirProceeding } from "@/api/lib/business-registries/entity-checks";
import {
  createIsirDocketReader,
  isirDocketPageUrl,
  listIsirDocket,
} from "@/api/lib/business-registries/isir-docket";
import {
  createIsirDocumentReader,
  readIsirDocument,
} from "@/api/lib/business-registries/isir-document";
import { createIsirLookup } from "@/api/lib/business-registries/isir-proceeding";
import { parseStrippingUndeclaredKeys } from "@/api/lib/chat/tool-output-degrade";
import {
  INFO_SOUD_LOOKUP_ARGS,
  replayInfoSoudClient,
} from "@/api/mcp/__fixtures__/external-source/infosoud-replay";
import {
  replay,
  replayCounterpartyCheck,
  replayRegistryLookup,
  replayResponses,
} from "@/api/mcp/__fixtures__/external-source/replay";
import {
  COURT_PROCEEDING_DEFINITION,
  handleCourtProceedingTool,
} from "@/api/mcp/court-proceeding-tool";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { RESEARCH_ADMIN_TOOL_SET } from "@/api/mcp/research-admin-tools";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolHandler,
  getStaticMcpToolOutputContract,
  LAW_MCP_TOOL_DISPOSITION,
} from "@/api/mcp/static-tool-definitions";
import { requiresThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { wordToolResponse } from "@/api/mcp/tool-utils";
import { parseProvenance } from "@/api/tests/fixture-provenance";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const EMPTY_PAGE = {
  lines: [],
  imagePixels: 0,
  lacksFilledInText: false,
};

const fixtureRoot = `${import.meta.dir}/__fixtures__/external-source/`;

const replayBoeSearch = async (body: string) => {
  const response = await replay({
    body,
    sourceUrl: `https://www.boe.es/datosabiertos/api/legislacion-consolidada?${new URLSearchParams(
      {
        offset: "0",
        limit: "5",
        query: buildSearchQuery({}),
      },
    ).toString()}`,
    contentType: "application/json",
    operation: async () => await searchConsolidatedLegislation({ limit: 5 }),
  });
  const scopedDb = scopedDbDouble(() =>
    panic("BOE search must not reach the database"),
  );
  const context = authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_fixture"),
    userId: toSafeId<"user">("user_fixture"),
    userEmail: "fixture@example.test",
    recordAuditEvent: async () => {},
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: { searchConsolidatedLegislation: async () => response },
  });
  const result = await mcpToolHandler(
    RESEARCH_ADMIN_TOOL_SET,
    "search_boe_legislation",
  )({
    args: { query: "ley", limit: 5 },
    context,
  });
  if (isMcpEgressPlan(result) || result.status !== "success") {
    return panic("BOE fixture replay must return a successful search");
  }
  return result.data;
};

type SourceFixture = {
  file: string;
  capture: "recorded" | "synthetic";
  replay: (body: string) => Promise<unknown>;
};

// The handler marker derives this union: a new external read cannot omit fixtures.
// Registry captures use synthetic identities while retaining provider shapes.
const infoSoudContext = () => {
  const scopedDb = scopedDbDouble(() =>
    panic("InfoSoud lookup must not reach the database"),
  );
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_fixture"),
    userId: toSafeId<"user">("user_fixture"),
    userEmail: "fixture@example.test",
    recordAuditEvent: async () => panic("InfoSoud lookup does not mutate data"),
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
  });
};

const replayInfoSoudCase = async (body: string) => {
  const { client } = replayInfoSoudClient(body);
  const result = await handleCourtProceedingTool(
    { args: INFO_SOUD_LOOKUP_ARGS, context: infoSoudContext() },
    { infoSoudClient: client },
  );
  if (isMcpEgressPlan(result) || result.status !== "success") {
    return panic("InfoSoud fixture did not return a successful lookup");
  }
  const { proceeding } = result.data;
  if (proceeding.source !== "cz-infosoud") {
    return panic("InfoSoud fixture returned a different source");
  }
  expect(proceeding).toMatchObject({
    caseMark: "30 CDO 161/2024",
    courtCode: "NS",
    eventCount: 4,
    hearings: [],
  });
  expect(
    proceeding.events.map(({ caseMark, isRelatedCase }) => ({
      caseMark,
      isRelatedCase,
    })),
  ).toEqual(
    Array.from({ length: 4 }, () => ({
      caseMark: "30 CDO 161/2024 NSJIMBM",
      isRelatedCase: false,
    })),
  );
  return result.data;
};

const fixtures = {
  search_boe_legislation: [
    { file: "boe-search.json", capture: "recorded", replay: replayBoeSearch },
  ],
  lookup_business_registry: [
    {
      file: "brreg-agency.json",
      capture: "synthetic",
      replay: async (body) =>
        await replayRegistryLookup(body, grantThirdPartyOutboundPermit()),
    },
  ],
  lookup_court_proceeding: [
    {
      file: "infosoud-case.json",
      capture: "recorded",
      replay: replayInfoSoudCase,
    },
  ],
  check_counterparty: [
    {
      file: "adis-company.xml",
      capture: "synthetic",
      replay: replayCounterpartyCheck,
    },
  ],
} as const satisfies Record<
  ThirdPartyOutboundReadToolName,
  readonly [SourceFixture, ...SourceFixture[]]
>;

const externalReads = DEFAULT_MCP_TOOL_DEFINITIONS.filter((definition) => {
  const handler = getStaticMcpToolHandler(definition.name);
  if (handler === undefined) {
    return panic(`Missing MCP handler for ${definition.name}`);
  }
  return definition.access === "read" && requiresThirdPartyOutbound(handler);
}).map(({ name }) => name);

describe("external-source output contracts", () => {
  test("every external read registers a response fixture", () => {
    expect(
      Object.keys(fixtures).toSorted(),
      `Register a provider response fixture for every external read: ${externalReads.join(", ")}`,
    ).toEqual(externalReads.toSorted());
    for (const [name, disposition] of Object.entries(
      LAW_MCP_TOOL_DISPOSITION,
    )) {
      if (disposition === "upstream_connector") {
        expect(
          externalReads.some((read) => read === name),
          `Declare ${name} with withThirdPartyOutbound`,
        ).toBe(true);
      }
    }
  });

  test("ISIR uses the file number to return a proceeding without debtor data", async () => {
    const body = await Bun.file(
      new URL(
        "../../../../packages/business-registries/src/entity-checks/__fixtures__/isir-file-found.xml",
        import.meta.url,
      ),
    ).text();
    const sourceUrl =
      "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=F2B4471781CF4A688CF3104C85385B85";
    const page = isirDocketPageHtml(
      "KSOS 25 INS 61432 / 2016",
      {
        C: [
          {
            number: "C1 - 1",
            date: "12.09.2025",
            time: "13:56",
            titles: ["Žaloba", "Přílohy"],
            documentId: "63000001",
            dispute: "33 ICM 7 / 2025",
          },
        ],
        P: [
          {
            number: "P1 - 1",
            date: "10.05.2016",
            time: "08:00",
            titles: ["Přihláška pohledávky"],
          },
        ],
      },
      {
        trustees: [
          { role: "Insolvenční správce", name: "Mgr. Bohdana Křepelková" },
        ],
        claimsDeadline: "11.07.2016",
      },
    );
    const documentUrl =
      "https://isir.justice.cz/isir/doc/dokument.PDF?id=63000001";
    const pageUrls: string[] = [];
    const dependencies: Parameters<typeof createIsirDocketReader>[0] = {
      reservePage: async () => await Promise.resolve(Result.ok(undefined)),
      fetchStream: async ({ url }) => {
        pageUrls.push(String(url));
        return await Promise.resolve(
          Result.ok({
            ok: true,
            status: 200,
            headers: new Headers(),
            body: new Blob([page]).stream(),
          }),
        );
      },
      now: () => Temporal.Instant.from("2026-12-17T12:00:00Z"),
    };
    const readDocket = createIsirDocketReader(dependencies);
    const readDocument = createIsirDocumentReader({
      ...dependencies,
      readPages: async () =>
        await Promise.resolve({
          status: "read",
          value: [
            { ...EMPTY_PAGE, lines: ["Žalobce navrhuje tento rozsudek"] },
            EMPTY_PAGE,
          ],
        }),
    });
    const lookupIsir = createIsirLookup({
      lookupProceeding: lookupIsirProceeding,
      listDocket: async (options) => await listIsirDocket(options, readDocket),
      readDocument: async (options) =>
        await readIsirDocument(options, { readDocket, readDocument }),
      now: () => 0,
    });
    const lookUp = async (document_url?: string) =>
      await handleCourtProceedingTool(
        {
          args: {
            source: {
              type: "cz-isir",
              file_number: "25 INS 61432/2016",
              court: "KSOS",
              ...(document_url === undefined ? {} : { document_url }),
            },
          },
          context: infoSoudContext(),
        },
        { lookupIsir },
      );
    const { response, read } = await replayResponses(
      [
        {
          body,
          sourceUrl:
            "https://isir.justice.cz:8443/isir_cuzk_ws/IsirWsCuzkService",
          contentType: "text/xml; charset=utf-8",
          requests: 2,
        },
      ],
      async () => ({
        response: await lookUp(),
        read: await lookUp(documentUrl),
      }),
    );
    // The document is the only request the second lookup adds.
    expect(pageUrls).toEqual([isirDocketPageUrl(sourceUrl) ?? "", documentUrl]);
    expect(read).toMatchObject({
      status: "success",
      data: {
        proceeding: {
          fileNumber: "25 INS 61432/2016",
          docket: {
            status: "document",
            documentUrl,
            filing: { number: "C1-1", title: "Žaloba; Přílohy" },
            pageCount: 2,
            pages: [{ page: 1, text: "Žalobce navrhuje tento rozsudek" }],
            pagesNotFullyRead: ["2"],
            nextCursor: null,
          },
        },
      },
    });
    expect(response).toEqual({
      status: "success",
      data: {
        proceeding: {
          source: "cz-isir",
          fileNumber: "25 INS 61432/2016",
          court: "Krajský soud v Ostravě",
          courtCode: "KSOS",
          phase: "ongoing",
          stateCode: "REORGANIZ",
          insolvencyDeclaredOn: "2016-05-09",
          insolvencyEndedOn: null,
          sourceDataAsOf: "2026-12-02T09:26:35.000Z",
          source_url: sourceUrl,
          docket: {
            status: "listed",
            readAt: "2026-12-17T12:00:00Z",
            details: {
              trustees: [
                {
                  role: "Insolvenční správce",
                  name: "Mgr. Bohdana Křepelková",
                },
              ],
              claimsDeadline: "2016-07-11",
              proceedingEndedOn: null,
            },
            disputes: [
              {
                fileNumber: "33 ICm 7/2025",
                openedAt: "2025-09-12T13:56:00+02:00",
                latestFilingAt: "2025-09-12T13:56:00+02:00",
                filings: 1,
              },
            ],
            filings: [
              {
                number: "C1-1",
                publishedAt: "2025-09-12T13:56:00+02:00",
                title: "Žaloba; Přílohy",
                earlierEntries: [],
                documentUrl:
                  "https://isir.justice.cz/isir/doc/dokument.PDF?id=63000001",
                attachmentUrl: null,
                finalOn: [],
                disputeFileNumber: "33 ICm 7/2025",
                appealFileNumber: null,
              },
            ],
            filingsTotal: 1,
            nextCursor: null,
          },
        },
      },
    });
  });

  test("invalid InfoSoud file numbers are refused before any upstream request", async () => {
    const { client, requests } = replayInfoSoudClient("");
    const context = infoSoudContext();
    for (const file_number of [
      "30 Cdo 161/2024 NS",
      "30 Cdo 161/24",
      "30 Cdo 161/0000",
    ]) {
      const result = wordToolResponse(
        await handleCourtProceedingTool(
          {
            args: { source: { ...INFO_SOUD_LOOKUP_ARGS.source, file_number } },
            context,
          },
          { infoSoudClient: client },
        ),
        boundaryInputSchema(COURT_PROCEEDING_DEFINITION),
      );
      expect(result).toMatchObject({
        status: "error",
        error: {
          code: "validation_error",
          issues: [expect.objectContaining({ path: "source.file_number" })],
        },
      });
    }
    expect(requests).toEqual([]);
  });

  for (const [toolName, recordings] of Object.entries(fixtures)) {
    test(`${toolName} preserves every provider-response field`, async () => {
      expect(
        recordings.length,
        `Register a response fixture for ${toolName}`,
      ).toBeGreaterThan(0);
      const contract =
        getStaticMcpToolOutputContract(toolName) ??
        panic(`Missing output contract for ${toolName}`);
      for (const fixture of recordings) {
        const path = `${fixtureRoot}${fixture.file}`;
        const bytes = await Bun.file(path).bytes();
        const sidecar = await Bun.file(`${path}.provenance.json`).text();
        const provenance: unknown = JSON.parse(sidecar);
        expect(provenance).toMatchObject({
          capture: fixture.capture,
          sha256: sha256Hex(bytes),
        });
        if (fixture.capture === "recorded") {
          expect(parseProvenance(sidecar)?.capture).toBe("recorded");
        } else {
          expect(provenance).toMatchObject({ note: expect.any(String) });
        }
        const data = await fixture.replay(new TextDecoder().decode(bytes));
        const parsed = parseStrippingUndeclaredKeys(
          contract.outputSchemaSource,
          contract.project(data),
        );
        if (Result.isError(parsed)) {
          expect(
            parsed.error,
            `${toolName}: ${fixture.file} violates its output contract`,
          ).toBeUndefined();
          expect.unreachable();
        }
        expect(
          parsed.value.undeclaredPaths,
          `${toolName}: ${fixture.file}`,
        ).toEqual([]);
      }
    });
  }
});
