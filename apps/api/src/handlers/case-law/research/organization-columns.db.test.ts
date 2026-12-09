import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type { Fetcher } from "@stll/fetch";
import { createTestClock } from "@stll/test-kit";

import {
  caseLawDecisions,
  caseLawResearchAnswers,
  caseLawResearchColumns,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createLookupResearchAnswers } from "@/api/handlers/case-law/research/answers-lookup";
import { readNamedResearchColumns } from "@/api/handlers/case-law/research/column-access";
import createResearchColumn from "@/api/handlers/case-law/research/columns-create";
import deleteResearchColumn from "@/api/handlers/case-law/research/columns-delete";
import listResearchColumns from "@/api/handlers/case-law/research/columns-list";
import reorderResearchColumns from "@/api/handlers/case-law/research/columns-reorder";
import updateResearchColumn from "@/api/handlers/case-law/research/columns-update";
import { runResearchAnswersBodySchema } from "@/api/handlers/case-law/research/schema";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readDecisionTextStates } from "@/api/lib/case-law/decision-text-availability";
import { queueResearchAnswerCells } from "@/api/lib/case-law/research-answer-queue";
import type { ResearchAnswerClaim } from "@/api/lib/case-law/research-answer-queue";
import { runResearchAnswers } from "@/api/lib/case-law/research-answer-runner";
import { buildAnswerJustification } from "@/api/lib/case-law/research-answers";
import type {
  CaseLawResearchAnswerRun,
  CaseLawResearchColumnContent,
} from "@/api/lib/case-law/research-answers";
import { LIMITS } from "@/api/lib/limits";
import {
  CASE_LAW_RESEARCH_CELLS_EVENT,
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { DecisionModel } from "@/api/lib/workflow/decisions/decision-model";
import { createSystemOneClient } from "@/api/lib/workflow/decisions/system-one";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestCaseLawReader,
  createTestWithdrawalCopyReader,
} from "@/api/tests/helpers/withdrawn-copy-reader";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Question columns are owned by the organization, so the organization is the
 * only wall: a column id from another organization must fail the whole
 * request, the cap counts per organization rather than per table, and a run
 * must leave answered cells alone unless it is forced.
 */

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;
const testCaseLawReader = createTestCaseLawReader(() => testDb);
const lookupResearchAnswers = createLookupResearchAnswers({
  readCopies: createTestWithdrawalCopyReader(() => testDb),
  readTextStates: async (decisionIds) =>
    await testCaseLawReader(
      async (tx) => await readDecisionTextStates(tx, decisionIds),
    ),
});

const noopAuditRecorder: AuditRecorder = async () => undefined;

const contextFor = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
) => ({
  createAuditRecorder: () => noopAuditRecorder,
  getActiveWorkspaceIds: async () => [],
  getAccessibleWorkspaces: async () => [],
  getWorkspaceAccess: async () => null,
  memberRole: sessionMemberRole("owner"),
  orgAIConfig: null,
  orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
  managedAIResidency: "eu" as const,
  promptCachingEnabled: false,
  recordAuditEvent: noopAuditRecorder,
  request: new Request("https://example.test/case/research/columns"),
  route: "/v1/case/research/columns" satisfies ApiRoutePath,
  safeDb: createSafeDb(testDb, [], organizationId, userId),
  scopedDb: createScopedDb(testDb, [], organizationId, userId),
  session: { activeOrganizationId: organizationId },
  user: { id: userId },
});

type HandlerLike = { handler: (context: never) => Promise<unknown> };

const call = async (
  endpoint: HandlerLike,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  request: Record<string, unknown> = {},
): Promise<unknown> => {
  try {
    return await endpoint.handler(
      asTestRaw({ ...contextFor(organizationId, userId), ...request }),
    );
  } catch (error) {
    return error;
  }
};

/** A refusal arrives as a status response carrying its code. */
const statusOf = (result: unknown): number | null => {
  if (!(result instanceof HttpStatusResponse)) {
    return null;
  }
  const response: HttpStatusResponse = result;
  return response.code;
};

