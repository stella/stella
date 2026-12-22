import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  countedSearchTotal,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { PracticeJurisdiction } from "@/api/db/schema";
import { env } from "@/api/env";
import type { searchDecisionsHandler } from "@/api/handlers/case-law/decisions/search";
import * as practiceJurisdictionsOwner from "@/api/handlers/organization-settings/practice-jurisdictions";
import updatePracticeJurisdictions from "@/api/handlers/organization-settings/practice-jurisdictions/update";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import type { LegalSearchDefaultProjection } from "@/api/lib/legal-search/search-projection";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { modelViewOf } from "@/api/tests/helpers/mcp-model-view";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { SearchHandlerFixture } from "@/api/tests/helpers/search-handler-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

beforeEach(() => {
  readOverviewHandlerMock.mockReset();
  readWorkspaceContactsHandlerMock.mockReset();
  readWorkspaceHandlerMock.mockReset();
});

const searchDecisionsHandlerMock =
  mock<
    SearchHandlerFixture<
      typeof searchDecisionsHandler<LegalSearchDefaultProjection>
    >
  >();
const readDecisionHandlerMock = mock();
const readWorkspaceHandlerMock = mock();
const readOverviewHandlerMock = mock();
const readWorkspaceContactsHandlerMock = mock();
const APP_BASE_URL = env.FRONTEND_URL.replace(/\/$/u, "");

const { getMcpToolDefinition, handleMcpToolCall, listMcpTools } =
  await import("@/api/mcp/tools");

type MattersRow = {
  createdAt: Date;
  id: string;
  lastActivityAt: Date;
  name: string;
  reference: string | null;
  status: string;
};

type SelectChain = {
  select: () => SelectChain;
  from: () => SelectChain;
  innerJoin: () => SelectChain;
  where: () => SelectChain;
  orderBy: () => SelectChain;
  limit: () => Promise<MattersRow[]>;
};

type ScopedDbOptions = {
  update?: ReturnType<typeof mock>;
  insert?: ReturnType<typeof mock>;
  matters?: MattersRow[];
  practiceJurisdictions?: { countryCode: string; isPrimary: boolean }[] | null;
};

const createRecordAuditEventMock = () =>
  mock<AuditRecorder>(async () => undefined);

const createScopedDb =
  ({
    update = mock(() => ({ set: () => ({ where: async () => undefined }) })),
    insert = mock(() => ({
      values: () => ({
        onConflictDoUpdate: async () => undefined,
      }),
    })),
    matters = [],
    practiceJurisdictions = [],
  }: ScopedDbOptions = {}): AuthorizedMcpRequestContext["scopedDb"] =>
  async (callback) => {
    // list_matters now uses the core query builder; the chain ignores its
    // column/where/order arguments and resolves to the seeded matters.
    const builder: SelectChain = {
      select: () => builder,
      from: () => builder,
      // The gateway connector load joins two tables; model the step so its
      // read resolves to the (empty by default) seed instead of erroring.
      innerJoin: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: async () => matters,
    };
    return await callback(
      transactionDouble({
        ...builder,
        update,
        insert,
        query: {
          organizationSettings: {
            findFirst: async () =>
              practiceJurisdictions === null ? null : { practiceJurisdictions },
          },
          workspaces: {
            findMany: async () => matters,
          },
        },
      }),
    );
  };

const createContext = ({
  memberRole = "owner",
  recordAuditEvent = createRecordAuditEventMock(),
  scopedDb = createScopedDb(),
}: {
  memberRole?: AuthorizedMcpRequestContext["memberRole"];
  recordAuditEvent?: AuditRecorder;
  scopedDb?: AuthorizedMcpRequestContext["scopedDb"];
} = {}): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">("ws_1")],
    accessibleWorkspaceIdSet: new Set(["ws_1"]),
    accessibleWorkspaceStatusById: new Map([["ws_1", "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole,
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent,
    testDependencies: {
      searchDecisionsHandler: asTestRaw<typeof searchDecisionsHandler>(
        searchDecisionsHandlerMock,
      ),
      readGatedDecisionWithDocument: readDecisionHandlerMock,
      readWorkspaceHandler: readWorkspaceHandlerMock,
      readOverviewHandler: readOverviewHandlerMock,
      readWorkspaceContactsHandler: readWorkspaceContactsHandlerMock,
    },
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });

const parseToolPayload = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
) => {
  const item = result.content.at(0);
  expect(item?.type).toBe("text");
  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }
  return JSON.parse(item.text) as unknown;
};

