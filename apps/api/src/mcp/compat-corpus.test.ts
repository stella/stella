import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result } from "better-result";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import type { InferOutput } from "valibot";

import { normalizeCountry } from "@stll/agent-input";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import type { DecisionTextIncompleteReason } from "@stll/api-contract/case-law-text-field";
import { DECISION_TEXT_INCOMPLETE_REASONS } from "@stll/api-contract/case-law-text-field";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
} from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import type { searchDecisionsHandler } from "@/api/handlers/case-law/decisions/search";
import { runTracedCaseLawSearch } from "@/api/handlers/case-law/decisions/search-telemetry";
import type { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { toSafeId } from "@/api/lib/branded-types";
import {
  corpusCountryQuotas,
  rankCorpusCountries,
} from "@/api/lib/legal-search/case-law-multi-country";
import { LEGAL_SEARCH_PROJECTION } from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import type { COMPAT_SEARCH_OUTPUT_SCHEMA } from "@/api/mcp/compat-contract";
import {
  readCompatStatute,
  resolveCompatCorpusScope,
} from "@/api/mcp/compat-corpus";
import { LAW_COMPAT_TOOL_SET } from "@/api/mcp/compat-law-tools";
import { encodeCompatSearchCursor } from "@/api/mcp/compat-shared";
import { COMPAT_TOOL_SET } from "@/api/mcp/compat-tools";
import type { McpMode } from "@/api/mcp/constants";
import { finalizeToolEgress } from "@/api/mcp/egress";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import { serializeToolResult, wordToolResponse } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { CORPUS_SCAN_ENDS } from "@/api/tests/helpers/corpus-scan-ends";
import { ecfrAuthority } from "@/api/tests/helpers/ecfr-authority";
import { heldDecisionReadState } from "@/api/tests/helpers/held-decision-read";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import type {
  SearchHandlerFixture,
  SearchHandlerPage,
} from "@/api/tests/helpers/search-handler-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

/**
 * The OpenAI-compatible pair reaching the public legal corpus.
 *
 * Two audiences serve `search`/`fetch` under the same wire names: the default
 * one reads matters and the corpus, the law one reads the corpus alone. The
 * suite pins both, plus what the corpus gate being closed means, plus the
 * merged cursor's round trip.
 */

const WORKSPACE_ID = "00000000-0000-4000-8000-0000000a0001";
const ENTITY_ID = "00000000-0000-4000-8000-0000000e0001";
const DECISION_ID = "00000000-0000-4000-8000-0000000d0001";
const STATUTE_ELI = "/eli/cz/sb/2012/89";
const APP_BASE_URL = getAppBaseUrl();

const searchProviderSearchMock = mock();
const searchDecisionsHandlerMock =
  mock<
    SearchHandlerFixture<
      typeof searchDecisionsHandler<typeof LEGAL_SEARCH_PROJECTION.citation>
    >
  >();
const searchLegislationHandlerMock =
  mock<
    SearchHandlerFixture<
      typeof searchLegislationHandler<typeof LEGAL_SEARCH_PROJECTION.citation>
    >
  >();
const readGatedDecisionMock = mock();
const resolveStatuteExpressionMock = mock();
const readPublicLegislationHandlerMock = mock();
const anonymizeTextFieldsMock = mock();

const emptyCatalogsByWorkspace = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) =>
  await Promise.resolve(
    new Map(workspaceIds.map((workspaceId) => [workspaceId, []])),
  );

const decisionHit = {
  decisionId: DECISION_ID,
  caseNumber: "29 Cdo 1234/2020",
  caseNumberType: "case-number",
  ecli: null,
  identifiers: [{ type: "case-number", value: "29 Cdo 1234/2020" }],
  identifiersOmitted: 0,
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  courtTier: "supreme",
  country: "CZE",
  language: "cs",
  languageAlternates: [],
  decisionDate: "2020-01-01",
  decisionType: "judgment",
  decisionTypeKind: "judgment",
  slug: "29-cdo-1234-2020",
  sourceUrl: "https://example.test/decision",
  headnote: { type: "absent", reason: "not_published" },
  keywords: null,
  textAvailability: "available",
  textWithheldReason: null,
  citationCount: 0,
  citationAuthority: 0,
  matchingPassages: 1,
  createdAt: "2020-01-01T00:00:00.000Z",
} as const satisfies SearchHandlerPage<
  typeof searchDecisionsHandler<typeof LEGAL_SEARCH_PROJECTION.citation>
>["hits"][number];

const statuteHit = {
  documentId: "00000000-0000-4000-8000-0000000f0001",
  country: "CZE",
  eli: STATUTE_ELI,
  slug: null,
  title: "Občanský zákoník",
  documentType: "act",
  effectiveDate: "2014-01-01",
  language: "cs",
  score: 1,
  sourceUrl: "https://example.test/sb/2012/89",
  status: "current",
  match: { type: "strict" },
  wordingCheck: "dated_wording",
  versionValidFrom: "2014-01-01",
  versionValidTo: null,
} as const satisfies SearchHandlerPage<
  typeof searchLegislationHandler<typeof LEGAL_SEARCH_PROJECTION.citation>
>["items"][number];

/**
 * `practiceJurisdictions` is the only jurisdiction signal this pair has. The
 * default fixture leaves the organization without one, which is what the
 * corpus reads as "every admitted country".
 */
const createContext = ({
  practiceJurisdictions = null,
  searchProvider = () => ({ search: searchProviderSearchMock }),
  contentReadFails = false,
  workspaceReadFails = false,
}: {
  contentReadFails?: boolean;
  practiceJurisdictions?: { countryCode: string; isPrimary: boolean }[] | null;
  searchProvider?: () => unknown;
  workspaceReadFails?: boolean;
} = {}): AuthorizedMcpRequestContext => {
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      organizationSettings: {
        findFirst: async () =>
          await Promise.resolve(
            practiceJurisdictions === null
              ? undefined
              : { practiceJurisdictions },
          ),
      },
      extractedContent: {
        findMany: async () =>
          contentReadFails
            ? await Promise.reject(new Error("content read failed"))
            : [
                {
                  entityId: ENTITY_ID,
                  workspaceId: WORKSPACE_ID,
                  ciphertext: "unused",
                  iv: "unused",
                  charCount: 1,
                  language: null,
                  extractedAt: new Date("2026-01-02"),
                  sourceEntityVersionId: "version_1",
                  sourceFieldId: "field_1",
                  sourceFileId: "file_1",
                  sourceSha256Hex: "a".repeat(64),
                  ocrRunId: null,
                  entity: {
                    name: "SPA",
                    workspaceId: WORKSPACE_ID,
                    workspace: { status: "active" },
                    currentVersion: {
                      id: "version_1",
                      createdAt: new Date("2026-01-01"),
                      deletedAt: null,
                      fields: [
                        {
                          id: "field_1",
                          content: {
                            type: "file",
                            version: 1,
                            id: "file_1",
                            fileName: "SPA.pdf",
                            mimeType: "application/pdf",
                            sizeBytes: 1,
                            encrypted: false,
                            sha256Hex: "a".repeat(64),
                            pdfFileId: "pdf_1",
                          },
                        },
                      ],
                    },
                    versions: [{ id: "version_1" }],
                  },
                },
              ],
      },
    },
    selectDistinct: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () =>
            workspaceReadFails
              ? await Promise.reject(new Error("workspace read failed"))
              : await Promise.resolve([{ id: WORKSPACE_ID }]),
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          leftJoin: () => ({
            where: async () =>
              await Promise.resolve([
                {
                  entityId: ENTITY_ID,
                  workspaceId: WORKSPACE_ID,
                  fieldId: "field_1",
                },
              ]),
          }),
        }),
      }),
    }),
  });

  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">(WORKSPACE_ID)],
    accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(mock(async () => undefined)),
    safeDb,
    scopedDb,
    testDependencies: {
      anonymizeTextFields: asTestRaw(anonymizeTextFieldsMock),
      getSearchReader: asTestRaw(searchProvider),
      loadAnonymizationAllowlistCanonicalsByWorkspace: asTestRaw(
        emptyCatalogsByWorkspace,
      ),
      loadAnonymizationGazetteerEntriesByWorkspace: asTestRaw(
        emptyCatalogsByWorkspace,
      ),
      readGatedDecisionWithDocument: asTestRaw(readGatedDecisionMock),
      readPublicLegislationHandler: asTestRaw(readPublicLegislationHandlerMock),
      resolveStatuteExpression: asTestRaw(resolveStatuteExpressionMock),
      searchDecisionsHandler: asTestRaw(searchDecisionsHandlerMock),
      searchLegislationHandler: asTestRaw(searchLegislationHandlerMock),
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

type CompatPayload = {
  results?: InferOutput<typeof COMPAT_SEARCH_OUTPUT_SCHEMA>["results"];
  jurisdictionsNotSearched?: InferOutput<
    typeof COMPAT_SEARCH_OUTPUT_SCHEMA
  >["jurisdictionsNotSearched"];
  nextCursor?: string | null;
  id?: string;
  title?: string;
  text?: string;
  url?: string;
  source_url?: string;
  metadata?: { kind: string; textState?: string; workspaceId?: string };
  error?: { code: string; hint: string; issues?: { path: string }[] };
};

const run = async ({
  call,
  context,
  mode = "default",
}: {
  // Each call names its handler and arguments through `mcpToolHandler`, so
  // they are checked against the input that tool advertises.
  call: (
    context: AuthorizedMcpRequestContext,
  ) => McpToolResponse | Promise<McpToolResponse>;
  context: AuthorizedMcpRequestContext;
  mode?: McpMode;
}): Promise<CompatPayload> => {
  const response = wordToolResponse(await call(context), {});
  const result: CallToolResult = serializeToolResult(
    // The dispatch boundary forwards the context's anonymization seams to the
    // pipeline; this stands in for it so the suite exercises the same path.
    await finalizeToolEgress(
      {
        outputSchema: undefined,
        context,
        mode,
        response,
      },
      {
        anonymizeTextFields: context.testDependencies?.anonymizeTextFields,
        loadAnonymizationAllowlistCanonicalsByWorkspace:
          context.testDependencies
            ?.loadAnonymizationAllowlistCanonicalsByWorkspace,
        loadAnonymizationGazetteerEntriesByWorkspace:
          context.testDependencies
            ?.loadAnonymizationGazetteerEntriesByWorkspace,
      },
    ),
  );
  const item = result.content.at(0);
  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }
  return asTestRaw<CompatPayload>(JSON.parse(item.text));
};

