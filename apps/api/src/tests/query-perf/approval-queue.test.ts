import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { timeEntries, workspaceMembers, workspaces } from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { env } from "@/api/env";
import countPendingApprovals from "@/api/handlers/time-entries/approval-queue/count";
import listApprovalQueue from "@/api/handlers/time-entries/approval-queue/list";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { isRecord } from "@/api/lib/type-guards";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { explainAsStella } from "@/api/tests/explain-as-stella";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
import { scanOccurrences } from "@/api/tests/query-plans/plan-walker";

import { withQueryPerfFixture } from "./fixture";
import {
  budgetProblem,
  indexSearchesOf,
  metricsFromPlan,
  scaleViolations,
  summarize,
} from "./measurement";
import type { QUERY_PERF_OWNER_DEADLINES } from "./owner-deadlines";
import { SERVER_STATEMENT_TIMEOUT_MS } from "./plan-analyzer";
import { READ_BUDGET_PROFILES } from "./registry";
import { withQueryPerfRollback } from "./rollback";
import type { CapturedStatement } from "./scheduled-run";
import {
  applyPlannerSettings,
  QUERY_PERF_CONNECTION_SETTINGS,
  QUERY_PERF_JIT,
} from "./settings";
import { capturedStatementQuery } from "./statement-measurement";

/**
 * What an owner's approval queue reads: its first page, and the count behind
 * the badge that every page of the app shows. The queue asks, for each
 * approver the open entries name, which matters they reach, so an owner's
 * read costs more than an approver's. Approved work must not add to it.
 */

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const APPROVAL_QUEUE_TIMEOUT_MS = 300_000;
const INSERT_CHUNK = 1000;

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d5-7000-8000-000000000001",
);
const NOW = new Date("2026-12-27T00:00:00Z");
const PEOPLE = 60;
/** Members whom the open entries name as approvers, assigned to matters. */
const APPROVERS = 10;
const MATTERS = 300;
const SUBMITTED = 1000;
/** One submitted entry in this many names an approver outside its matter. */
const UNDECIDABLE_EVERY = 100;
const PAGE_SIZE = 25;
/** Firms beside the measured one, each with `PEOPLE` members and matters. */
const OTHER_FIRMS = 200;
/** Approved entries beside the open ones, at both sizes. */
const HISTORIES = [10_000, 20_000] as const;

const PAGE_BUDGET_ID = "statement.timeEntries.approvalQueuePage";
const COUNT_BUDGET_ID = "statement.timeEntries.approvalQueueCount";

type ApprovalReadDeadline = (typeof QUERY_PERF_OWNER_DEADLINES)[
  typeof COUNT_BUDGET_ID | typeof PAGE_BUDGET_ID];

/** Neither read's owner names a deadline, so the server's applies to both. */
const APPROVAL_READ_DEADLINE_MS =
  SERVER_STATEMENT_TIMEOUT_MS satisfies ApprovalReadDeadline extends undefined
    ? number
    : never;

const ownerId = mintAuthProviderId<"user">();
const people = Array.from({ length: PEOPLE }, () =>
  mintAuthProviderId<"user">(),
);
const OTHER_MATTERS = OTHER_FIRMS * PEOPLE;
/**
 * Every firm's matters in the order of their ids. The measured firm's lie
 * among the others', as matters that firms open over the same time do.
 */
const allMatters = Array.from({ length: MATTERS + OTHER_MATTERS }, () =>
  createSafeId<"workspace">(),
);
const OWN_MATTER_EVERY = (MATTERS + OTHER_MATTERS) / MATTERS;
const matters = allMatters.filter((_, index) => index % OWN_MATTER_EVERY === 0);
const otherMatters = allMatters.filter(
  (_, index) => index % OWN_MATTER_EVERY !== 0,
);
const personAt = (index: number) =>
  people[index % PEOPLE] ?? panic("No fixture person");

const seedFirm = async (db: GatedTestDb) => {
  await db.insert(organization).values({
    createdAt: NOW,
    id: ORGANIZATION_ID,
    name: "Approval queue measurement",
    slug: "approval-queue-measurement",
  });
  await db.insert(user).values(
    [ownerId, ...people].map((id) => ({
      id,
      name: "Approval queue person",
      email: `${id}@example.test`,
      emailVerified: true,
    })),
  );
  await recordNewOrganizationAccessState(db, {
    organizationId: ORGANIZATION_ID,
    now: NOW,
  });
  await db.insert(member).values(
    [ownerId, ...people].map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId: ORGANIZATION_ID,
      userId,
      role: userId === ownerId ? "owner" : "member",
      createdAt: NOW,
    })),
  );
  await db.insert(workspaces).values(
    matters.map((id) => ({
      id,
      organizationId: ORGANIZATION_ID,
      name: "Approval queue matter",
      reference: id,
      visibility: "admins_and_assigned" as const,
    })),
  );
  // The matter's approver and two more people who are nobody's approver.
  await db
    .insert(workspaceMembers)
    .values(
      matters.flatMap((workspaceId, index) =>
        [
          index % APPROVERS,
          APPROVERS + (index % 25),
          APPROVERS + 25 + (index % 25),
        ].map((person) => ({ workspaceId, userId: personAt(person) })),
      ),
    );
};