/** The onboarding step, read from the result the model sees. */
const onboardingNextStepOf = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): unknown => modelViewOf(result)["nextStep"];

describe("set_practice_jurisdictions MCP tool", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    searchDecisionsHandlerMock.mockReset();
    readDecisionHandlerMock.mockReset();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("requires the stella:onboarding scope", async () => {
    const definition = await getMcpToolDefinition(
      "set_practice_jurisdictions",
      createContext(),
    );

    expect(definition?.scope).toBe("stella:onboarding");
  });

  test("is not exposed in anonymized mode", async () => {
    expect(
      (await listMcpTools(createContext(), "anonymized")).map(
        (tool) => tool.name,
      ),
    ).not.toContain("set_practice_jurisdictions");
  });

  test("is exposed in default mode", async () => {
    expect(
      (await listMcpTools(createContext())).map((tool) => tool.name),
    ).toContain("set_practice_jurisdictions");
  });

  test("upserts practice jurisdictions on the happy path", async () => {
    const insertMock = mock(() => ({
      values: () => ({
        onConflictDoUpdate: async () => undefined,
      }),
    }));
    const usageMark = mock(async () => undefined);
    const updateMock = mock(() => ({ set: () => ({ where: usageMark }) }));
    const recordAuditEvent = createRecordAuditEventMock();
    const context = createContext({
      recordAuditEvent,
      scopedDb: createScopedDb({
        update: updateMock,
        insert: insertMock,
        practiceJurisdictions: [{ countryCode: "US", isPrimary: true }],
      }),
    });

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [
          { country_code: "CZ", is_primary: true },
          { country_code: "SK", is_primary: false },
        ],
      },
      context,
      toolName: "set_practice_jurisdictions",
    });

    expect(result.isError).toBeUndefined();
    expect(parseToolPayload(result)).toEqual({
      practiceJurisdictions: [
        { countryCode: "CZ", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
      ],
    });
    expect(insertMock).toHaveBeenCalledTimes(1);
    // The primary jurisdiction decides the zone: usage counts are marked due.
    expect(usageMark).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "update",
        changes: {
          practiceJurisdictions: {
            new: [
              { countryCode: "CZ", isPrimary: true },
              { countryCode: "SK", isPrimary: false },
            ],
            old: [{ countryCode: "US", isPrimary: true }],
          },
        },
        resourceId: "org_1",
        resourceType: "organization_settings",
      }),
    );
  });

  test("rejects roles without organization settings permission", async () => {
    const insertMock = mock(() => ({
      values: () => ({
        onConflictDoUpdate: async () => undefined,
      }),
    }));
    const recordAuditEvent = createRecordAuditEventMock();
    const context = createContext({
      memberRole: "member",
      recordAuditEvent,
      scopedDb: createScopedDb({ insert: insertMock }),
    });

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [{ country_code: "CZ", is_primary: true }],
      },
      context,
      toolName: "set_practice_jurisdictions",
    });

    expect(result.isError).toBe(true);
    const item = result.content.at(0);
    expect(item?.type).toBe("text");
    if (item?.type === "text") {
      expect(item.text).toContain("permission_denied");
    }
    expect(insertMock).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test("promotes the first entry to primary when none was flagged", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [
          { country_code: "CZ", is_primary: false },
          { country_code: "SK", is_primary: false },
        ],
      },
      context,
      toolName: "set_practice_jurisdictions",
    });

    expect(parseToolPayload(result)).toEqual({
      practiceJurisdictions: [
        { countryCode: "CZ", isPrimary: true },
        { countryCode: "SK", isPrimary: false },
      ],
    });
  });

  test("saves through the same owner as the settings page and onboarding", async () => {
    const save = spyOn(practiceJurisdictionsOwner, "savePracticeJurisdictions");
    try {
      const requested = [
        { countryCode: "sk", isPrimary: false },
        { countryCode: "CZ", isPrimary: false },
        { countryCode: "SK", isPrimary: false },
      ];
      const expected: PracticeJurisdiction[] = [
        { countryCode: "SK", isPrimary: true },
        { countryCode: "CZ", isPrimary: false },
      ];
      const mcpAudit = createRecordAuditEventMock();
      const mcpResult = await handleMcpToolCall({
        args: {
          // The tool takes country codes in capitals; the settings page
          // accepts them in any case.
          jurisdictions: [
            { country_code: "SK", is_primary: false },
            { country_code: "CZ", is_primary: false },
            { country_code: "SK", is_primary: false },
          ],
        },
        context: createContext({ recordAuditEvent: mcpAudit }),
        toolName: "set_practice_jurisdictions",
      });
      expect(save).toHaveBeenCalledTimes(1);
      const settingsAudit = createRecordAuditEventMock();
      const settingsResult = await updatePracticeJurisdictions.handler(
        createTestHandlerContext<
          Parameters<typeof updatePracticeJurisdictions.handler>[0]
        >({
          audit: settingsAudit,
          body: { practiceJurisdictions: requested },
          safeDb: toSafeDbMock(createScopedDb()),
          scopedDb: NO_DB,
          session: { activeOrganizationId: toSafeId<"organization">("org_1") },
        }),
      );

      // One call from each path: the tool's, then the settings page's.
      expect(save).toHaveBeenCalledTimes(2);
      expect(parseToolPayload(mcpResult)).toEqual({
        practiceJurisdictions: expected,
      });
      expect(settingsResult).toEqual({ practiceJurisdictions: expected });
      for (const audit of [mcpAudit, settingsAudit]) {
        expect(audit).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            changes: {
              practiceJurisdictions: { new: expected, old: [] },
            },
          }),
        );
      }
    } finally {
      save.mockRestore();
    }
  });

  test("rejects more than one primary jurisdiction", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [
          { country_code: "CZ", is_primary: true },
          { country_code: "SK", is_primary: true },
        ],
      },
      context,
      toolName: "set_practice_jurisdictions",
    });

    expect(result.isError).toBe(true);
    const item = result.content.at(0);
    expect(item?.type).toBe("text");
    if (item?.type === "text") {
      expect(item.text).toContain("Only one jurisdiction can be primary");
    }
  });

  test("rejects malformed country codes", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [{ country_code: "ZZZ", is_primary: true }],
      },
      context,
      toolName: uncheckedMcpToolName(
        "set_practice_jurisdictions",
        "sends an unknown country code",
      ),
    });

    expect(result.isError).toBe(true);
  });

  test("rejects camelCase jurisdiction keys", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: {
        jurisdictions: [{ countryCode: "CZ", isPrimary: true }],
      },
      context,
      toolName: uncheckedMcpToolName(
        "set_practice_jurisdictions",
        "sends camelCase keys the schema refuses",
      ),
    });

    expect(result.isError).toBe(true);
    const item = result.content.at(0);
    expect(item?.type).toBe("text");
    if (item?.type === "text") {
      expect(item.text).toContain("jurisdictions.0.country_code");
    }
  });

  test("rejects empty jurisdictions input", async () => {
    const insertMock = mock(() => ({
      values: () => ({
        onConflictDoUpdate: async () => undefined,
      }),
    }));
    const recordAuditEvent = createRecordAuditEventMock();
    const context = createContext({
      recordAuditEvent,
      scopedDb: createScopedDb({ insert: insertMock }),
    });

    const result = await handleMcpToolCall({
      args: { jurisdictions: [] },
      context,
      toolName: "set_practice_jurisdictions",
    });

    expect(result.isError).toBe(true);
    expect(insertMock).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });

  test("rejects input missing the jurisdictions field", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: {},
      context,
      toolName: uncheckedMcpToolName(
        "set_practice_jurisdictions",
        "omits the required jurisdictions input",
      ),
    });

    expect(result.isError).toBe(true);
    // A rejected argument shape is the caller's mistake, not a server defect:
    // it must not spend an exception event.
    expect(analytics.exceptions()).toEqual([]);
  });

  test("rejects non-array jurisdictions input", async () => {
    const context = createContext();

    const result = await handleMcpToolCall({
      args: { jurisdictions: "CZ" },
      context,
      toolName: uncheckedMcpToolName(
        "set_practice_jurisdictions",
        "sends jurisdictions as a string",
      ),
    });

    expect(result.isError).toBe(true);
    expect(analytics.exceptions()).toEqual([]);
  });
});

