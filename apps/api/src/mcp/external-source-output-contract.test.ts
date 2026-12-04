import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { buildSearchQuery, searchConsolidatedLegislation } from "@stll/boe";
import { SbirkaUnreadablePageError } from "@stll/business-registries/sbirka";
import { sha256Hex } from "@stll/sha256/bun";

import type { ThirdPartyOutboundReadToolName } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createSbirkaClient,
  createSbirkaFilingsCache,
} from "@/api/lib/business-registries/sbirka-access";
import { parseStrippingUndeclaredKeys } from "@/api/lib/chat/tool-output-degrade";
import { FileScanFailedError } from "@/api/lib/file-scan/scan-upload";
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
  handleListBusinessRegistryFilings,
  handleReadBusinessRegistryFiling,
} from "@/api/mcp/business-registry-filing-tools";
import type { McpRequestContext } from "@/api/mcp/context";
import { handleCourtProceedingTool } from "@/api/mcp/court-proceeding-tool";
import { DOCUMENT_TOOL_HANDLERS } from "@/api/mcp/document-tools";
import { RESEARCH_ADMIN_TOOL_HANDLERS } from "@/api/mcp/research-admin-tools";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  getStaticMcpToolHandler,
  getStaticMcpToolOutputContract,
  LAW_MCP_TOOL_DISPOSITION,
} from "@/api/mcp/static-tool-definitions";
import { requiresThirdPartyOutbound } from "@/api/mcp/third-party-outbound";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { parseProvenance } from "@/api/tests/fixture-provenance";
import { advisoryExecutionRows } from "@/api/tests/fixtures/aggregate-lock-order";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { sbirkaGlobalFetch } from "@/api/tests/helpers/sbirka-global-fetch";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock, toSafeDbMock } from "@/api/tests/scoped-db-mock";

const fixtureRoot = `${import.meta.dir}/__fixtures__/external-source/`;
const sbirkaFixtureRoot = `${import.meta.dir}/../../../../packages/business-registries/src/sbirka/__fixtures__/`;

const fixtureContext = (
  testDependencies: NonNullable<McpRequestContext["testDependencies"]>,
) => {
  const scopedDb = asTestRaw<Parameters<typeof toSafeDbMock>[0]>(() =>
    panic("An upstream public registry fixture must not reach the database"),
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
    recordAuditEvent: async () => {},
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies,
  });
};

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
  const context = fixtureContext({
    searchConsolidatedLegislation: async () => response,
  });
  const result = await RESEARCH_ADMIN_TOOL_HANDLERS.search_boe_legislation({
    args: { query: "ley", limit: 5 },
    context,
  });
  if (isMcpEgressPlan(result) || result.status !== "success") {
    return panic("BOE fixture replay must return a successful search");
  }
  return result.data;
};

type SourceFixture = {
  root?: string;
  file: string;
  capture: "recorded" | "synthetic";
  replay: (body: string) => Promise<unknown>;
};

const readFixture = async (fixture: Omit<SourceFixture, "replay">) => {
  const path = `${fixture.root ?? fixtureRoot}${fixture.file}`;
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
  return new TextDecoder().decode(bytes);
};

const replaySbirkaListing = async (filings: string) => {
  const search = await readFixture({
    root: sbirkaFixtureRoot,
    file: "search-company.html",
    capture: "synthetic",
  });
  const context = fixtureContext({
    listSbirkaFilings: createSbirkaFilingsCache({
      now: () => 0,
      createClient: () =>
        createSbirkaClient({
          sha256Hex,
          send: sbirkaGlobalFetch,
          reserveRequest: async () => ({ allowed: true }),
        }),
    }),
  });
  const result = await replayResponses(
    [
      {
        sourceUrl: "https://or.justice.cz/ias/ui/rejstrik-$firma?ico=99000008",
        body: search,
        contentType: "text/html; charset=utf-8",
      },
      {
        sourceUrl:
          "https://or.justice.cz/ias/ui/vypis-sl-firma?subjektId=10001",
        body: filings,
        contentType: "text/html; charset=utf-8",
      },
    ],
    async () =>
      await handleListBusinessRegistryFilings({
        args: { registry: "cz-sbirka-listin", query: "99000008" },
        context,
      }),
  );
  if (isMcpEgressPlan(result) || result.status !== "success") {
    return panic(
      "Czech register fixture replay must return a successful listing",
    );
  }
  expect(result.data.filings).toHaveLength(3);
  expect(result.data.filings.at(0)).toEqual(
    expect.objectContaining({
      source_url: expect.stringMatching(
        /^https:\/\/or\.justice\.cz\/ias\/ui\/vypis-sl-detail\?/u,
      ),
    }),
  );
  return result.data;
};