/** Other firms' members and matters, which the measured reads must not visit. */
const seedOtherFirms = async (db: GatedTestDb) => {
  const firms = Array.from({ length: OTHER_FIRMS }, () =>
    mintAuthProviderId<"organization">(),
  );
  const others = firms.flatMap((organizationId) =>
    Array.from({ length: PEOPLE }, () => ({
      organizationId,
      userId: mintAuthProviderId<"user">(),
    })),
  );
  await db.insert(organization).values(
    firms.map((id) => ({
      createdAt: NOW,
      id,
      name: "Another firm",
      slug: id,
    })),
  );
  for (const organizationId of firms) {
    // db-await-in-loop: the owner of the access state records one firm at a time.
    await recordNewOrganizationAccessState(db, { organizationId, now: NOW });
  }
  for (let start = 0; start < others.length; start += INSERT_CHUNK) {
    const chunk = others.slice(start, start + INSERT_CHUNK);
    // db-await-in-loop: seeds the people in bounded chunks before the measured reads.
    await db.insert(user).values(
      chunk.map(({ userId: id }) => ({
        id,
        name: "Another firm's person",
        email: `${id}@example.test`,
        emailVerified: true,
      })),
    );
    // db-await-in-loop: seeds the memberships in bounded chunks before the measured reads.
    await db.insert(member).values(
      chunk.map((seat) => ({
        ...seat,
        id: mintAuthProviderIdValue(),
        role: "member",
        createdAt: NOW,
      })),
    );
    // db-await-in-loop: seeds the matters in bounded chunks before the measured reads.
    await db.insert(workspaces).values(
      chunk.map(({ organizationId }, offset) => {
        const id =
          otherMatters[start + offset] ?? panic("No matter for another firm");
        return {
          id,
          organizationId,
          name: "Another firm's matter",
          reference: id,
          visibility: "admins_and_assigned" as const,
        };
      }),
    );
  }
};

const insertEntries = async (
  db: GatedTestDb,
  { count, status }: { count: number; status: "approved" | "submitted" },
) => {
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    // db-await-in-loop: seeds the entries in bounded chunks before the measured reads.
    await db.insert(timeEntries).values(
      Array.from(
        { length: Math.min(INSERT_CHUNK, count - start) },
        (_, offset) => {
          const index = start + offset;
          const outside = index % UNDECIDABLE_EVERY === 0;
          return {
            id: createSafeId<"timeEntry">(),
            organizationId: ORGANIZATION_ID,
            workspaceId: matters[index % MATTERS] ?? panic("No matter"),
            userId: personAt(APPROVERS + (index % 25)),
            approverUserId: personAt((index + (outside ? 1 : 0)) % APPROVERS),
            dateWorked: `2026-${String(1 + (index % 11)).padStart(2, "0")}-15`,
            timezoneId: "UTC",
            durationMinutes: 30,
            billedMinutes: 30,
            rateAtEntry: cents(10_000),
            currency: "USD",
            narrative: "Reviewed the draft agreement",
            status,
          };
        },
      ),
    );
  }
};

type ReadId = typeof PAGE_BUDGET_ID | typeof COUNT_BUDGET_ID;

/** The reads as the two routes send them, captured while they answer. */
const captureReads = async (
  openClient: GatedTestClientScope["openClient"],
): Promise<ReadonlyMap<ReadId, CapturedStatement>> => {
  const captured: CapturedStatement[] = [];
  const { db } = openClient({
    connection: QUERY_PERF_CONNECTION_SETTINGS,
    logger: {
      logQuery: (text, params) => {
        captured.push({ text, params });
      },
    },
  });
  const context = withTimeBillingEnrolment({
    request: new Request("https://stella.test/v1/time-entries/approval-queue"),
    route: "/v1/time-entries/approval-queue" satisfies ApiRoutePath,
    session: { activeOrganizationId: ORGANIZATION_ID },
    user: { id: ownerId },
    memberRole: sessionMemberRole("owner"),
    safeDb: createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: ORGANIZATION_ID,
      userId: ownerId,
      serverValidatedWorkspaceIds: [],
    }),
  });
  /** The statements since the last call that ask who can decide an entry. */
  const takeOnly = () => {
    const asking = captured
      .splice(0)
      .filter(({ text }) => text.includes("reviewed_entry"));
    const only = asking.at(0);
    return asking.length === 1 && only !== undefined
      ? only
      : panic("A route's queue read is one statement");
  };
  const pending = SUBMITTED / UNDECIDABLE_EVERY;
  const counted = await countPendingApprovals.handler(
    asTestRaw<Parameters<typeof countPendingApprovals.handler>[0]>({
      ...context,
      query: {},
    }),
  );
  expect(counted).toEqual({ pendingCount: pending });
  const count = takeOnly();
  const listed = await listApprovalQueue.handler(
    asTestRaw<Parameters<typeof listApprovalQueue.handler>[0]>({
      ...context,
      query: { limit: PAGE_SIZE },
    }),
  );
  expect(listed).toMatchObject({ pendingCount: pending, nextCursor: null });
  // The list also sends the count, second.
  const page = captured.splice(0).find(({ text }) => text.includes("order by"));
  return new Map([
    [COUNT_BUDGET_ID, count],
    [PAGE_BUDGET_ID, page ?? panic("The list sent no page read")],
  ]);
};