describe("empty-result onboarding next step", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    searchDecisionsHandlerMock.mockReset();
    readDecisionHandlerMock.mockReset();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("list_matters returns the onboarding next step when empty and jurisdictions are missing", async () => {
    const context = createContext({
      scopedDb: createScopedDb({
        matters: [],
        practiceJurisdictions: [],
      }),
    });

    const result = await handleMcpToolCall({
      args: {},
      context,
      toolName: "list_matters",
    });

    const nextStep = onboardingNextStepOf(result);
    expect(nextStep).toContain("set_practice_jurisdictions");
    expect(nextStep).toContain(APP_BASE_URL);
  });

  test("list_matters returns no next step when jurisdictions are configured", async () => {
    const context = createContext({
      scopedDb: createScopedDb({
        matters: [],
        practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
      }),
    });

    const result = await handleMcpToolCall({
      args: {},
      context,
      toolName: "list_matters",
    });

    expect(onboardingNextStepOf(result)).toBeUndefined();
  });

  test("list_matters returns no next step when results are non-empty", async () => {
    const context = createContext({
      scopedDb: createScopedDb({
        matters: [
          {
            createdAt: new Date("2026-01-01T00:00:00Z"),
            id: "ws_1",
            lastActivityAt: new Date("2026-02-01T00:00:00Z"),
            name: "Matter Alpha",
            reference: "M-001",
            status: "active",
          },
        ],
        practiceJurisdictions: [],
      }),
    });

    const result = await handleMcpToolCall({
      args: {},
      context,
      toolName: "list_matters",
    });

    expect(onboardingNextStepOf(result)).toBeUndefined();
  });

  test("search_case_law returns the onboarding next step when empty and jurisdictions are missing", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
      queryUsed: "anything",
      warnings: [],
    });

    const context = createContext({
      scopedDb: createScopedDb({
        matters: [],
        practiceJurisdictions: [],
      }),
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["anything"] },
      context,
      toolName: "search_case_law",
    });

    expect(onboardingNextStepOf(result)).toContain(
      "set_practice_jurisdictions",
    );
  });

  test("search_case_law keeps a page empty only because a phrasing timed out free of the hint", async () => {
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) =>
        query === "slow"
          ? new HttpStatusResponse(503, {
              code: PUBLIC_READ_TIMEOUT_CODE,
              message: "Public read timed out. Please try again.",
            })
          : {
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
              pageReach: SEARCH_PAGE_REACH.REACHED,
              facets: null,
              hits: [],
              nextCursor: null,
              total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
              queryUsed: query,
              warnings: [],
            },
    );
    const context = createContext({
      scopedDb: createScopedDb({
        practiceJurisdictions: [],
      }),
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["empty", "slow"] },
      context,
      toolName: "search_case_law",
    });

    expect(result.isError).not.toBe(true);
    expect(onboardingNextStepOf(result)).toBeUndefined();
    expect(modelViewOf(result)["nextCursor"]).toEqual(expect.any(String));
  });

  test("search_case_law returns no next step when results are non-empty", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [
        {
          caseNumber: "29 Cdo 123/2024",
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          slug: "29-cdo-123-2024",
          identifiers: [
            {
              type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              value: "29 Cdo 123/2024",
            },
          ],
          identifiersOmitted: 0,
          courtTier: "supreme",
          createdAt: "2024-02-01T00:00:00.000Z",
          citationAuthority: 0,
          citationCount: 0,
          country: "CZE",
          court: "Nejvyšší soud",
          courtAbbreviation: "NS",
          decisionDate: "2024-02-01",
          decisionId: "dec_1",
          decisionType: "judgment",
          decisionTypeKind: "judgment",
          ecli: null,
          headline: "hit",
          anchorId: null,
          language: "cs",
          languageAlternates: [],
          textWithheldReason: null,
          headnote: { type: "absent", reason: "not_published" },
          keywords: null,
          textAvailability: "available",
          matchingPassages: 1,
          match: "all_terms",
          matchedTerms: [],
          missingTerms: [],
          sourceUrl: "https://example.test",
        },
      ],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed: "shareholder",
      warnings: [],
    });

    const context = createContext({
      scopedDb: createScopedDb({
        practiceJurisdictions: [],
      }),
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["shareholder"] },
      context,
      toolName: "search_case_law",
    });

    expect(onboardingNextStepOf(result)).toBeUndefined();
  });

  test("search_case_law returns no next step when jurisdictions are configured", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
      queryUsed: "shareholder",
      warnings: [],
    });

    const context = createContext({
      scopedDb: createScopedDb({
        practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
      }),
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["shareholder"] },
      context,
      toolName: "search_case_law",
    });

    expect(onboardingNextStepOf(result)).toBeUndefined();
  });
});