/** The yes/no column the product used to have, as the property model spells it. */
const YES_NO_OPTIONS = [
  { color: "green", value: "yes" },
  { color: "red", value: "no" },
];

const YES_NO_CONTENT = {
  version: 1,
  type: "single-select",
  options: YES_NO_OPTIONS,
  fallback: null,
} satisfies CaseLawResearchColumnContent;

const addColumn = async (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
  question: string,
): Promise<SafeId<"caseLawResearchColumn">> => {
  const created = await call(createResearchColumn, organizationId, userId, {
    body: {
      question,
      answerType: "single-select",
      options: YES_NO_OPTIONS,
    },
  });
  if (
    typeof created !== "object" ||
    created === null ||
    !("id" in created) ||
    typeof created.id !== "string"
  ) {
    throw new Error(`Column was not created: ${JSON.stringify(created)}`);
  }
  return toSafeId<"caseLawResearchColumn">(created.id);
};

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
});

afterAll(async () => {
  await releaseTestDb();
});

afterEach(() => {
  resetMetricLineSinkForTesting();
});

beforeEach(async () => {
  await testDb.delete(caseLawResearchAnswers).where(sql`true`);
  await testDb.delete(caseLawResearchColumns).where(sql`true`);
});

describe("a question column belongs to one organization", () => {
  test("another organization's column id is not found, for every verb", async () => {
    const columnB = await addColumn(ids.orgB, ids.userB1, "Org B question");

    const read = await transactionScopedDb(testDb)(
      async (tx) =>
        await readNamedResearchColumns({
          tx,
          columnIds: [columnB],
          organizationId: ids.orgA,
        }),
    );
    // The gate the run endpoint uses before any cell is marked pending.
    expect(read).toBeNull();

    expect(
      statusOf(
        await call(updateResearchColumn, ids.orgA, ids.userA1, {
          params: { columnId: columnB },
          body: { question: "Taken over" },
        }),
      ),
    ).toBe(404);
    expect(
      statusOf(
        await call(deleteResearchColumn, ids.orgA, ids.userA1, {
          params: { columnId: columnB },
        }),
      ),
    ).toBe(404);
    expect(
      statusOf(
        await call(reorderResearchColumns, ids.orgA, ids.userA1, {
          body: { columnIds: [columnB] },
        }),
      ),
    ).toBe(404);

    // Nothing about org B's column moved.
    const [stored] = await testDb
      .select()
      .from(caseLawResearchColumns)
      .where(eq(caseLawResearchColumns.id, columnB));
    expect(stored?.question).toBe("Org B question");
    expect(stored?.organizationId).toBe(ids.orgB);
  });

  test("the list shows only the caller's own columns", async () => {
    await addColumn(ids.orgA, ids.userA1, "Org A question");
    await addColumn(ids.orgB, ids.userB1, "Org B question");

    const listed = await call(listResearchColumns, ids.orgA, ids.userA1);
    expect(listed).toMatchObject({
      items: [{ question: "Org A question", createdBy: ids.userA1 }],
    });
  });
});

describe("the column cap counts per organization", () => {
  test("the column after the cap is refused, and nothing is written", async () => {
    const cap = LIMITS.caseLawResearchColumnsPerOrganization;
    await testDb.insert(caseLawResearchColumns).values(
      Array.from({ length: cap }, (_unused, index) => ({
        id: createSafeId<"caseLawResearchColumn">(),
        organizationId: ids.orgA,
        createdBy: ids.userA1,
        position: index + 1,
        question: `Question ${index}`,
        content: YES_NO_CONTENT,
        tool: { version: 1 as const, task: "short-text" as const },
      })),
    );

    const refused = await call(createResearchColumn, ids.orgA, ids.userA1, {
      body: { question: "One too many", answerType: "text" },
    });
    expect(statusOf(refused)).toBe(400);

    const stored = await testDb
      .select({ id: caseLawResearchColumns.id })
      .from(caseLawResearchColumns)
      .where(eq(caseLawResearchColumns.organizationId, ids.orgA));
    expect(stored).toHaveLength(cap);

    // The cap is the organization's, not a shared one: org B still has room.
    const otherOrg = await addColumn(ids.orgB, ids.userB1, "Org B question");
    expect(otherOrg).toBeTruthy();
  });
});