const withPublicLaw = async (
  {
    featurePublicLaw,
    localDevOpen,
  }: { featurePublicLaw: boolean; localDevOpen: boolean },
  body: () => Promise<void>,
) => {
  const previousFeature = env.FEATURE_PUBLIC_LAW;
  testState.setConfig("FEATURE_PUBLIC_LAW", featurePublicLaw);
  const restoreRuntimeMode = setRuntimeModeForTesting({
    mode: localDevOpen ? RUNTIME_MODE.open : RUNTIME_MODE.strict,
  });
  try {
    await body();
  } finally {
    testState.setConfig("FEATURE_PUBLIC_LAW", previousFeature);
    restoreRuntimeMode();
  }
};

/** A context whose knowledge search provider is a tripwire, not a stub. */
const forbiddenSearchProvider = () => ({
  search: () => {
    throw new Error("the law audience must never search matter knowledge");
  },
});

beforeEach(() => {
  searchProviderSearchMock.mockReset();
  searchProviderSearchMock.mockResolvedValue({ hits: [], nextCursor: null });
  searchDecisionsHandlerMock.mockReset();
  // The corpus answers each country's request with that country's decisions.
  searchDecisionsHandlerMock.mockImplementation(
    async ({ body }: { body: unknown }) =>
      await Promise.resolve({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        hits:
          asTestRaw<{ country: string }>(body).country === decisionHit.country
            ? [decisionHit]
            : [],
        nextCursor: null,
      }),
  );
  searchLegislationHandlerMock.mockReset();
  // Likewise each country's statute request returns only that country's statutes.
  searchLegislationHandlerMock.mockImplementation(
    async (input: unknown) =>
      await Promise.resolve({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        items:
          asTestRaw<{ jurisdiction: string }>(input).jurisdiction ===
          statuteHit.country
            ? [statuteHit]
            : [],
        nextCursor: null,
      }),
  );
  readGatedDecisionMock.mockReset();
  readGatedDecisionMock.mockResolvedValue({
    ...decisionHit,
    id: DECISION_ID,
    citationsFrom: [],
    citationsTo: [],
    citationsNextCursor: null,
    documentAst: null,
    fulltext: "Rozsudek Nejvyššího soudu ze dne 1. 1. 2020.",
    aiUse: { text: true, publisherFields: true },
    textIncompleteReason: null,
    textWithheldReason: null,
  });
  resolveStatuteExpressionMock.mockReset();
  resolveStatuteExpressionMock.mockResolvedValue({
    type: "expression",
    asOf: "2020-01-01",
    id: "00000000-0000-4000-8000-0000000f0001",
  });
  readPublicLegislationHandlerMock.mockReset();
  readPublicLegislationHandlerMock.mockResolvedValue({
    ...statuteHit,
    wordingCheck: "dated_wording",
    id: "00000000-0000-4000-8000-0000000f0001",
    slug: "89-2012-obcansky-zakonik",
    documentAst: null,
    fulltext: "§ 1 Ustanovení tohoto zákona...",
    allowsDerivedAi: true,
    versionValidFrom: "2014-01-01",
    versionValidTo: null,
  });
  anonymizeTextFieldsMock.mockReset();
  anonymizeTextFieldsMock.mockImplementation(
    async ({ fields }: { fields: readonly string[] }) =>
      await Promise.resolve(
        Result.ok({
          entityCount: fields.length,
          fields: fields.map(() => "[REDACTED]"),
        }),
      ),
  );
});

const withCorpus = async (body: () => Promise<void>) =>
  await withPublicLaw({ featurePublicLaw: true, localDevOpen: false }, body);

/** The alpha-2 code the practice-jurisdiction column stores for a country. */
const alpha2Of = (alpha3: string): string | undefined => {
  const normalized = normalizeCountry(alpha3, { spelling: "alpha-3" });
  return normalized.ok ? (normalized.value.alpha2 ?? undefined) : undefined;
};

describe("practice jurisdictions rank the corpus countries", () => {
  const COUNTRY_POOL = ["AUT", "CZE", "DEU", "JPN", "POL", "SVK", "USA"];
  const admittedArbitrary = fc.uniqueArray(fc.constantFrom(...COUNTRY_POOL), {
    maxLength: COUNTRY_POOL.length,
  });
  const practisedArbitrary = fc.array(
    fc.record({
      alpha3: fc.constantFrom(...COUNTRY_POOL, "GBR"),
      isPrimary: fc.boolean(),
    }),
    { maxLength: 6 },
  );
  const rankOf = (
    country: string,
    practised: readonly { alpha3: string; isPrimary: boolean }[],
  ): number => {
    const entries = practised.filter(({ alpha3 }) => alpha3 === country);
    if (entries.some(({ isPrimary }) => isPrimary)) {
      return 0;
    }
    return entries.length > 0 ? 1 : 2;
  };

  test("the ranked list is exactly the admitted countries, each once", async () => {
    await assertProperty(
      "the ranked list is exactly the admitted countries, each once",
      fc.property(
        admittedArbitrary,
        practisedArbitrary,
        (admitted, practised) => {
          const ranked = rankCorpusCountries(admitted, practised);
          expect(ranked.length).toBe(admitted.length);
          expect(ranked.toSorted()).toEqual(admitted.toSorted());
        },
      ),
      {},
    );
  });

  test("primary leads, then practised, then the rest, each in admitted order", async () => {
    await assertProperty(
      "primary leads, then practised, then the rest, each in admitted order",
      fc.property(
        admittedArbitrary,
        practisedArbitrary,
        (admitted, practised) => {
          const ranked = rankCorpusCountries(admitted, practised);
          for (let index = 1; index < ranked.length; index += 1) {
            const previous = ranked[index - 1] ?? "";
            const current = ranked[index] ?? "";
            const order =
              rankOf(previous, practised) - rankOf(current, practised);
            expect(order).toBeLessThanOrEqual(0);
            if (order === 0) {
              expect(admitted.indexOf(previous)).toBeLessThan(
                admitted.indexOf(current),
              );
            }
          }
        },
      ),
      {},
    );
  });

  test("with no practice jurisdictions the admitted order is kept", () => {
    expect(rankCorpusCountries(["CZE", "POL", "SVK"], [])).toEqual([
      "CZE",
      "POL",
      "SVK",
    ]);
    expect(
      rankCorpusCountries(
        ["CZE", "POL", "SVK"],
        [
          { alpha3: "POL", isPrimary: false },
          { alpha3: "SVK", isPrimary: true },
        ],
      ),
    ).toEqual(["SVK", "POL", "CZE"]);
  });
});