const explainRead = async (db: GatedTestDb, statement: CapturedStatement) =>
  (
    await explainAsStella({
      database: {
        transaction: async (fn) =>
          await withQueryPerfRollback(db, async (tx) => {
            await applyPlannerSettings(tx);
            return await fn(tx);
          }),
      },
      organizationId: ORGANIZATION_ID,
      userId: ownerId,
      workspaceScope: {
        type: WORKSPACE_ACCESS_MODE.membership,
        serverValidatedWorkspaceIds: [],
      },
      featureIds: [],
      jit: QUERY_PERF_JIT(),
      query: capturedStatementQuery(statement),
    })
  ).at(0) ?? panic("The queue read returned no plan");

/** How often a plan resolves the matters of one person. */
const accessReads = (plan: Record<string, unknown>): number => {
  const own =
    plan["Function Name"] === "stella_authorized_workspace_ids"
      ? Number(plan["Actual Loops"])
      : 0;
  const children: unknown[] = Array.isArray(plan["Plans"]) ? plan["Plans"] : [];
  return children
    .filter(isRecord)
    .reduce((sum, child) => sum + accessReads(child), own);
};

const testState = createTestState({ file: import.meta.path, config: env });

describe.skipIf(!enabled)("the owner's approval queue", () => {
  testState.beforeAll(() => {
    testState.setConfig("FEATURE_TIME_BILLING", true);
  });

  // timeout: seeds 201 firms and 21,000 entries on PostgreSQL.
  test(
    "the page and the count stay within their budgets beside any approved work",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for query perf");
      const problems: string[] = [];
      const measuredIds = new Set<string>();
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "approval_queue",
        timeoutMs: APPROVAL_QUEUE_TIMEOUT_MS,
        run: async (db, deadline, openClient) => {
          await deadline.run("seed", async () => {
            await seedFirm(db);
            await seedOtherFirms(db);
            await insertEntries(db, { count: SUBMITTED, status: "submitted" });
          });
          const pages = new Map<string, { blocks: number; searches: number }>();
          for (const [index, history] of HISTORIES.entries()) {
            // db-await-in-loop: the second size adds to the first, and each is measured on its own.
            await deadline.run(`seed ${String(history)}`, async () => {
              await insertEntries(db, {
                count: history - (HISTORIES[index - 1] ?? 0),
                status: "approved",
              });
              await db.execute(
                sql`VACUUM (ANALYZE) time_entries, workspaces, workspace_members, member, "user"`,
              );
            });
            // db-await-in-loop: one measured pair of reads per history size.
            const statements = await deadline.run(
              "capture",
              async () => await captureReads(openClient),
            );
            for (const [budgetId, statement] of statements) {
              // db-await-in-loop: sequential, so no measurement warms or slows another.
              // The first run warms the cache; the second is measured.
              await explainRead(db, statement);
              // db-await-in-loop: the measured run follows its own warmup.
              const document = await explainRead(db, statement);
              const metrics = metricsFromPlan(document);
              const { planViolations } = summarize(
                [metrics],
                [document],
                budgetId,
                APPROVAL_READ_DEADLINE_MS,
                statement.text,
                "approval_queue",
              );
              problems.push(...planViolations.map(({ message }) => message));
              const searches = indexSearchesOf(document.Plan);
              process.stdout.write(
                `${JSON.stringify({ event: "approval_queue_measurement", budgetId, history, ...metrics, searches })}\n`,
              );
              measuredIds.add(budgetId);
              const problem = budgetProblem(budgetId, metrics);
              if (problem !== undefined) {
                problems.push(problem);
              }
              // Each named approver once and the reader's own policies: a read
              // for each entry would show here long before it does in pages.
              expect(accessReads(document.Plan)).toBeLessThanOrEqual(
                APPROVERS + 4,
              );
              expect(
                scanOccurrences(document.Plan).filter(
                  ({ relation, nodeType }) =>
                    relation === "time_entries" && nodeType === "Seq Scan",
                ),
              ).toEqual([]);
              const smaller = pages.get(budgetId);
              if (smaller !== undefined) {
                problems.push(
                  ...scaleViolations({
                    size: smaller.blocks,
                    double: metrics.sharedBlocks,
                    indexSearches: {
                      size: smaller.searches,
                      double: searches,
                    },
                  }).map((violation) => `${budgetId}: ${violation}`),
                );
              }
              pages.set(budgetId, {
                blocks: metrics.sharedBlocks,
                searches,
              });
            }
          }
        },
      });
      expect(problems).toEqual([]);
      expect([...measuredIds].toSorted()).toEqual(
        Object.entries(READ_BUDGET_PROFILES)
          .filter(([, profile]) => profile === "approval-queue")
          .map(([id]) => id)
          .toSorted(),
      );
    },
    APPROVAL_QUEUE_TIMEOUT_MS,
  );
});