/**
 * Columns created before the organization owned them were capped per research
 * table, and one member could own many tables, so an organization can hold
 * more columns than it may now add. The cap applies to adding alone: every
 * other verb has to work over the whole held set, or a grandfathered
 * organization loses columns from its results table and can never reorder.
 */
describe("an organization holding more columns than it may add", () => {
  const HELD = LIMITS.caseLawResearchColumnsPerOrganization + 5;
  const decisionId = createSafeId<"caseLawDecision">();

  const holdColumns = async (): Promise<SafeId<"caseLawResearchColumn">[]> => {
    const columnIds = Array.from({ length: HELD }, () =>
      createSafeId<"caseLawResearchColumn">(),
    );
    await testDb.insert(caseLawResearchColumns).values(
      columnIds.map((id, index) => ({
        id,
        organizationId: ids.orgA,
        createdBy: ids.userA1,
        position: index + 1,
        question: `Grandfathered ${index}`,
        content: YES_NO_CONTENT,
        tool: { version: 1 as const, task: "short-text" as const },
      })),
    );
    return columnIds;
  };

  test("every column lists, looks up, runs and reorders", async () => {
    const columnIds = await holdColumns();

    const listed = await call(listResearchColumns, ids.orgA, ids.userA1);
    expect(asTestRaw<{ items: unknown[] }>(listed).items).toHaveLength(HELD);

    // The gate the run endpoint puts every named column through.
    const named = await transactionScopedDb(testDb)(
      async (tx) =>
        await readNamedResearchColumns({
          tx,
          columnIds,
          organizationId: ids.orgA,
        }),
    );
    expect(named).toHaveLength(HELD);
    expect(
      v.is(runResearchAnswersBodySchema, {
        columnIds,
        decisionIds: [decisionId],
      }),
    ).toBe(true);
    const claim = await testDb.transaction(
      async (tx) =>
        await queueResearchAnswerCells({
          tx: asTestRaw(tx),
          organizationId: ids.orgA,
          columnIds,
          decisionIds: [decisionId],
          force: false,
          now: new Date(),
        }),
    );
    expect(claim.cells).toHaveLength(HELD);

    const looked = await call(lookupResearchAnswers, ids.orgA, ids.userA1, {
      body: { decisionIds: [decisionId] },
    });
    expect(asTestRaw<{ items: unknown[] }>(looked).items).toHaveLength(HELD);

    const reordered = await call(reorderResearchColumns, ids.orgA, ids.userA1, {
      body: { columnIds: [...columnIds].toReversed() },
    });
    expect(statusOf(reordered)).toBeNull();
    const { columns } = asTestRaw<{ columns: { id: string }[] }>(reordered);
    // The order the request named, not the order the rows were created in.
    expect(columns.map((column) => column.id)).toEqual(
      [...columnIds].toReversed(),
    );
  });

  test("one more column is still refused", async () => {
    await holdColumns();

    const refused = await call(createResearchColumn, ids.orgA, ids.userA1, {
      body: { question: "One too many", answerType: "text" },
    });
    expect(statusOf(refused)).toBe(400);

    const stored = await testDb
      .select({ id: caseLawResearchColumns.id })
      .from(caseLawResearchColumns)
      .where(eq(caseLawResearchColumns.organizationId, ids.orgA));
    expect(stored).toHaveLength(HELD);
  });
});