describe("the corpus page cap split across countries", () => {
  // Exhaustive rather than sampled: the domain is 1..cap for two caps that are
  // constants, so every case a deployment can reach is checked here.
  const CAPS = [
    LIMITS.mcpCompatDecisionPageSizeDefault,
    LIMITS.mcpCompatStatutePageSizeDefault,
  ];

  test("quotas sum to exactly the cap for every admissible country count", () => {
    for (const cap of CAPS) {
      for (let count = 1; count <= cap; count += 1) {
        const quotas = corpusCountryQuotas(
          cap,
          Array.from({ length: count }, (_, index) => index),
        );
        const total = quotas.reduce((sum, { limit }) => sum + limit, 0);
        expect(total, `cap ${cap} across ${count} countries`).toBe(cap);
      }
    }
  });

  test("no country is given a zero quota, and the shares differ by at most one", () => {
    for (const cap of CAPS) {
      for (let count = 1; count <= cap; count += 1) {
        const limits = corpusCountryQuotas(
          cap,
          Array.from({ length: count }, (_, index) => index),
        ).map(({ limit }) => limit);
        expect(
          Math.min(...limits),
          `cap ${cap} across ${count}`,
        ).toBeGreaterThan(0);
        // The remainder goes to the first countries in the order they are asked, so the
        // largest and smallest share can differ by one hit and no more.
        expect(Math.max(...limits) - Math.min(...limits)).toBeLessThanOrEqual(
          1,
        );
      }
    }
  });

  test("each admitted country list fits inside its page cap", () => {
    // The companion to the module-load assertion in compat-corpus.ts: a
    // country whose share floored to zero would need a deferred-page scheme
    // this pair does not have, so admitting one more country than the cap is
    // a change that has to move the cap with it.
    expect(PUBLIC_CASE_LAW_COUNTRIES.length).toBeLessThanOrEqual(
      LIMITS.mcpCompatDecisionPageSizeDefault,
    );
    expect(PUBLIC_LEGISLATION_COUNTRIES.length).toBeLessThanOrEqual(
      LIMITS.mcpCompatStatutePageSizeDefault,
    );
  });

  test("a page asks each corpus for no more than its cap", async () => {
    await withCorpus(async () => {
      await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      // Every country's request carries its own quota, so what the corpus was
      // asked for in total is the cap and never more.
      const askedFor = (calls: readonly unknown[][]): number =>
        calls.reduce(
          (total, call) => total + asTestRaw<{ limit: number }>(call[0]).limit,
          0,
        );

      expect(
        askedFor(
          searchDecisionsHandlerMock.mock.calls.map(([{ body }]) => [
            body as unknown,
          ]),
        ),
      ).toBe(LIMITS.mcpCompatDecisionPageSizeDefault);
      expect(askedFor(searchLegislationHandlerMock.mock.calls)).toBe(
        LIMITS.mcpCompatStatutePageSizeDefault,
      );
    });
  });

  test("every corpus is asked only for what a result shows: no excerpt, no words", async () => {
    await withCorpus(async () => {
      await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      const decisions = searchDecisionsHandlerMock.mock.calls.map(
        ([{ body }]) => asTestRaw<{ projection?: string }>(body).projection,
      );
      const statutes = searchLegislationHandlerMock.mock.calls.map(
        ([body]) => asTestRaw<{ projection?: string }>(body).projection,
      );
      // Both corpora were asked, each for citations only.
      expect(decisions.length).toBeGreaterThan(0);
      expect(statutes.length).toBeGreaterThan(0);
      expect(new Set(decisions)).toEqual(
        new Set([LEGAL_SEARCH_PROJECTION.citation]),
      );
      expect(new Set(statutes)).toEqual(
        new Set([LEGAL_SEARCH_PROJECTION.citation]),
      );
    });
  });
});