const sbirkaDetailUrl =
  "https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001";
const sbirkaFilingId = "cz-sbirka:90000001:10001:70001";
const sbirkaXhtml =
  '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Výroční zpráva za rok 2025</p></body></html>';
const sbirkaXhtmlFilename = "99990000LHOTICE00042-2025-12-31-1-cs.xhtml";

const replaySbirkaRead = async (
  detail: string,
  context: ReturnType<typeof fixtureContext>,
) =>
  await replayResponses(
    [
      {
        sourceUrl: sbirkaDetailUrl,
        body: detail,
        contentType: "text/html; charset=utf-8",
      },
      {
        sourceUrl:
          "https://or.justice.cz/ias/content/download?id=11111111111111111111111111111111",
        body: sbirkaXhtml,
        contentType: "application/xhtml+xml",
      },
    ],
    async () =>
      await handleReadBusinessRegistryFiling({
        args: { filing_id: sbirkaFilingId, include_text: false },
        context,
      }),
  );

const sbirkaReplayClient = () =>
  createSbirkaClient({
    sha256Hex,
    send: sbirkaGlobalFetch,
    reserveRequest: async () => ({ allowed: true }),
  });

const replaySbirkaFiling = async (detail: string) => {
  const delivered = {
    fileName: sbirkaXhtmlFilename,
    contentType: "application/xhtml+xml" as const,
    sizeBytes: Buffer.byteLength(sbirkaXhtml),
    sha256: sha256Hex(sbirkaXhtml),
    downloadUrl: "https://files.example.test/delivered-filing",
    expiresAt: "2026-12-02T11:50:00.000Z",
    source_url: sbirkaDetailUrl,
  };
  const context = fixtureContext({
    sbirkaClientForActor: sbirkaReplayClient,
    storeFileDelivery: ({ bytes, contentType, fileName, sourceUrl }) => {
      expect({
        sizeBytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        contentType,
        fileName,
        sourceUrl,
      }).toEqual({
        sizeBytes: delivered.sizeBytes,
        sha256: delivered.sha256,
        contentType: delivered.contentType,
        fileName: delivered.fileName,
        sourceUrl: delivered.source_url,
      });
      return Promise.resolve(
        Result.ok({
          delivery: delivered,
          uploadId: toSafeId<"fileComparisonUpload">(
            "019c4000-0000-7000-8000-000000000001",
          ),
        }),
      );
    },
  });
  const result = await replaySbirkaRead(detail, context);
  if (isMcpEgressPlan(result) || result.status !== "success") {
    return panic(
      "Czech register fixture replay must deliver the original filing",
    );
  }
  expect(result.data).toMatchObject({
    ...delivered,
    source_url: sbirkaDetailUrl,
  });
  return result.data;
};