describe("a run answers only the cells that need it", () => {
  const decisionOne = createSafeId<"caseLawDecision">();
  const decisionTwo = createSafeId<"caseLawDecision">();

  const queue = async (
    columnId: SafeId<"caseLawResearchColumn">,
    force: boolean,
    now: Date,
  ): Promise<ResearchAnswerClaim> =>
    await testDb.transaction(
      async (tx) =>
        await queueResearchAnswerCells({
          tx: asTestRaw(tx),
          organizationId: ids.orgA,
          columnIds: [columnId],
          decisionIds: [decisionOne, decisionTwo],
          force,
          now,
        }),
    );

  test("an answered cell is kept, unless the caller forces", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Answered?");
    const answeredAt = new Date("2026-09-01T10:00:00.000Z");
    await testDb.insert(caseLawResearchAnswers).values({
      columnId,
      organizationId: ids.orgA,
      decisionId: decisionOne,
      state: "answered",
      answer: { version: 1, type: "single-select", value: "yes" },
      updatedAt: answeredAt,
    });

    expect((await queue(columnId, false, new Date())).cells).toHaveLength(1);
    const [kept] = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.decisionId, decisionOne));
    expect(kept?.state).toBe("answered");
    expect(kept?.updatedAt).toEqual(answeredAt);

    // The second decision is pending from the run above, so only the answered
    // cell is re-queued.
    expect((await queue(columnId, true, new Date())).cells).toHaveLength(1);
    const [forced] = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.decisionId, decisionOne));
    expect(forced?.state).toBe("pending");
    expect(forced?.answer).toBeNull();
  });

  test("a live pending cell is left to its run; a stale one is claimed", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Pending?");
    const now = new Date("2026-09-01T12:00:00.000Z");
    const live = new Date(now.getTime() - 1000);
    const stale = new Date(
      now.getTime() - LIMITS.caseLawResearchPendingStaleMs - 1000,
    );
    await testDb.insert(caseLawResearchAnswers).values([
      {
        columnId,
        organizationId: ids.orgA,
        decisionId: decisionOne,
        state: "pending",
        updatedAt: live,
      },
      {
        columnId,
        organizationId: ids.orgA,
        decisionId: decisionTwo,
        state: "pending",
        updatedAt: stale,
      },
    ]);

    const claim = await queue(columnId, false, now);
    // Only the stale cell is claimed, and the run is handed that cell alone
    // rather than the whole column-by-decision rectangle.
    expect(claim.cells).toEqual([{ columnId, decisionId: decisionTwo }]);
    const [untouched] = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.decisionId, decisionOne));
    expect(untouched?.updatedAt).toEqual(live);
    expect(untouched?.claimId).toBeNull();
    const [claimed] = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.decisionId, decisionTwo));
    expect(claimed?.updatedAt).toEqual(now);
    expect(claimed?.claimId).toBe(claim.claimId);
  });

  test("a run that lost its claim writes nothing", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Stale claim?");
    const firstQueuedAt = new Date("2026-09-01T12:00:00.000Z");
    const reclaimedAt = new Date(
      firstQueuedAt.getTime() + LIMITS.caseLawResearchPendingStaleMs + 1000,
    );
    const stalled = await queue(columnId, false, firstQueuedAt);
    // The stalled run's cells age past the stale window and a newer run
    // reclaims them under its own id.
    const newer = await queue(columnId, false, reclaimedAt);
    expect(newer.cells).toHaveLength(stalled.cells.length);

    const deps = {
      safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
      // Nothing in the corpus answers these ids, so every cell this run does
      // own ends `failed`; that is the write the claim has to gate.
      caseLawDb: async (fn: (tx: unknown) => Promise<unknown>) =>
        await testDb.transaction(async (tx) => await fn(tx)),
    };
    const columns = [
      { columnId, question: "Stale claim?", content: YES_NO_CONTENT },
    ];
    // Settled cells are counted for the failure alarm only where the write
    // landed, so the run that lost its claim reports nothing.
    const metricLines: unknown[] = [];
    setMetricLineSinkForTesting((line) => {
      const record: unknown = JSON.parse(line);
      if (
        typeof record === "object" &&
        record !== null &&
        "event" in record &&
        record.event === CASE_LAW_RESEARCH_CELLS_EVENT
      ) {
        metricLines.push(record);
      }
    });

    await runResearchAnswers(
      asTestRaw({
        admission: testModelAdmission(ids.orgA),
        organizationId: ids.orgA,
        userId: ids.userA1,
        columns,
        claim: stalled,
        orgAIConfig: null,
        promptCachingEnabled: false,
      }),
      asTestRaw(deps),
    );
    const afterStalled = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.columnId, columnId));
    expect(afterStalled.every((cell) => cell.state === "pending")).toBe(true);
    expect(afterStalled.every((cell) => cell.claimId === newer.claimId)).toBe(
      true,
    );
    expect(metricLines).toEqual([]);

    // The run that does hold the claim writes, so the no-op above is the
    // claim check rather than the write path being broken.
    await runResearchAnswers(
      asTestRaw({
        admission: testModelAdmission(ids.orgA),
        organizationId: ids.orgA,
        userId: ids.userA1,
        columns,
        claim: newer,
        orgAIConfig: null,
        promptCachingEnabled: false,
      }),
      asTestRaw(deps),
    );
    const afterNewer = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.columnId, columnId));
    expect(afterNewer.every((cell) => cell.state === "failed")).toBe(true);
    expect(afterNewer.every((cell) => cell.claimId === null)).toBe(true);
    resetMetricLineSinkForTesting();
    // One line per decision write: each decision's one cell failed unreadable.
    expect(metricLines).toEqual(
      newer.cells.map(() => ({
        event: CASE_LAW_RESEARCH_CELLS_EVENT,
        state: "failed",
        failureReason: "decision_unavailable",
        CaseLawResearchAnswerCells: 1,
      })),
    );
  });

  test("a run request is bounded by the page size, and oversize is refused", () => {
    const decisionIds = Array.from(
      { length: LIMITS.caseLawResearchRunDecisionsMax },
      () => createSafeId<"caseLawDecision">(),
    );
    expect(v.is(runResearchAnswersBodySchema, { decisionIds })).toBe(true);
    expect(
      v.is(runResearchAnswersBodySchema, {
        decisionIds: [...decisionIds, createSafeId<"caseLawDecision">()],
      }),
    ).toBe(false);
  });

  test("changing a column's kind drops the answers it held", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Outcome?");
    await testDb.insert(caseLawResearchAnswers).values({
      columnId,
      organizationId: ids.orgA,
      decisionId: decisionOne,
      state: "answered",
      answer: { version: 1, type: "single-select", value: "yes" },
    });

    const updated = await call(updateResearchColumn, ids.orgA, ids.userA1, {
      params: { columnId },
      body: { answerType: "text" },
    });
    expect(updated).toMatchObject({ content: { version: 1, type: "text" } });

    const remaining = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.columnId, columnId));
    expect(remaining).toHaveLength(0);
  });

  test("a select column keeps its answers when nothing about it changes", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Upheld?");
    await testDb.insert(caseLawResearchAnswers).values({
      columnId,
      organizationId: ids.orgA,
      decisionId: decisionOne,
      state: "answered",
      answer: { version: 1, type: "single-select", value: "yes" },
    });

    await call(updateResearchColumn, ids.orgA, ids.userA1, {
      params: { columnId },
      body: { answerType: "single-select", options: YES_NO_OPTIONS },
    });

    const remaining = await testDb
      .select({ state: caseLawResearchAnswers.state })
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.columnId, columnId));
    expect(remaining).toEqual([{ state: "answered" }]);
  });

  test("dropping an option a cell answered with invalidates the answers", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Upheld too?");
    await testDb.insert(caseLawResearchAnswers).values({
      columnId,
      organizationId: ids.orgA,
      decisionId: decisionOne,
      state: "answered",
      answer: { version: 1, type: "single-select", value: "no" },
    });

    await call(updateResearchColumn, ids.orgA, ids.userA1, {
      params: { columnId },
      body: {
        answerType: "single-select",
        options: [{ color: "green", value: "yes" }],
      },
    });

    const remaining = await testDb
      .select()
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.columnId, columnId));
    expect(remaining).toHaveLength(0);
  });

  test("a select question without options is refused", async () => {
    const refused = await call(createResearchColumn, ids.orgA, ids.userA1, {
      body: { question: "Pick one", answerType: "single-select" },
    });
    expect(statusOf(refused)).toBe(400);
  });

  test("a lookup returns only the caller's organization's cells", async () => {
    const columnA = await addColumn(ids.orgA, ids.userA1, "Org A question");
    const columnB = await addColumn(ids.orgB, ids.userB1, "Org B question");
    await testDb.insert(caseLawResearchAnswers).values([
      {
        columnId: columnA,
        organizationId: ids.orgA,
        decisionId: decisionOne,
        state: "answered",
        answer: { version: 1, type: "single-select", value: "yes" },
      },
      {
        columnId: columnB,
        organizationId: ids.orgB,
        decisionId: decisionOne,
        state: "answered",
        answer: { version: 1, type: "single-select", value: "no" },
      },
    ]);

    const looked = await call(lookupResearchAnswers, ids.orgA, ids.userA1, {
      body: { decisionIds: [decisionOne] },
    });
    expect(looked).toMatchObject({ items: [{ columnId: columnA }] });
  });

  test("a cited passage keeps the court's paragraph number through storage and lookup", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Numbered?");
    const run = {
      version: 1,
      model: "test-model",
      completedAt: "2026-10-12T10:00:00.000Z",
      retrieved: false,
      rationale: "As held.",
      justification: buildAnswerJustification(
        ["p-8", "p-3"],
        new Map([
          ["p-8", "The appeal is dismissed."],
          ["p-3", "Facts."],
        ]),
        new Map([["p-8", 6]]),
      ),
    } satisfies CaseLawResearchAnswerRun;
    await testDb.insert(caseLawResearchAnswers).values({
      columnId,
      organizationId: ids.orgA,
      decisionId: decisionOne,
      state: "answered",
      answer: { version: 1, type: "text", value: "Dismissed." },
      run,
    });

    const looked = await call(lookupResearchAnswers, ids.orgA, ids.userA1, {
      body: { decisionIds: [decisionOne] },
    });
    expect(looked).toMatchObject({
      items: [
        {
          columnId,
          run: {
            justification: {
              blocks: [
                { anchorId: "p-8", courtParagraphNumber: 6 },
                { anchorId: "p-3", courtParagraphNumber: null },
              ],
            },
          },
        },
      ],
    });
  });

  test("an answer that is not field content is refused by the table", async () => {
    const columnId = await addColumn(ids.orgA, ids.userA1, "Refused?");
    // Everything but the answer is the same valid row each time, so the
    // content check is the only thing that can refuse one.
    const storeAnswer = async (answer: string): Promise<"stored" | "refused"> =>
      await testDb
        .execute(
          sql`INSERT INTO case_law_research_answers
            (column_id, organization_id, decision_id, state, answer)
            VALUES (${columnId}, ${ids.orgA}, ${decisionOne}, 'answered', ${answer}::text::jsonb)`,
        )
        .then(
          (): "stored" => "stored",
          (): "refused" => "refused",
        );

    // A document without `type` leaves the kind test unknown, and a CHECK that
    // evaluates to unknown is satisfied; the guard has to reject it outright.
    expect(await storeAnswer(`{"version":1}`)).toBe("refused");
    expect(
      await storeAnswer(`{"version":1,"type":"yes_no","value":"yes"}`),
    ).toBe("refused");
    expect(await storeAnswer(`{"version":1,"type":"text","value":"ano"}`)).toBe(
      "stored",
    );
  });
});