describe("compat search reaching the public corpus", () => {
  test("compat search preserves a truncated corpus outcome", async () => {
    await withCorpus(async () => {
      searchDecisionsHandlerMock.mockResolvedValue({
        hits: [],
        nextCursor: null,
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
        pageReach: SEARCH_PAGE_REACH.REACHED,
      });
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "contract" }, context: callContext }),
      });
      expect(payload).toMatchObject({
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
      });
    });
  });

  test.each(
    CORPUS_SCAN_ENDS.flatMap((scan) =>
      (["decisions", "statutes"] as const).map((corpus) => ({
        ...scan,
        corpus,
      })),
    ),
  )(
    "compat search over $corpus reports $name",
    async ({ corpus, end, stopped }) => {
      await withCorpus(async () => {
        const answer = (source: typeof corpus) =>
          source === corpus
            ? { paginationOutcome: end.paginationOutcome, pageReach: end.reach }
            : {
                paginationOutcome: SEARCH_PAGINATION_COMPLETE,
                pageReach: SEARCH_PAGE_REACH.REACHED,
              };
        searchDecisionsHandlerMock.mockResolvedValue({
          hits: [],
          nextCursor: null,
          ...answer("decisions"),
        });
        searchLegislationHandlerMock.mockResolvedValue({
          items: [],
          nextCursor: null,
          ...answer("statutes"),
        });
        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "search",
            )({ args: { query: "contract" }, context: callContext }),
        });
        const outcome = toolSearchOutcome(end.paginationOutcome);
        expect(outcome.type).toBe(stopped ? "truncated" : "complete");
        expect(payload).toMatchObject({ paginationOutcome: outcome });
      });
    },
  );

  test("compat search with nothing to show yet says the search has not finished", async () => {
    await withCorpus(async () => {
      searchDecisionsHandlerMock.mockResolvedValue({
        hits: [],
        nextCursor: "next-window",
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
      });
      searchLegislationHandlerMock.mockResolvedValue({
        items: [],
        nextCursor: null,
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
      });
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "contract" }, context: callContext }),
      });
      expect(payload).toMatchObject({
        results: [],
        nextCursor: expect.any(String),
        paginationOutcome: toolSearchOutcome(
          SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        ),
      });
    });
  });

  test("compat search keeps an empty read's stop beside statutes that filled the page", async () => {
    await withCorpus(async () => {
      searchDecisionsHandlerMock.mockResolvedValue({
        hits: [],
        nextCursor: "next-window",
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
      });
      searchLegislationHandlerMock.mockResolvedValue({
        items: [statuteHit],
        nextCursor: null,
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
      });
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "contract" }, context: callContext }),
      });
      // The decisions read stopped for want of time: the page holds a
      // statute, and is still not the whole answer.
      expect(payload).toMatchObject({
        results: expect.arrayContaining([
          expect.objectContaining({ title: statuteHit.title }),
        ]),
        nextCursor: expect.any(String),
        paginationOutcome: toolSearchOutcome(
          SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        ),
      });
    });
  });

  test.each([
    SEARCH_PAGINATION_COMPLETE,
    SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  ])(
    "unread partial matches beside statutes that ended as %j still ask for another call",
    async (statuteEnd) => {
      await withCorpus(async () => {
        searchDecisionsHandlerMock.mockResolvedValue({
          hits: [],
          nextCursor: null,
          paginationOutcome: SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
          pageReach: SEARCH_PAGE_REACH.REACHED,
        });
        searchLegislationHandlerMock.mockResolvedValue({
          items: [],
          nextCursor: null,
          paginationOutcome: statuteEnd,
          pageReach: SEARCH_PAGE_REACH.REACHED,
        });
        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "search",
            )({ args: { query: "contract" }, context: callContext }),
        });
        // The reason a page stopped on a budget of the moment, and a cursor
        // that runs the first page again.
        expect(payload).toMatchObject({
          paginationOutcome: SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
          nextCursor: expect.any(String),
        });
      });
    },
  );

  test("one search writes one call record naming the country that held it", async () => {
    const recording = installRecordingLogger();
    const slowCountry = PUBLIC_CASE_LAW_COUNTRIES.at(-1);
    let nowMs = 1000;
    const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
    try {
      await withCorpus(async () => {
        // One country's search writes its phrasing record, as the real one
        // does; the others answer without one.
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body }: { body: unknown }) => {
            const { country } = asTestRaw<{ country: string }>(body);
            if (country === slowCountry) {
              await Result.tryPromise({
                try: async () =>
                  await runTracedCaseLawSearch({
                    country,
                    observer: "unobserved",
                    run: async () => {
                      throw new Error("stopped");
                    },
                  }),
                catch: (cause) => cause,
              });
              // The others settle before the next macrotask, so only this
              // country's search spans the clock's one step.
              await new Promise<void>((resolve) => {
                setImmediate(resolve);
              });
              nowMs += 50;
            }
            return {
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
              pageReach: SEARCH_PAGE_REACH.REACHED,
              hits: country === decisionHit.country ? [decisionHit] : [],
              nextCursor: null,
            };
          },
        );
        await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "search",
            )({ args: { query: "promlčení" }, context: callContext }),
        });
      });
    } finally {
      clock.mockRestore();
      recording.restore();
    }

    const asked = searchDecisionsHandlerMock.mock.calls.map(
      ([options]) =>
        asTestRaw<{ body: { country: string } }>(options).body.country,
    );
    const calls = recording.records.filter(
      ({ message }) => message === "case_law.search_call.completed",
    );
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.attributes).toMatchObject({
      surface: "mcp",
      kind: "countries",
      outcome: "hit",
      phrasingRecords: 1,
      slowestCountry: slowCountry,
      slowestPhrasingMs: 50,
      slowestPhrasingIndex: asked.indexOf(slowCountry ?? ""),
      statuteJurisdictions: PUBLIC_LEGISLATION_COUNTRIES.length,
    });
    expect(JSON.stringify(calls)).not.toContain("promlčení");
  });

  test("the default surface returns matter hits, then decisions, then statutes", async () => {
    await withCorpus(async () => {
      searchProviderSearchMock.mockResolvedValue({
        hits: [
          { entityId: ENTITY_ID, workspaceId: WORKSPACE_ID, title: "SPA" },
        ],
        nextCursor: null,
      });

      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      expect(payload.results?.map(({ id }) => id)).toEqual([
        ENTITY_ID,
        `decision:${DECISION_ID}`,
        `statute:${STATUTE_ELI}`,
      ]);
      expect(payload.results?.at(1)).toEqual({
        id: `decision:${DECISION_ID}`,
        // The heading a `fetch` on this id answers with, minted once.
        title: "Nejvyšší soud 29 Cdo 1234/2020",
        reference: {
          caseNumber: decisionHit.caseNumber,
          caseNumberType: decisionHit.caseNumberType,
        },
        url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/29-cdo-1234-2020`,
        source_url: "https://example.test/decision",
      });
      // A statute the corpus holds no slug for is addressed by the id form,
      // the same address the web routes it by.
      expect(payload.results?.at(2)?.url).toBe(
        `${APP_BASE_URL}/law/cze/statutes/89-2012-sb--AAAAAAAAQACAAAAAAA8AAQ`,
      );
    });
  });

  test("a decision hit stands as the version its organization reads first", async () => {
    const ENGLISH_ID = "019dce0c-e98c-7000-a129-07b2b5486973";
    const version = (id: string, language: string) => ({
      caseNumber: decisionHit.caseNumber,
      caseNumberType: "case-number" as const,
      country: decisionHit.country,
      court: decisionHit.court,
      decisionDate: "2020-06-01",
      id,
      language,
      slug: `${decisionHit.slug}-${language}`,
    });
    const multilingualHit = {
      ...decisionHit,
      languageAlternates: [
        version(DECISION_ID, "cs"),
        version(ENGLISH_ID, "en"),
      ],
    };
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body }: { body: unknown }) =>
        await Promise.resolve({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          hits:
            asTestRaw<{ country: string }>(body).country === decisionHit.country
              ? [multilingualHit]
              : [],
          nextCursor: null,
        }),
    );
    const decisionIdFor = async (context: ReturnType<typeof createContext>) => {
      const payload = await run({
        context,
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });
      return payload.results?.find(({ id }) => id.startsWith("decision:"))?.id;
    };
    await withCorpus(async () => {
      // No practice jurisdictions: English, where the decision has it.
      expect(await decisionIdFor(createContext())).toBe(
        `decision:${ENGLISH_ID}`,
      );
      // A Czech practice reads the Czech version first.
      expect(
        await decisionIdFor(
          createContext({
            practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
          }),
        ),
      ).toBe(`decision:${DECISION_ID}`);
    });
  });

  test("with the corpus gate closed, search is matter knowledge alone", async () => {
    await withPublicLaw(
      { featurePublicLaw: false, localDevOpen: false },
      async () => {
        searchProviderSearchMock.mockResolvedValue({
          hits: [
            { entityId: ENTITY_ID, workspaceId: WORKSPACE_ID, title: "SPA" },
          ],
          nextCursor: "provider-cursor",
        });

        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "search",
            )({ args: { query: "promlčení" }, context: callContext }),
        });

        expect(payload.results).toEqual([
          {
            id: ENTITY_ID,
            title: "SPA",
            url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=${ENTITY_ID}&field=field_1`,
          },
        ]);
        // The provider's own cursor, verbatim: with no corpus to merge, nothing
        // wraps it.
        expect(payload.nextCursor).toBe("provider-cursor");
        expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
        expect(searchLegislationHandlerMock).not.toHaveBeenCalled();
      },
    );
  });

  test("the organization's practice jurisdictions rank the corpus countries", async () => {
    // The column stores alpha-2 and the corpus keys on alpha-3: the ranking
    // reads the converted code, so the practised country leads.
    const last = PUBLIC_CASE_LAW_COUNTRIES.at(-1);
    const lastAlpha2 = last === undefined ? undefined : alpha2Of(last);
    if (last === undefined || lastAlpha2 === undefined) {
      throw new Error("the corpus admits no case-law country");
    }
    const { countries } = await resolveCompatCorpusScope(
      createContext({
        practiceJurisdictions: [{ countryCode: lastAlpha2, isPrimary: true }],
      }),
    );
    expect(countries.caseLaw.first.at(0)).toBe(last);
  });

  for (const surface of [
    {
      mode: "default",
      search: async (callContext: AuthorizedMcpRequestContext) =>
        await mcpToolHandler(
          COMPAT_TOOL_SET,
          "search",
        )({
          args: { query: "promlčení" },
          context: callContext,
        }),
      // The default surface also searches matters: the empty stub.
      searchProvider: undefined,
    },
    {
      mode: "law",
      search: async (callContext: AuthorizedMcpRequestContext) =>
        await mcpToolHandler(
          LAW_COMPAT_TOOL_SET,
          "search",
        )({
          args: { query: "promlčení" },
          context: callContext,
        }),
      searchProvider: forbiddenSearchProvider,
    },
  ] as const) {
    test(`an organization practising only outside the corpus still searches all of it (${surface.mode})`, async () => {
      await withCorpus(async () => {
        const payload = await run({
          context: createContext({
            practiceJurisdictions: [{ countryCode: "JP", isPrimary: true }],
            ...(surface.searchProvider === undefined
              ? {}
              : { searchProvider: surface.searchProvider }),
          }),
          mode: surface.mode,
          call: surface.search,
        });

        expect(payload.results?.map(({ id }) => id)).toEqual([
          `decision:${DECISION_ID}`,
          `statute:${STATUTE_ELI}`,
        ]);
        expect(
          searchDecisionsHandlerMock.mock.calls.map(
            ([{ body }]) => asTestRaw<{ country: string }>(body).country,
          ),
        ).toEqual([...PUBLIC_CASE_LAW_COUNTRIES]);
        expect(
          searchLegislationHandlerMock.mock.calls.map(
            ([input]) =>
              asTestRaw<{ jurisdiction: string }>(input).jurisdiction,
          ),
        ).toEqual([...PUBLIC_LEGISLATION_COUNTRIES]);
      });
    });
  }

  test("the tiers hold the admitted countries, each once, whatever the practice jurisdictions", async () => {
    const alpha2 = fc.constantFrom(
      "CZ",
      "SK",
      "PL",
      "DE",
      "AT",
      "JP",
      "US",
      "cz",
      "XX",
      "",
    );
    // Recomputed from the stored codes, not from the tiering: a country leads
    // when it is practised (or is the EU beside a practised one), and with no
    // admitted country practised every one is asked at once.
    const expectTiers = (
      tiers: { first: readonly string[]; rest: readonly string[] },
      admitted: readonly string[],
      practised: ReadonlySet<string>,
    ) => {
      expect([...tiers.first, ...tiers.rest].toSorted()).toEqual(
        [...admitted].toSorted(),
      );
      const anyPractised = admitted.some((country) => practised.has(country));
      for (const country of admitted) {
        const leads =
          !anyPractised || practised.has(country) || country === "EU";
        expect(tiers.first.includes(country)).toBe(leads);
      }
    };
    await assertProperty(
      "the tiers hold the admitted countries, each once, whatever the practice jurisdictions",
      fc.property(
        fc.option(
          fc.array(
            fc.record({ countryCode: alpha2, isPrimary: fc.boolean() }),
            { maxLength: 6 },
          ),
          { nil: null },
        ),
        async (practiceJurisdictions) => {
          const { countries } = await resolveCompatCorpusScope(
            createContext({ practiceJurisdictions }),
          );
          const practised = new Set(
            (practiceJurisdictions ?? []).flatMap(({ countryCode }) => {
              const normalized = normalizeCountry(countryCode, {
                spelling: "alpha-3",
              });
              return normalized.ok ? [normalized.value.alpha3] : [];
            }),
          );
          expectTiers(countries.caseLaw, PUBLIC_CASE_LAW_COUNTRIES, practised);
          expectTiers(
            countries.legislation,
            PUBLIC_LEGISLATION_COUNTRIES,
            practised,
          );
        },
      ),
      {},
    );
  });

  /**
   * Every country answers a full quota, so no tier is ever thin. A country
   * whose full page is its last answers with no cursor.
   */
  const answerFullQuotas = (nextCursor: string | null = "more") => {
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body }: { body: unknown }) =>
        await Promise.resolve({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          hits: Array.from(
            { length: asTestRaw<{ limit: number }>(body).limit },
            () => decisionHit,
          ),
          nextCursor,
        }),
    );
    searchLegislationHandlerMock.mockImplementation(
      async (input: unknown) =>
        await Promise.resolve({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          items: Array.from(
            { length: asTestRaw<{ limit: number }>(input).limit },
            () => statuteHit,
          ),
          nextCursor,
        }),
    );
  };
  const decisionCountriesAsked = () =>
    searchDecisionsHandlerMock.mock.calls.map(
      ([{ body }]) => asTestRaw<{ country: string }>(body).country,
    );
  const statuteCountriesAsked = () =>
    searchLegislationHandlerMock.mock.calls.map(
      ([input]) => asTestRaw<{ jurisdiction: string }>(input).jurisdiction,
    );
  const czechPractice = [{ countryCode: "CZ", isPrimary: true }];
  const caseLawRestForCzechia = PUBLIC_CASE_LAW_COUNTRIES.filter(
    (country) => country !== "CZE" && country !== "EU",
  );
  const legislationRestForCzechia = PUBLIC_LEGISLATION_COUNTRIES.filter(
    (country) => country !== "CZE",
  );

  test("a practised organization asks its countries and the EU, and names the rest", async () => {
    await withCorpus(async () => {
      answerFullQuotas();
      const payload = await run({
        context: createContext({ practiceJurisdictions: czechPractice }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      expect(decisionCountriesAsked().toSorted()).toEqual(["CZE", "EU"]);
      expect(statuteCountriesAsked()).toEqual(["CZE"]);
      expect(payload.jurisdictionsNotSearched).toEqual({
        caseLaw: caseLawRestForCzechia,
        legislation: legislationRestForCzechia,
        hint: expect.stringContaining("search_case_law or search_legislation"),
      });
      expect(payload.nextCursor).toEqual(expect.any(String));
    });
  });

  test("a thin first tier widens to the rest on the same page", async () => {
    await withCorpus(async () => {
      // The default corpus answers one decision and one statute in Czechia
      // and nothing elsewhere: both tiers come back with room for the rest.
      const payload = await run({
        context: createContext({ practiceJurisdictions: czechPractice }),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      expect(decisionCountriesAsked().toSorted()).toEqual(
        [...PUBLIC_CASE_LAW_COUNTRIES].toSorted(),
      );
      expect(statuteCountriesAsked().toSorted()).toEqual(
        [...PUBLIC_LEGISLATION_COUNTRIES].toSorted(),
      );
      expect(payload.jurisdictionsNotSearched).toBeUndefined();
      // The widened round asks only for the room the first left.
      const decisionLimits = searchDecisionsHandlerMock.mock.calls.map(
        ([{ body }]) => asTestRaw<{ limit: number }>(body).limit,
      );
      expect(decisionLimits.reduce((total, limit) => total + limit, 0)).toBe(
        2 * LIMITS.mcpCompatDecisionPageSizeDefault - 1,
      );
      expect(payload.results?.map(({ id }) => id)).toEqual([
        `decision:${DECISION_ID}`,
        `statute:${STATUTE_ELI}`,
      ]);
    });
  });

  test("a first tier that has ended asks the rest on the next page", async () => {
    await withCorpus(async () => {
      answerFullQuotas();
      const cursor = encodeCompatSearchCursor({
        matter: null,
        corpus: {
          decisions: { CZE: null, EU: null },
          statutes: { CZE: null },
        },
      });
      const payload = await run({
        context: createContext({ practiceJurisdictions: czechPractice }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení", cursor }, context: callContext }),
      });

      expect(decisionCountriesAsked().toSorted()).toEqual(
        caseLawRestForCzechia.toSorted(),
      );
      expect(statuteCountriesAsked()).toEqual(legislationRestForCzechia);
      expect(payload.jurisdictionsNotSearched).toBeUndefined();
    });
  });

  test("a first tier that ends on a full page still offers the rest a page", async () => {
    await withCorpus(async () => {
      answerFullQuotas(null);
      const payload = await run({
        context: createContext({ practiceJurisdictions: czechPractice }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      // Every asked country has ended, yet the rest was never asked: the
      // cursor stays, and its page asks them.
      expect(decisionCountriesAsked().toSorted()).toEqual(["CZE", "EU"]);
      expect(payload.jurisdictionsNotSearched?.caseLaw).toEqual(
        caseLawRestForCzechia,
      );
      expect(payload.nextCursor).toEqual(expect.any(String));
    });
  });

  test("a widened page numbers each country by its admitted position", async () => {
    const recording = installRecordingLogger();
    const [slowCountry] = caseLawRestForCzechia;
    if (slowCountry === undefined) {
      throw new Error(
        "the corpus admits no case-law country beyond CZE and EU",
      );
    }
    let nowMs = 1000;
    const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
    try {
      await withCorpus(async () => {
        // The first tier answers thin, so the rest runs as a second round in
        // the same call; only the slow country writes a phrasing record.
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body }: { body: unknown }) => {
            const { country } = asTestRaw<{ country: string }>(body);
            if (country === slowCountry) {
              await Result.tryPromise({
                try: async () =>
                  await runTracedCaseLawSearch({
                    country,
                    observer: "unobserved",
                    run: async () => {
                      throw new Error("stopped");
                    },
                  }),
                catch: (cause) => cause,
              });
              await new Promise<void>((resolve) => {
                setImmediate(resolve);
              });
              nowMs += 50;
            }
            return {
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
              pageReach: SEARCH_PAGE_REACH.REACHED,
              hits: country === decisionHit.country ? [decisionHit] : [],
              nextCursor: null,
            };
          },
        );
        await run({
          context: createContext({ practiceJurisdictions: czechPractice }),
          mode: "law",
          call: async (callContext) =>
            await mcpToolHandler(
              LAW_COMPAT_TOOL_SET,
              "search",
            )({ args: { query: "promlčení" }, context: callContext }),
        });
      });
    } finally {
      clock.mockRestore();
      recording.restore();
    }

    const calls = recording.records.filter(
      ({ message }) => message === "case_law.search_call.completed",
    );
    expect(calls).toHaveLength(1);
    expect(calls.at(0)?.attributes).toMatchObject({
      slowestCountry: slowCountry,
      slowestPhrasingIndex: PUBLIC_CASE_LAW_COUNTRIES.indexOf(slowCountry),
    });
  });

  test("a country an earlier page widened to is asked on every later page", async () => {
    await withCorpus(async () => {
      answerFullQuotas();
      const [widened] = caseLawRestForCzechia;
      if (widened === undefined) {
        throw new Error(
          "the corpus admits no case-law country beyond CZE and EU",
        );
      }
      const cursor = encodeCompatSearchCursor({
        matter: null,
        corpus: {
          decisions: { CZE: "c", EU: "e", [widened]: "w" },
          statutes: { CZE: "s" },
        },
      });
      const payload = await run({
        context: createContext({ practiceJurisdictions: czechPractice }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení", cursor }, context: callContext }),
      });

      expect(decisionCountriesAsked().toSorted()).toEqual(
        ["CZE", "EU", widened].toSorted(),
      );
      expect(payload.jurisdictionsNotSearched?.caseLaw).toEqual(
        caseLawRestForCzechia.filter((country) => country !== widened),
      );
    });
  });

  test("a cursor minted while a country was not asked starts that country at its first page", async () => {
    await withCorpus(async () => {
      // What the default surface issued for an organization whose practice
      // jurisdictions excluded every corpus country: the matter position and
      // no corpus keys at all.
      const cursor = encodeCompatSearchCursor({
        matter: "matter-2",
        corpus: { decisions: {}, statutes: {} },
      });

      const payload = await run({
        context: createContext({
          practiceJurisdictions: [{ countryCode: "JP", isPrimary: true }],
        }),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení", cursor }, context: callContext }),
      });

      expect(payload.error).toBeUndefined();
      expect(searchProviderSearchMock.mock.calls.at(-1)?.[0]).toMatchObject({
        cursor: "matter-2",
      });
      // First page: no sub-cursor is passed for a country the cursor never
      // named, so nothing is skipped.
      for (const [{ body }] of searchDecisionsHandlerMock.mock.calls) {
        expect(asTestRaw<{ cursor?: string }>(body).cursor).toBeUndefined();
      }
      expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(
        PUBLIC_CASE_LAW_COUNTRIES.length,
      );
      expect(payload.results?.map(({ id }) => id)).toEqual([
        `decision:${DECISION_ID}`,
        `statute:${STATUTE_ELI}`,
      ]);
    });
  });

  test("the merged cursor carries each source's own position and is read back", async () => {
    await withCorpus(async () => {
      searchProviderSearchMock.mockResolvedValue({
        hits: [],
        nextCursor: "matter-2",
      });
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        hits: [],
        nextCursor: "decisions-2",
      });
      searchLegislationHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        items: [],
        nextCursor: null,
      });

      const first = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });
      expect(first.nextCursor).toBeTruthy();

      searchDecisionsHandlerMock.mockClear();
      searchLegislationHandlerMock.mockClear();
      await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({
            args: { query: "promlčení", cursor: first.nextCursor ?? "" },
            context: callContext,
          }),
      });

      expect(searchProviderSearchMock.mock.calls.at(-1)?.[0]).toMatchObject({
        cursor: "matter-2",
      });
      expect(searchDecisionsHandlerMock.mock.calls.at(0)?.[0]).toMatchObject({
        body: { cursor: "decisions-2" },
      });
      // Statutes ended on the first page, so they are not asked again.
      expect(searchLegislationHandlerMock).not.toHaveBeenCalled();
    });
  });

  // A stop is either stated by the outcome or left to the page's reach
  // alone; both stop the corpus on the page itself.
  test.each(
    (["decisions", "statutes"] as const).flatMap((stoppedCorpus) =>
      [SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET, SEARCH_PAGINATION_COMPLETE].map(
        (stopOutcome) => ({ stoppedCorpus, stopOutcome }),
      ),
    ),
  )(
    "$stoppedCorpus a budget stopped ($stopOutcome.type) keep this and the next page truncated and are not asked again",
    async ({ stoppedCorpus, stopOutcome }) => {
      await withCorpus(async () => {
        const answer = (corpus: typeof stoppedCorpus, cursor: unknown) =>
          corpus === stoppedCorpus
            ? {
                nextCursor: null,
                paginationOutcome: stopOutcome,
                pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
              }
            : {
                // The other corpus ends on its second page.
                nextCursor: cursor === undefined ? `${corpus}-2` : null,
                paginationOutcome: SEARCH_PAGINATION_COMPLETE,
                pageReach: SEARCH_PAGE_REACH.REACHED,
              };
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body }: { body: { cursor?: string | undefined } }) => ({
            hits: [],
            ...answer("decisions", body.cursor),
          }),
        );
        searchLegislationHandlerMock.mockImplementation(
          async ({ cursor }: { cursor?: string | undefined }) => ({
            items: [],
            ...answer("statutes", cursor),
          }),
        );
        const search = async (cursor?: string) =>
          await run({
            context: createContext(),
            call: async (callContext) =>
              await mcpToolHandler(
                COMPAT_TOOL_SET,
                "search",
              )({
                args: {
                  query: "promlčení",
                  ...(cursor === undefined ? {} : { cursor }),
                },
                context: callContext,
              }),
          });
        const stopped = toolSearchOutcome(
          SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
        );

        const first = await search();
        expect(first).toMatchObject({ paginationOutcome: stopped });

        const stoppedMock =
          stoppedCorpus === "decisions"
            ? searchDecisionsHandlerMock
            : searchLegislationHandlerMock;
        stoppedMock.mockClear();
        const second = await search(first.nextCursor ?? panic("No cursor"));
        expect(stoppedMock).not.toHaveBeenCalled();
        expect(second).toMatchObject({
          paginationOutcome: stopped,
          nextCursor: null,
        });
      });
    },
  );

  test("an undecodable cursor is a validation_error naming the field", async () => {
    await withCorpus(async () => {
      const payload = await run({
        // Base64 of readable text: in the class this surface issues, so the
        // decoder is what refuses it rather than the made-up-cursor rule.
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({
            args: { query: "promlčení", cursor: "bm90LWEtY3Vyc29y" },
            context: callContext,
          }),
      });

      expect(payload.error?.code).toBe("validation_error");
      expect(payload.error?.issues?.at(0)?.path).toBe("cursor");
    });
  });
});