// The handler marker derives this union: a new external read cannot omit fixtures.
// Registry captures use synthetic identities while retaining provider shapes.
const infoSoudContext = () => {
  const scopedDb = asTestRaw<Parameters<typeof toSafeDbMock>[0]>(() =>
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
      replay: async (body) => {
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
      },
    },
  ],
  list_business_registry_filings: [
    {
      root: sbirkaFixtureRoot,
      file: "filings-company.html",
      capture: "synthetic",
      replay: replaySbirkaListing,
    },
  ],
  read_business_registry_filing: [
    {
      root: sbirkaFixtureRoot,
      file: "detail-xhtml.html",
      capture: "synthetic",
      replay: replaySbirkaFiling,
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
    const response = await replay({
      body,
      sourceUrl: "https://isir.justice.cz:8443/isir_cuzk_ws/IsirWsCuzkService",
      contentType: "text/xml; charset=utf-8",
      expectedRequests: 2,
      operation: async () =>
        await handleCourtProceedingTool({
          args: {
            source: {
              type: "cz-isir",
              file_number: "25 INS 10525/2016",
              court: "KSOS",
            },
          },
          context: infoSoudContext(),
        }),
    });
    expect(response).toEqual({
      status: "success",
      data: {
        proceeding: {
          source: "cz-isir",
          fileNumber: "25 INS 10525/2016",
          court: "Krajský soud v Ostravě",
          courtCode: "KSOS",
          phase: "ongoing",
          stateCode: "REORGANIZ",
          insolvencyDeclaredOn: "2016-05-09",
          insolvencyEndedOn: null,
          sourceDataAsOf: "2026-12-02T09:26:35.000Z",
          source_url:
            "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=F2B4471781CF4A688CF3104C85385B85",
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
      const result = await handleCourtProceedingTool(
        {
          args: { source: { ...INFO_SOUD_LOOKUP_ARGS.source, file_number } },
          context,
        },
        { infoSoudClient: client },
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

  test("a register page the read cannot use says not to retry", async () => {
    const result = await handleListBusinessRegistryFilings({
      args: { registry: "cz-sbirka-listin", query: "99000008" },
      context: fixtureContext({
        listSbirkaFilings: async () =>
          Result.err(
            new SbirkaUnreadablePageError({
              message: "The page lacks its results",
            }),
          ),
      }),
    });
    expect(result).toMatchObject({
      status: "error",
      error: {
        code: "upstream_unavailable",
        hint: "Don't retry; open the Collection of Deeds on the official register.",
        retryable: false,
      },
    });
  });

  test("rejects malformed filing IDs before any upstream work", async () => {
    const result = await handleReadBusinessRegistryFiling({
      args: { filing_id: "not-a-filing-id" },
      context: fixtureContext({
        sbirkaClientForActor: () =>
          panic("Invalid input must not query the register"),
      }),
    });
    expect(result).toMatchObject({
      status: "error",
      error: {
        code: "validation_error",
        issues: [
          {
            path: "filing_id",
            message:
              "Use a filing id returned by list_business_registry_filings.",
          },
        ],
      },
    });
  });

  test("returns retry guidance when the file scanner is unavailable", async () => {
    const context = fixtureContext({
      sbirkaClientForActor: sbirkaReplayClient,
      scanUpload: async () =>
        Result.err(
          new FileScanFailedError({ message: "File security scan is busy" }),
        ),
      storeFileDelivery: () => panic("An unscanned file must not be delivered"),
    });
    const detail = await readFixture({
      root: sbirkaFixtureRoot,
      file: "detail-xhtml.html",
      capture: "synthetic",
    });
    expect(await replaySbirkaRead(detail, context)).toMatchObject({
      status: "error",
      error: {
        code: "internal_error",
        message: "File security scan is unavailable",
        hint: "Retry read_business_registry_filing with the same arguments.",
        retryable: true,
      },
    });
  });

  test("saves a filing delivery obtained without a matter into a matter", async () => {
    const storage = startFakeS3();
    try {
      const readContext = fixtureContext({
        sbirkaClientForActor: sbirkaReplayClient,
      });
      let uploadId: string | undefined;
      const database = createScopedDbMock({
        execute: (statement: unknown) =>
          Promise.resolve(
            advisoryExecutionRows(statement) ?? [
              {
                organization_rows: 0,
                organization_bytes: 0,
                user_rows: 0,
                user_bytes: 0,
              },
            ],
          ),
        insert: () => ({
          values: (row: { id: string }) => {
            uploadId = row.id;
            return Promise.resolve();
          },
        }),
        query: {
          fileComparisonUploads: {
            findFirst: async () =>
              uploadId === undefined ? undefined : { id: uploadId },
          },
        },
      });
      const detail = await readFixture({
        root: sbirkaFixtureRoot,
        file: "detail-xhtml.html",
        capture: "synthetic",
      });
      const filing = await replaySbirkaRead(detail, {
        ...readContext,
        ...database,
      });
      if (isMcpEgressPlan(filing) || filing.status !== "success") {
        return panic("Filing tool must issue an owned delivery");
      }

      const matterId = toSafeId<"workspace">(
        "00000000-0000-4000-8000-000000000001",
      );
      const entityId = toSafeId<"entity">(
        "00000000-0000-4000-8000-000000000002",
      );
      const saved = await DOCUMENT_TOOL_HANDLERS.save_document({
        args: { download_url: filing.data.downloadUrl, matter_id: matterId },
        context: {
          ...readContext,
          ...database,
          accessibleWorkspaceIds: [matterId],
          accessibleWorkspaceIdSet: new Set([matterId]),
          accessibleWorkspaceStatusById: new Map([[matterId, "active"]]),
          accessibleWorkspaces: [{ id: matterId, status: "active" }],
          testDependencies: {
            createEntityFromBufferOnce: (input) => {
              expect(input).toMatchObject({
                workspaceId: matterId,
                fileName: sbirkaXhtmlFilename,
                mimeType: "application/xhtml+xml",
              });
              expect(new TextDecoder().decode(input.buffer)).toBe(sbirkaXhtml);
              return Promise.resolve(
                Result.ok({
                  entityId,
                  entityVersionId: toSafeId<"entityVersion">(
                    "00000000-0000-4000-8000-000000000003",
                  ),
                  fieldId: toSafeId<"field">(
                    "00000000-0000-4000-8000-000000000004",
                  ),
                  fileName: input.fileName,
                  renamed: false,
                }),
              );
            },
          },
        },
      });
      expect(saved).toMatchObject({ status: "success", data: { entityId } });
      expect(storage.requests.map(({ method }) => method)).toEqual([
        "PUT",
        "HEAD",
        "GET",
      ]);
    } finally {
      storage.stop();
    }
  });

  test("a filing with several attachments returns choices before downloading", async () => {
    const attachments = ["financial-statements.xhtml", "annual-report.pdf"].map(
      (filename) => ({
        id: `cz-sbirka-attachment:${sha256Hex(JSON.stringify([filename, 1]))}`,
        filename,
        pages: null,
        advertisedSizeBytes: null,
        downloadUrl:
          "https://or.justice.cz/ias/content/download?id=11111111111111111111111111111111",
      }),
    );
    const context = fixtureContext({
      sbirkaClientForActor: () => ({
        ...sbirkaReplayClient(),
        resolveFiling: () =>
          Promise.resolve(
            Result.ok({
              id: sbirkaFilingId,
              reference: "B 99999/SL315/MSPH",
              sourceUrl: sbirkaDetailUrl,
              attachments,
            }),
          ),
        download: () => panic("An ambiguous choice must not download a file"),
      }),
    });
    const result = await handleReadBusinessRegistryFiling({
      args: { filing_id: sbirkaFilingId },
      context,
    });
    if (
      isMcpEgressPlan(result) ||
      result.status !== "error" ||
      result.error.type !== "structured"
    ) {
      return panic(
        "An ambiguous attachment choice must return an actionable error",
      );
    }
    expect(result.error).toMatchObject({
      code: "attachment_required",
      issues: attachments.map(({ filename, id }) => ({
        path: "attachment_id",
        message: `${filename} (${id})`,
      })),
    });
    expect(JSON.stringify(result.error)).not.toContain("/ias/content/download");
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
        const data = await fixture.replay(await readFixture(fixture));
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