/**
 * A decision model over a fake wire that picks, for every question, the first
 * option that is not a sentinel, so a run that reaches the model settles its
 * cells `answered` without a network call.
 */
const answeringDecisionModel = (
  beforeResponse?: () => Promise<void>,
): {
  decisionModel: DecisionModel;
  requests: unknown[];
} => {
  const requests: unknown[] = [];
  const fetcher: Fetcher = async (_input, init) => {
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push(body);
    await beforeResponse?.();
    const questions =
      typeof body === "object" &&
      body !== null &&
      "questions" in body &&
      typeof body.questions === "object" &&
      body.questions !== null
        ? Object.entries(body.questions)
        : [];
    const answers = Object.fromEntries(
      questions.map(([key, question]: [string, unknown]) => {
        const criteria =
          typeof question === "object" &&
          question !== null &&
          "criteria" in question &&
          typeof question.criteria === "object" &&
          question.criteria !== null
            ? Object.keys(question.criteria)
            : [];
        const choice =
          criteria.find((option) => !option.startsWith("__")) ?? "";
        return [
          key,
          {
            type: "choice",
            choice,
            probabilities: Object.fromEntries(
              criteria.map((option) => [option, option === choice ? 1 : 0]),
            ),
            confidence: 1,
          },
        ];
      }),
    );
    return await Promise.resolve(
      Response.json({
        model: "test-decision-model",
        answers,
        usage: { input_tokens: 10, output_tokens: 1 },
      }),
    );
  };
  return {
    decisionModel: {
      ...createSystemOneClient({ apiKey: "key-test", fetcher }),
      keySource: "byok",
    },
    requests,
  };
};