describe("compat matter reads when the workspace check fails", () => {
  test("compat search answers with the internal failure envelope", async () => {
    await withCorpus(async () => {
      searchProviderSearchMock.mockResolvedValue({
        hits: [
          { entityId: ENTITY_ID, workspaceId: WORKSPACE_ID, title: "SPA" },
        ],
        nextCursor: null,
      });
      const response = await mcpToolHandler(
        COMPAT_TOOL_SET,
        "search",
      )({
        args: { query: "promlčení" },
        context: createContext({ workspaceReadFails: true }),
      });
      expect(response).toMatchObject({
        status: "error",
        error: { code: "internal_error" },
      });
    });
  });

  test("compat fetch answers with the internal failure envelope", async () => {
    const response = await mcpToolHandler(
      COMPAT_TOOL_SET,
      "fetch",
    )({
      args: { id: ENTITY_ID },
      context: createContext({ workspaceReadFails: true }),
    });
    expect(response).toMatchObject({
      status: "error",
      error: { code: "internal_error" },
    });
  });
});

describe("compat matter reads when the content read fails", () => {
  test("compat search answers with the internal failure envelope", async () => {
    await withCorpus(async () => {
      searchProviderSearchMock.mockResolvedValue({
        hits: [
          { entityId: ENTITY_ID, workspaceId: WORKSPACE_ID, title: "SPA" },
        ],
        nextCursor: null,
      });
      const response = await mcpToolHandler(
        COMPAT_TOOL_SET,
        "search",
      )({
        args: { query: "promlčení" },
        context: createContext({ contentReadFails: true }),
      });
      expect(response).toMatchObject({
        status: "error",
        error: { code: "internal_error" },
      });
    });
  });

  test("compat fetch answers with the internal failure envelope", async () => {
    const response = await mcpToolHandler(
      COMPAT_TOOL_SET,
      "fetch",
    )({
      args: { id: ENTITY_ID },
      context: createContext({ contentReadFails: true }),
    });
    expect(response).toMatchObject({
      status: "error",
      error: { code: "internal_error" },
    });
  });
});