const researchClock = createTestClock();

const decisionPassage = "The applicant submitted a signed receipt.";

const seedDecisionForResearch = async () => {
  const sourceId = createSafeId<"caseLawSource">();
  const decisionId = createSafeId<"caseLawDecision">();
  await testDb.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `research-document-${sourceId}`,
    name: "Research fixture source",
  });
  await testDb.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: `research-document-${decisionId}`,
    court: "Fixture court",
    country: "CZE",
    language: "en",
    fulltext: decisionPassage,
  });
  return decisionId;
};

const retireResearchDocument = async (
  decisionId: SafeId<"caseLawDecision">,
) => {
  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId,
    removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    reason: "Fixture document state changed",
    scopedDb: asTestRaw(
      async <T>(run: (tx: unknown) => Promise<T>) =>
        await testDb.transaction(async (tx) => await run(tx)),
    ),
  });
  expect(outcome.isOk() && outcome.value).toEqual({ type: "withdrawn" });
  const [decision] = await testDb
    .select({ fulltext: caseLawDecisions.fulltext })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId));
  expect(decision?.fulltext).toBeNull();
};

test("research lookup reflects a change in document availability", async () => {
  const decisionId = await seedDecisionForResearch();
  const columnId = await addColumn(ids.orgA, ids.userA1, "Receipt submitted?");
  await testDb.insert(caseLawResearchAnswers).values({
    columnId,
    organizationId: ids.orgA,
    decisionId,
    state: "answered",
    answer: { version: 1, type: "text", value: decisionPassage },
    run: {
      version: 1,
      model: "fixture-model",
      completedAt: "2026-10-12T10:00:00.000Z",
      retrieved: false,
      rationale: "The passage states it.",
      justification: buildAnswerJustification(
        ["p-1"],
        new Map([["p-1", decisionPassage]]),
        new Map(),
      ),
    },
  });

  const lookup = async () =>
    await call(lookupResearchAnswers, ids.orgA, ids.userA1, {
      body: { decisionIds: [decisionId] },
    });
  expect(await lookup()).toMatchObject({
    items: [{ columnId, answer: { value: decisionPassage } }],
  });

  await retireResearchDocument(decisionId);

  expect(JSON.stringify(await lookup())).not.toContain(decisionPassage);
});

test("research settlement reflects document availability at save time", async () => {
  const decisionId = await seedDecisionForResearch();
  const question = "Receipt submitted?";
  const columnId = await addColumn(ids.orgA, ids.userA1, question);
  const claim = await testDb.transaction(
    async (tx) =>
      await queueResearchAnswerCells({
        tx: asTestRaw(tx),
        organizationId: ids.orgA,
        columnIds: [columnId],
        decisionIds: [decisionId],
        force: false,
        now: new Date(researchClock.now()),
      }),
  );
  expect(claim.cells).toEqual([{ columnId, decisionId }]);

  let documentChanged = false;
  const { decisionModel, requests } = answeringDecisionModel(async () => {
    await retireResearchDocument(decisionId);
    documentChanged = true;
  });
  await runResearchAnswers(
    asTestRaw({
      admission: testModelAdmission(ids.orgA),
      organizationId: ids.orgA,
      userId: ids.userA1,
      columns: [{ columnId, question, content: YES_NO_CONTENT }],
      claim,
      orgAIConfig: null,
      managedAIResidency: "eu",
      promptCachingEnabled: false,
    }),
    asTestRaw({
      safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
      caseLawDb: async (run: (tx: unknown) => Promise<unknown>) =>
        await testDb.transaction(async (tx) => await run(tx)),
      decisionModel,
    }),
  );
  expect(JSON.stringify(requests)).toContain(decisionPassage);
  expect(documentChanged).toBe(true);

  const [cell] = await testDb
    .select({ state: caseLawResearchAnswers.state })
    .from(caseLawResearchAnswers)
    .where(eq(caseLawResearchAnswers.decisionId, decisionId));
  expect(cell?.state).not.toBe("answered");
});