describe("compat fetch reaching the public corpus", () => {
  test("a decision answers with its court, docket, text and app url", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `decision:${DECISION_ID}` }, context: callContext }),
      });

      expect(payload.id).toBe(`decision:${DECISION_ID}`);
      expect(payload.title).toBe("Nejvyšší soud 29 Cdo 1234/2020");
      expect(payload.text).toContain("Rozsudek");
      expect(payload.url).toBe(
        `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/29-cdo-1234-2020`,
      );
      expect(payload.source_url).toBe("https://example.test/decision");
      expect(payload.metadata?.kind).toBe("decision");
      expect(payload.metadata?.textState).toBeUndefined();
      // `workspaceId` exists only on the branch that has one.
      expect(payload.metadata?.workspaceId).toBeUndefined();
    });
  });

  // Whether the text is there comes before its licence: a pending or missing
  // text is never withheld, and a pending one is never missing.
  test.each(
    [
      { textState: "pending", adapterKey: "sk-courts" },
      { textState: "unavailable", adapterKey: "cz-ns" },
    ].flatMap((stored) =>
      [true, false].flatMap((allowsDerivedAi) =>
        (["default", "anonymized"] as const).map((mode) => ({
          ...stored,
          allowsDerivedAi,
          mode,
        })),
      ),
    ),
  )(
    "a decision without stored text says it is $textState ($adapterKey, $mode, AI use permitted: $allowsDerivedAi)",
    async ({ textState, adapterKey, allowsDerivedAi, mode }) => {
      await withCorpus(async () => {
        readGatedDecisionMock.mockResolvedValue({
          ...decisionHit,
          id: DECISION_ID,
          citationsFrom: [],
          citationsTo: [],
          citationsNextCursor: null,
          documentAst: null,
          documentPending: true,
          documentReadFailed: false,
          documentUnavailable: false,
          documentUrl: "https://example.test/decision.pdf",
          fulltext: null,
          source: { adapterKey },
          aiUse: { text: allowsDerivedAi, publisherFields: allowsDerivedAi },
          textIncompleteReason: null,
          textWithheldReason: null,
        });

        const payload = await run({
          context: createContext(),
          mode,
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "fetch",
            )({
              args: { id: `decision:${DECISION_ID}` },
              context: callContext,
            }),
        });

        expect(payload.error).toBeUndefined();
        expect(payload.text).toBe("");
        expect(payload.metadata?.textState).toBe(textState);
        expect(payload.source_url).toBe("https://example.test/decision");
      });
    },
  );

  // Total over the reasons: a new one fails to compile until it has an answer.
  const HELD_FETCH_ANSWERS = {
    not_served: { type: "read", textState: "unavailable" },
    redistribution_withheld: { type: "withheld" },
    text_changed: { type: "read", textState: "retry" },
    gate_failed: { type: "read", textState: "retry" },
  } as const satisfies Record<
    DecisionTextIncompleteReason,
    { type: "withheld" } | { type: "read"; textState: string }
  >;

  test.each(DECISION_TEXT_INCOMPLETE_REASONS)(
    "a decision the completion check held back for %s answers that reason, not the body state",
    async (reason) => {
      await withCorpus(async () => {
        readGatedDecisionMock.mockResolvedValue({
          ...decisionHit,
          id: DECISION_ID,
          citationsFrom: [],
          citationsTo: [],
          citationsNextCursor: null,
          ...heldDecisionReadState(reason),
          source: { adapterKey: "cz-ns" },
        });

        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "fetch",
            )({
              args: { id: `decision:${DECISION_ID}` },
              context: callContext,
            }),
        });

        const answer = HELD_FETCH_ANSWERS[reason];
        switch (answer.type) {
          case "withheld":
            expect(payload.error?.code).toBe("permission_denied");
            break;
          case "read":
            expect(payload.error).toBeUndefined();
            expect(payload.metadata?.textState).toBe(answer.textState);
            break;
          default:
            answer satisfies never;
        }
      });
    },
  );

  test.each(LEGISLATION_DOCUMENT_STATUSES)(
    "a dated statute wording carries the document status %s beside its wording check",
    async (status) => {
      await withCorpus(async () => {
        readPublicLegislationHandlerMock.mockResolvedValue({
          ...statuteHit,
          status,
          wordingCheck: "dated_wording",
          id: statuteHit.documentId,
          documentAst: null,
          fulltext: "§ 1",
          allowsDerivedAi: true,
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
        });
        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "fetch",
            )({ args: { id: `statute:${STATUTE_ELI}` }, context: callContext }),
        });
        expect(payload.metadata).toMatchObject({
          kind: "statute",
          documentStatus: status,
          wordingCheck: "dated_wording",
        });
      });
    },
  );

  test("a statute answers with its name and current text", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `statute:${STATUTE_ELI}` }, context: callContext }),
      });

      expect(payload.source_url).toBe(statuteHit.sourceUrl);
      expect(payload.title).toBe("Občanský zákoník");
      expect(payload.metadata?.kind).toBe("statute");
      expect(payload.metadata).toMatchObject({ wordingCheck: "dated_wording" });
      expect(payload.url).toBe(
        `${APP_BASE_URL}/law/cze/statutes/89-2012-obcansky-zakonik`,
      );
    });
  });

  test("a corpus id refuses with feature_disabled while the gate is closed", async () => {
    await withPublicLaw(
      { featurePublicLaw: false, localDevOpen: false },
      async () => {
        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "fetch",
            )({
              args: { id: `decision:${DECISION_ID}` },
              context: callContext,
            }),
        });

        expect(payload.error?.code).toBe("feature_disabled");
        expect(payload.error?.hint).toContain("FEATURE_PUBLIC_LAW");
      },
    );
  });

  test("a malformed id is a validation_error whose hint names search", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: "29 Cdo 1234/2020" }, context: callContext }),
      });

      expect(payload.error?.code).toBe("validation_error");
      expect(payload.error?.issues?.at(0)?.path).toBe("id");
      expect(payload.error?.hint).toContain("search");
    });
  });

  test("a wording the licence withholds refuses rather than answering empty", async () => {
    await withCorpus(async () => {
      readGatedDecisionMock.mockResolvedValue({
        ...decisionHit,
        id: DECISION_ID,
        citationsFrom: [],
        citationsTo: [],
        citationsNextCursor: null,
        documentAst: null,
        fulltext: "Rozsudek",
        aiUse: { text: false, publisherFields: false },
        textIncompleteReason: null,
        textWithheldReason: "source_licence",
      });

      const payload = await run({
        context: createContext(),
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `decision:${DECISION_ID}` }, context: callContext }),
      });

      expect(payload.error?.code).toBe("permission_denied");
      expect(payload.error?.hint).toContain("/law/cze/cases/");
    });
  });
});

describe("a wording that is not there", () => {
  test.each([
    [`statute:${STATUTE_ELI}`, true],
    [`statute:${STATUTE_ELI}`, false],
  ])(
    "%s is unavailable, not withheld (AI use permitted: %p)",
    async (id, allowsDerivedAi) => {
      await withCorpus(async () => {
        const statute = await readPublicLegislationHandlerMock();
        readPublicLegislationHandlerMock.mockResolvedValue({
          ...statute,
          documentAst: null,
          fulltext: null,
          allowsDerivedAi,
        });

        const payload = await run({
          context: createContext(),
          call: async (callContext) =>
            await mcpToolHandler(
              COMPAT_TOOL_SET,
              "fetch",
            )({ args: { id }, context: callContext }),
        });

        expect(payload.error?.code).toBe("not_found");
      });
    },
  );
});

describe("the law audience reaches no matter data", () => {
  test("its search never asks the knowledge provider and runs no matter query", async () => {
    await withCorpus(async () => {
      const context = createContext({
        searchProvider: forbiddenSearchProvider,
      });

      const payload = await run({
        context,
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "search",
          )({
            args: { query: "promlčení" },
            context: callContext,
          }),
      });

      expect(payload.results?.map(({ id }) => id)).toEqual([
        `decision:${DECISION_ID}`,
        `statute:${STATUTE_ELI}`,
      ]);
      // The only query the audience may run is the organization's own
      // jurisdiction settings; nothing reads extractedContent.
      expect(searchProviderSearchMock).not.toHaveBeenCalled();
    });
  });

  test("its fetch refuses a bare document uuid at the schema", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext({ searchProvider: forbiddenSearchProvider }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: ENTITY_ID }, context: callContext }),
      });

      expect(payload.error?.code).toBe("validation_error");
      expect(payload.error?.issues?.at(0)?.path).toBe("id");
      expect(searchProviderSearchMock).not.toHaveBeenCalled();
    });
  });

  test("fetch exports a marked edition even when the stored fulltext is unmarked", async () => {
    await withCorpus(async () => {
      const texts = ["The order stands.", "Rehearing was denied."];
      const blocks = texts.map((plainText, index) => ({
        type: "paragraph" as const,
        id: `row-${index}`,
        anchorId: `p-${index}`,
        plainText,
        inlines: [{ type: "text" as const, text: plainText }],
      }));
      readGatedDecisionMock.mockResolvedValue({
        ...decisionHit,
        id: DECISION_ID,
        citationsFrom: [],
        citationsTo: [],
        citationsNextCursor: null,
        fulltext: texts.join("\n\n"),
        aiUse: { text: true, publisherFields: true },
        textIncompleteReason: null,
        textWithheldReason: null,
        documentAst: {
          version: 1,
          source: {
            system: "courtlistener",
            documentId: "14",
            webUrl: "",
            printUrl: "",
          },
          metadata: {
            caseNumber: null,
            ecli: null,
            court: null,
            decisionDate: null,
            decisionType: null,
            keywords: [],
            statutes: [],
          },
          blocks: blocks.slice(0, 1),
          furtherEditions: [{ sourceRowId: "19", blocks: blocks.slice(1) }],
        },
      });
      const payload = await run({
        context: createContext({ searchProvider: forbiddenSearchProvider }),
        mode: "law",
        call: async (context) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `decision:${DECISION_ID}` }, context }),
      });
      expect(payload.text).toBe(
        texts.join("\n\n[Further text of this decision from the source]\n\n"),
      );
    });
  });

  test("its fetch reads a decision without touching matter content", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext({ searchProvider: forbiddenSearchProvider }),
        mode: "law",
        call: async (callContext) =>
          await mcpToolHandler(
            LAW_COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `decision:${DECISION_ID}` }, context: callContext }),
      });

      expect(payload.metadata?.kind).toBe("decision");
      expect(payload.metadata?.workspaceId).toBeUndefined();
      expect(searchProviderSearchMock).not.toHaveBeenCalled();
    });
  });
});