describe("a source without reuse terms", () => {
  // Most sources state no reuse restrictions, which the corpus stores as a
  // NULL descriptor. The research read once nested that column under the
  // left-joined source, and Drizzle read an all-NULL nested object back as no
  // source at all, so every such decision failed `decision_unavailable`.
  test("is researched like any other published decision", async () => {
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    await testDb.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: "research-unrestricted",
      name: "Unrestricted test source",
    });
    // The fixture has to reach the fault: the source row exists and its
    // descriptor, the only column the read takes from it, is NULL.
    expect(
      await testDb
        .select({ descriptor: caseLawSources.descriptor })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId)),
    ).toEqual([{ descriptor: null }]);
    await testDb.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId,
      caseNumber: "7 Research 1/2026",
      citationKey: "7research/1/2026",
      court: "Test court",
      country: "CZE",
      language: "en",
      decisionDate: "2026-01-15",
      slug: `research-unrestricted-${decisionId}`,
      languageGroupKey: `research-unrestricted-${decisionId}`,
      fulltext:
        "The court held that the purchase agreement was valid and binding.",
    });

    const columnId = await addColumn(ids.orgA, ids.userA1, "Valid?");
    const claim = await testDb.transaction(
      async (tx) =>
        await queueResearchAnswerCells({
          tx: asTestRaw(tx),
          organizationId: ids.orgA,
          columnIds: [columnId],
          decisionIds: [decisionId],
          force: false,
          now: new Date(researchClock.now()),
        }),
    );
    expect(claim.cells).toEqual([{ columnId, decisionId }]);

    const { decisionModel, requests } = answeringDecisionModel();
    await runResearchAnswers(
      asTestRaw({
        admission: testModelAdmission(ids.orgA),
        organizationId: ids.orgA,
        userId: ids.userA1,
        columns: [{ columnId, question: "Valid?", content: YES_NO_CONTENT }],
        claim,
        orgAIConfig: null,
        managedAIResidency: "eu",
        promptCachingEnabled: false,
      }),
      asTestRaw({
        safeDb: createSafeDb(testDb, [], ids.orgA, ids.userA1),
        caseLawDb: async (fn: (tx: unknown) => Promise<unknown>) =>
          await testDb.transaction(async (tx) => await fn(tx)),
        decisionModel,
      }),
    );

    const [cell] = await testDb
      .select({
        state: caseLawResearchAnswers.state,
        failureReason: caseLawResearchAnswers.failureReason,
        answer: caseLawResearchAnswers.answer,
      })
      .from(caseLawResearchAnswers)
      .where(eq(caseLawResearchAnswers.decisionId, decisionId));
    expect(cell).toEqual({
      state: "answered",
      failureReason: null,
      answer: { version: 1, type: "single-select", value: "yes" },
    });
    // The decision text reached the model: the cell was not settled before it.
    expect(JSON.stringify(requests)).toContain("purchase agreement was valid");
  });
});