describe("the anonymized audience", () => {
  test("anonymizes matter titles and leaves corpus hits as written", async () => {
    await withCorpus(async () => {
      searchProviderSearchMock.mockResolvedValue({
        hits: [
          {
            entityId: ENTITY_ID,
            workspaceId: WORKSPACE_ID,
            title: "John Smith SPA",
          },
        ],
        nextCursor: null,
      });

      const payload = await run({
        context: createContext(),
        mode: "anonymized",
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "search",
          )({ args: { query: "promlčení" }, context: callContext }),
      });

      expect(payload.results?.at(0)?.title).toBe("[REDACTED]");
      // Published law carries no tenant attribution to redact, so the court
      // and docket a citation needs survive.
      expect(payload.results?.at(1)?.title).toBe(
        "Nejvyšší soud 29 Cdo 1234/2020",
      );
      expect(payload.results?.at(2)?.title).toBe("Občanský zákoník");
      // Exactly one field was handed to the redactor: the matter title.
      expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
        fields: ["John Smith SPA"],
      });
    });
  });

  test("leaves a fetched decision's text unredacted", async () => {
    await withCorpus(async () => {
      const payload = await run({
        context: createContext(),
        mode: "anonymized",
        call: async (callContext) =>
          await mcpToolHandler(
            COMPAT_TOOL_SET,
            "fetch",
          )({ args: { id: `decision:${DECISION_ID}` }, context: callContext }),
      });

      expect(payload.text).toContain("Rozsudek");
      expect(payload.metadata?.kind).toBe("decision");
      expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
    });
  });
});

test("compat fetch reads a late authority without a plaintext fallback", async () => {
  await withPublicLaw(
    { featurePublicLaw: true, localDevOpen: false },
    async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...statuteHit,
        id: statuteHit.documentId,
        documentAst: ecfrAuthority,
        fulltext: null,
        allowsDerivedAi: true,
        versionValidFrom: "2014-01-01",
        versionValidTo: null,
      });
      expect(
        await readCompatStatute({ context: createContext(), eli: STATUTE_ELI }),
      ).toMatchObject({
        type: "read",
        text: expect.stringContaining("15 U.S.C. 78j"),
      });
    },
  );
});

test("compat statute read answers unavailable when neither structure nor text could be read", async () => {
  await withPublicLaw(
    { featurePublicLaw: true, localDevOpen: false },
    async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...statuteHit,
        id: statuteHit.documentId,
        documentAst: null,
        fulltext: null,
        allowsDerivedAi: true,
        versionValidFrom: "2014-01-01",
        versionValidTo: null,
      });
      expect(
        await readCompatStatute({ context: createContext(), eli: STATUTE_ELI }),
      ).toMatchObject({
        type: "not_found",
        legalAnswer: { reason: "document_unavailable" },
      });
    },
  );
});

test("compat statute read never fabricates an empty citation when no deployment or publisher URL exists", async () => {
  await withPublicLaw(
    { featurePublicLaw: false, localDevOpen: false },
    async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...statuteHit,
        sourceUrl: null,
        id: statuteHit.documentId,
        documentAst: null,
        fulltext: "§ 1",
        allowsDerivedAi: true,
        versionValidFrom: "2014-01-01",
        versionValidTo: null,
      });
      expect(
        await readCompatStatute({ context: createContext(), eli: STATUTE_ELI }),
      ).toEqual({
        type: "not_found",
        legalAnswer: {
          reason: "document_unavailable",
          basis: {
            read: "document",
            scope: STATUTE_ELI,
            sourceDocument: "00000000-0000-4000-8000-0000000f0001",
            asOf: "2020-01-01",
            completeness: "unchecked",
          },
        },
      });
    },
  );
});
