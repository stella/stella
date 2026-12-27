import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { boolean, integer, pgTable, text } from "drizzle-orm/pg-core";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import type { PermissionInput } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  billingArrangements,
  featureEnrolments,
  organizationSettings,
  timeEntries,
  timeTimers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { DEFAULT_TIME_POLICY } from "@/api/lib/billing-time";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  authorizedMemberRole,
  roleForDisplay,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { withTenantActionSizePolicy } from "@/api/lib/rate-limit/action-size-limits";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import submit from "../me/submissions/create";
import updateTimeEntry from "../update";
import approve from "./approve";
import list from "./list";
import returnEntry from "./return";

setDefaultTimeout(120_000);
type ApproveCtx = Parameters<typeof approve.handler>[0];
type ListCtx = Parameters<typeof list.handler>[0];
type ReturnCtx = Parameters<typeof returnEntry.handler>[0];
type UpdateCtx = Parameters<typeof updateTimeEntry.handler>[0];
type SubmitCtx = Parameters<typeof submit.handler>[0];
let db: TestDatabase;
let ids: TestIds;
const entryIds: SafeId<"timeEntry">[] = [];
const capWorkspaceIds: SafeId<"workspace">[] = [];
const timerIds: SafeId<"timeTimer">[] = [];
const DAY = Temporal.Now.plainDateISO("UTC").subtract({ days: 1 }).toString();
const START = new Date(`${DAY}T10:00:00Z`);

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;

  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userA1, ids.userA2, ids.userAdmin]));
  await db
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: "time-billing",
      },
      {
        organizationId: ids.orgA,
        userId: ids.userA2,
        featureId: "time-billing",
      },
      {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
});

const cleanup = async () => {
  if (timerIds.length) {
    await db
      .delete(timeTimers)
      .where(inArray(timeTimers.id, timerIds.splice(0)));
  }
  if (entryIds.length) {
    await db.delete(auditLogs).where(inArray(auditLogs.resourceId, entryIds));
    await db
      .delete(timeEntries)
      .where(inArray(timeEntries.id, entryIds.splice(0)));
  }
  if (capWorkspaceIds.length) {
    await db
      .delete(auditLogs)
      .where(inArray(auditLogs.workspaceId, capWorkspaceIds));
    await db
      .delete(workspaces)
      .where(inArray(workspaces.id, capWorkspaceIds.splice(0)));
  }
  await db
    .update(organizationSettings)
    .set({ timeLockedThroughMonth: null })
    .where(eq(organizationSettings.organizationId, ids.orgA));
};
beforeEach(cleanup);
afterAll(async () => {
  try {
    await cleanup();
  } finally {
    await releaseRlsFixture();
  }
});

const seedEntry = async (
  overrides: Partial<Omit<typeof timeEntries.$inferInsert, "id">> = {},
) => {
  const id = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    userId: ids.userA1,
    approverUserId: ids.userA2,
    dateWorked: DAY,
    timezoneId: "UTC",
    durationMinutes: 37,
    billedMinutes: 42,
    rateAtEntry: cents(0),
    currency: "USD",
    narrative: "Recorded work",
    // Entries reach an approver once their timekeeper submits them.
    status: "submitted",
    ...overrides,
  });
  entryIds.push(id);
  return id;
};

const context = (actor = ids.userA2, role: "member" | "owner" = "member") => {
  const request = new Request(
    "https://example.test/time-entries/approval-queue",
  );
  const recorder = (workspaceId: SafeId<"workspace"> | null) =>
    createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId,
      userId: actor,
      request,
      server: null,
    });
  return {
    request,
    route: "/v1/time-entries/approval-queue" satisfies ApiRoutePath,
    session: { activeOrganizationId: ids.orgA },
    user: { id: actor },
    memberRole: sessionMemberRole(role),
    safeDb: createSafeDb(db, [ids.wsA2], ids.orgA, actor),
    scopedDb: createScopedDb(db, [ids.wsA2], ids.orgA, actor),
    getActiveWorkspaceIds: async () => [ids.wsA2],
    recordAuditEvent: recorder(null),
    createAuditRecorder: (options?: {
      workspaceId?: SafeId<"workspace"> | null;
    }) => recorder(options?.workspaceId ?? null),
  };
};
const approveFor = async (
  selected: SafeId<"timeEntry">[],
  actor = ids.userA2,
  role: "member" | "owner" = "member",
) =>
  await approve.handler(
    asTestRaw<ApproveCtx>({ ...context(actor, role), body: { ids: selected } }),
  );
const returnFor = async (
  selected: SafeId<"timeEntry">[],
  comment: string,
  actor = ids.userA2,
  role: "member" | "owner" = "member",
) =>
  await returnEntry.handler(
    asTestRaw<ReturnCtx>({
      ...context(actor, role),
      body: { ids: selected, comment },
    }),
  );
const listFor = async (
  query: ListCtx["query"] = {},
  actor = ids.userA2,
  role: "member" | "owner" = "member",
) => await list.handler(asTestRaw<ListCtx>({ ...context(actor, role), query }));
const submitFor = async (actor: SafeId<"user">, approveOwn = false) =>
  await submit.handler(
    asTestRaw<SubmitCtx>({
      ...context(actor),
      body: { startDate: DAY, endDate: DAY, approve: approveOwn },
    }),
  );
const stored = async (id: SafeId<"timeEntry">) =>
  await db.query.timeEntries.findFirst({ where: { id: { eq: id } } });

describe("approval queue authorization", () => {
  test("an assigned member approves with server-bound actor, timestamp, and matter audit", async () => {
    const id = await seedEntry();
    const before = new Date();
    expect(await approveFor([id])).toEqual({
      results: [{ id, status: "approved" }],
    });
    const row = await stored(id);
    expect(row).toMatchObject({
      status: "approved",
      approvedByUserId: ids.userA2,
      returnedAt: null,
      returnComment: null,
    });
    expect(row?.approvedAt?.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(row?.approvedAt?.getTime()).toBeLessThanOrEqual(Date.now());
    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, id));
    expect(logs).toHaveLength(1);
    expect(logs.at(0)).toMatchObject({
      userId: ids.userA2,
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
    });
    expect(logs.at(0)?.createdAt.getTime()).toBeGreaterThanOrEqual(
      before.getTime(),
    );
    expect(await approveFor([id])).toEqual({
      results: [{ id, status: "approved" }],
    });
    expect((await stored(id))?.approvedAt).toEqual(row?.approvedAt);
    expect(
      await db.select().from(auditLogs).where(eq(auditLogs.resourceId, id)),
    ).toHaveLength(1);
  });

  test("ownership alone grants no approval and null approvers belong to the admin queue", async () => {
    const assigned = await seedEntry();
    const unassigned = await seedEntry({ approverUserId: null });
    expect(await approveFor([assigned, unassigned], ids.userA1)).toMatchObject({
      results: [
        { id: assigned, status: "refused" },
        { id: unassigned, status: "refused" },
      ],
    });
    expect((await stored(assigned))?.status).toBe("submitted");
    expect(await approveFor([unassigned], ids.userAdmin, "owner")).toEqual({
      results: [{ id: unassigned, status: "approved" }],
    });
  });

  test("a batch commits eligible rows while refusing unauthorized, unavailable, and non-draft rows", async () => {
    const allowed = await seedEntry();
    const otherApprover = await seedEntry({ approverUserId: ids.userAdmin });
    const writtenOff = await seedEntry({ status: "written_off" });
    const foreign = await seedEntry({
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      userId: ids.userB1,
    });
    const missing = createSafeId<"timeEntry">();
    const result = await approveFor([
      allowed,
      otherApprover,
      writtenOff,
      foreign,
      missing,
    ]);
    if (!("results" in result)) {
      throw new Error(`unexpected approval: ${JSON.stringify(result)}`);
    }
    expect(result.results).toEqual([
      { id: allowed, status: "approved" },
      { id: otherApprover, status: "refused", reason: "not_approver" },
      { id: writtenOff, status: "refused", reason: "wrong_status" },
      { id: foreign, status: "refused", reason: "not_found" },
      { id: missing, status: "refused", reason: "not_found" },
    ]);
    expect((await stored(foreign))?.status).toBe("submitted");
    expect((await stored(otherApprover))?.status).toBe("submitted");
    expect(await returnFor([otherApprover, foreign], "Please revise")).toEqual({
      results: [
        { id: otherApprover, status: "refused", reason: "not_approver" },
        { id: foreign, status: "refused", reason: "not_found" },
      ],
    });
    expect((await stored(otherApprover))?.returnComment).toBeNull();
    expect((await stored(foreign))?.returnComment).toBeNull();
  });
});

describe("return and reapproval lifecycle", () => {
  test("empty comments cannot reset approval, while returning clears provenance and keeps feedback until reapproval", async () => {
    const id = await seedEntry();
    await approveFor([id]);
    for (const comment of ["", "   ", "\t\n"]) {
      expect(await returnFor([id], comment)).toMatchObject({ code: 400 });
      expect((await stored(id))?.status).toBe("approved");
    }
    expect(await returnFor([id], "Please clarify the work")).toEqual({
      results: [{ id, status: "returned" }],
    });
    const returned = await stored(id);
    expect(returned).toMatchObject({
      status: "draft",
      approvedByUserId: null,
      approvedAt: null,
      returnedByUserId: ids.userA2,
      returnComment: "Please clarify the work",
      returnedAt: expect.any(Date),
    });
    await updateTimeEntry.handler(
      asTestRaw<UpdateCtx>({
        ...context(ids.userA1),
        workspaceId: ids.wsA2,
        recordAuditEvent: createAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: ids.wsA2,
          userId: ids.userA1,
          request: new Request("https://example.test/update"),
          server: null,
        }),
        body: { id, narrative: "Clarified work" },
      }),
    );
    expect(await stored(id)).toEqual(
      expect.objectContaining({
        narrative: "Clarified work",
        returnComment: "Please clarify the work",
        returnedAt: returned?.returnedAt,
      }),
    );
    // A returned draft goes back through its timekeeper before approval.
    expect(await approveFor([id])).toEqual({
      results: [{ id, status: "refused", reason: "not_submitted" }],
    });
    expect(await submitFor(ids.userA1)).toEqual({
      results: [{ id, status: "submitted" }],
    });
    expect(await stored(id)).toMatchObject({
      status: "submitted",
      returnComment: "Please clarify the work",
    });
    expect(await approveFor([id])).toEqual({
      results: [{ id, status: "approved" }],
    });
    expect(await stored(id)).toMatchObject({
      returnComment: null,
      returnedAt: null,
      returnedByUserId: null,
    });
  });
});

describe("returning several entries at once", () => {
  test("one call returns each eligible entry with the same reason, audits each, and refuses the rest per entry", async () => {
    const submitted = await seedEntry();
    const approved = await seedEntry({ status: "approved" });
    const neverSubmitted = await seedEntry({ status: "draft" });
    const otherApprover = await seedEntry({ approverUserId: ids.userAdmin });
    const running = await seedEntry({ timerStartedAt: START });
    const billed = await seedEntry({ status: "billed" });
    const before = new Date();

    expect(
      await returnFor(
        [submitted, approved, neverSubmitted, otherApprover, running, billed],
        "  Split the call from the drafting  ",
      ),
    ).toEqual({
      results: [
        { id: submitted, status: "returned" },
        { id: approved, status: "returned" },
        { id: neverSubmitted, status: "refused", reason: "not_submitted" },
        { id: otherApprover, status: "refused", reason: "not_approver" },
        { id: running, status: "refused", reason: "running_timer" },
        { id: billed, status: "refused", reason: "wrong_status" },
      ],
    });
    for (const id of [submitted, approved]) {
      const row = await stored(id);
      expect(row).toMatchObject({
        status: "draft",
        approvedAt: null,
        approvedByUserId: null,
        returnedByUserId: ids.userA2,
        returnComment: "Split the call from the drafting",
      });
      expect(row?.returnedAt?.getTime()).toBeGreaterThanOrEqual(
        before.getTime(),
      );
    }
    expect((await stored(neverSubmitted))?.status).toBe("draft");
    expect((await stored(neverSubmitted))?.returnComment).toBeNull();
    for (const [id, status] of [
      [otherApprover, "submitted"],
      [running, "submitted"],
      [billed, "billed"],
    ] as const) {
      expect(await stored(id)).toMatchObject({ status, returnComment: null });
    }
    const audited = async () =>
      await db
        .select({
          resourceId: auditLogs.resourceId,
          userId: auditLogs.userId,
          workspaceId: auditLogs.workspaceId,
        })
        .from(auditLogs)
        .where(
          inArray(auditLogs.resourceId, [
            submitted,
            approved,
            neverSubmitted,
            otherApprover,
            running,
            billed,
          ]),
        );
    const logs = await audited();
    expect(logs.map(({ resourceId }) => resourceId).toSorted()).toEqual(
      [submitted, approved].toSorted(),
    );
    for (const log of logs) {
      expect(log).toMatchObject({ userId: ids.userA2, workspaceId: ids.wsA2 });
    }

    // Repeating the return changes nothing and audits nothing more.
    const returnedAt = (await stored(submitted))?.returnedAt;
    expect(
      await returnFor(
        [submitted, approved],
        "Split the call from the drafting",
      ),
    ).toEqual({
      results: [
        { id: submitted, status: "returned" },
        { id: approved, status: "returned" },
      ],
    });
    expect((await stored(submitted))?.returnedAt).toEqual(returnedAt);
    expect(await audited()).toHaveLength(2);
  });

  test("an owner returns entries no one is assigned to approve; their timekeeper cannot", async () => {
    const unassigned = await seedEntry({ approverUserId: null });
    expect(
      await returnFor([unassigned], "Add the client reference", ids.userA1),
    ).toEqual({
      results: [{ id: unassigned, status: "refused", reason: "not_approver" }],
    });
    expect((await stored(unassigned))?.status).toBe("submitted");
    expect(
      await returnFor(
        [unassigned],
        "Add the client reference",
        ids.userAdmin,
        "owner",
      ),
    ).toEqual({ results: [{ id: unassigned, status: "returned" }] });
    expect(await stored(unassigned)).toMatchObject({
      status: "draft",
      returnedByUserId: ids.userAdmin,
    });
  });
});

describe("approval queue pages", () => {
  test("bounds default and requested pages while retaining a continuation cursor", async () => {
    await seedEntry();
    await seedEntry();
    for (const limit of [undefined, 4]) {
      const page = await withTenantActionSizePolicy(
        { requestBytes: 512, responseBytes: 512, pageSize: 1 },
        async () =>
          await listFor({
            from: DAY,
            to: DAY,
            ...(limit === undefined ? {} : { limit }),
          }),
      );
      expect(page).toHaveProperty("items");
      if (!("items" in page)) {
        return;
      }
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).not.toBeNull();
    }
  });

  test("filters assigned drafts by date, member, and matter while preserving logged and billed minutes", async () => {
    const first = await seedEntry();
    const second = await seedEntry();
    await seedEntry({ approverUserId: ids.userA1 });
    await seedEntry({ status: "approved" });
    await seedEntry({
      dateWorked: Temporal.PlainDate.from(DAY).subtract({ days: 1 }).toString(),
    });
    await seedEntry({
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      userId: ids.userB1,
    });
    const query = {
      from: DAY,
      to: DAY,
      member: ids.userA1,
      matter: ids.wsA2,
      limit: 1,
    };
    const page = await listFor(query);
    if (!("items" in page) || !page.nextCursor) {
      throw new Error(`unexpected queue page: ${JSON.stringify(page)}`);
    }
    expect(page.items).toHaveLength(1);
    expect(page.items.at(0)).toMatchObject({
      durationMinutes: 37,
      billedMinutes: 42,
      approverUserId: ids.userA2,
    });
    const next = await listFor({ ...query, cursor: page.nextCursor });
    if (!("items" in next)) {
      throw new Error(`unexpected next page: ${JSON.stringify(next)}`);
    }
    expect(next.nextCursor).toBeNull();
    expect(
      [...page.items, ...next.items].map((row) => row.id).toSorted(),
    ).toEqual([first, second].toSorted());
  });

  test("only admins include null-assignee entries", async () => {
    const id = await seedEntry({ approverUserId: null });
    expect(await listFor({ from: DAY, to: DAY })).toMatchObject({ items: [] });
    const adminPage = await listFor(
      { from: DAY, to: DAY },
      ids.userAdmin,
      "owner",
    );
    if (!("items" in adminPage)) {
      throw new Error(`unexpected admin page: ${JSON.stringify(adminPage)}`);
    }
    expect(adminPage.items.map((row) => row.id)).toContain(id);
  });
});

describe("which work an approver can approve", () => {
  test("submitted work and their own drafts, never unpriced, undescribed or future work", async () => {
    const tomorrow = Temporal.Now.plainDateISO("UTC")
      .add({ days: 1 })
      .toString();
    const cases = [
      ["submitted work", {}, "approved"],
      [
        "the approver's own draft",
        { status: "draft", userId: ids.userA2 },
        "approved",
      ],
      ["another's draft", { status: "draft" }, "not_submitted"],
      ["billed work", { status: "billed" }, "wrong_status"],
      [
        "billable client work without a price",
        { billable: true, currency: UNPRICED_TIME_ENTRY_CURRENCY },
        "unpriced",
      ],
      [
        "client work that is not billable",
        { billable: false, currency: UNPRICED_TIME_ENTRY_CURRENCY },
        "approved",
      ],
      ["work without a narrative", { narrative: "  " }, "invalid_entry"],
      ["work dated ahead", { dateWorked: tomorrow }, "invalid_entry"],
    ] as const satisfies readonly (readonly [
      string,
      Parameters<typeof seedEntry>[0],
      string,
    ])[];
    const seeded: {
      name: string;
      outcome: string;
      id: SafeId<"timeEntry">;
    }[] = [];
    for (const [name, overrides, outcome] of cases) {
      seeded.push({ name, outcome, id: await seedEntry(overrides) });
    }
    const result = await approveFor(seeded.map(({ id }) => id));
    if (!("results" in result)) {
      throw new Error(`unexpected approval: ${JSON.stringify(result)}`);
    }
    expect(
      result.results.map((row, index) => [
        seeded.at(index)?.name,
        row.status === "refused" ? row.reason : row.status,
      ]),
    ).toEqual(seeded.map(({ name, outcome }) => [name, outcome]));
    // Refused work keeps the status it had.
    for (const [index, [, overrides, outcome]] of cases.entries()) {
      const before = "status" in overrides ? overrides.status : "submitted";
      const id = seeded.at(index)?.id;
      expect(id && (await stored(id))?.status).toBe(
        outcome === "approved" ? "approved" : before,
      );
    }
  });
});

describe("approval lifecycle guards", () => {
  test("a locked month refuses approval and return without changing entries", async () => {
    const id = await seedEntry();
    const approvedId = await seedEntry({ status: "approved" });
    const date = Temporal.PlainDate.from(DAY);
    await db
      .update(organizationSettings)
      .set({
        timeLockedThroughMonth: date.with({ day: date.daysInMonth }).toString(),
      })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await approveFor([id])).toMatchObject({
      results: [{ id, status: "refused", reason: "time_period_locked" }],
    });
    expect(await returnFor([approvedId], "Please revise")).toEqual({
      results: [
        { id: approvedId, status: "refused", reason: "time_period_locked" },
      ],
    });
    expect((await stored(id))?.status).toBe("submitted");
    expect((await stored(approvedId))?.status).toBe("approved");
  });

  test("both private running projections and legacy running timestamps block own and other entries", async () => {
    const own = await seedEntry({ userId: ids.userA2, timerStartedAt: START });
    const other = await seedEntry({ userId: ids.userA1 });
    const timerId = createSafeId<"timeTimer">();
    await db.insert(timeTimers).values({
      id: timerId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      workspaceId: ids.wsA2,
      legacyTimeEntryId: other,
      state: "running",
      startedAt: START,
      lastResumedAt: START,
    });
    timerIds.push(timerId);
    expect(
      await createScopedDb(
        db,
        [ids.wsA2],
        ids.orgA,
        ids.userA2,
      )((tx) => tx.select().from(timeTimers)),
    ).toEqual([]);
    const result = await approveFor([own, other]);
    if (!("results" in result)) {
      throw new Error(`unexpected running result: ${JSON.stringify(result)}`);
    }
    expect(result.results).toHaveLength(2);
    expect(
      result.results.every(
        (row) => row.status === "refused" && row.reason === "running_timer",
      ),
    ).toBe(true);
    expect((await stored(own))?.status).toBe("submitted");
    expect((await stored(other))?.status).toBe("submitted");
  });
});

// PGlite has one backend, so verify held locks rather than starting a second transaction.
const pgLocks = pgTable("pg_locks", {
  locktype: text("locktype"),
  mode: text("mode"),
  relation: integer("relation"),
  pid: integer("pid"),
  granted: boolean("granted"),
});

describe("approval policy serialization", () => {
  const policyCheckingContext = () => {
    const ctx = context();
    const safeDb: SafeDb = async (run, retry) =>
      await asTestRaw<SafeDb>(ctx.safeDb)(async (tx) => {
        const result = await run(tx);
        const heldPolicyLocks = await tx
          .select({ mode: pgLocks.mode })
          .from(pgLocks)
          .where(
            and(
              eq(pgLocks.locktype, "relation"),
              eq(pgLocks.mode, "RowShareLock"),
              eq(pgLocks.granted, true),
              sql`${pgLocks.relation} = 'organization_settings'::regclass`,
              sql`${pgLocks.pid} = pg_backend_pid()`,
            ),
          );
        expect(heldPolicyLocks).toHaveLength(1);
        return result;
      }, retry);
    return {
      ...ctx,
      // Admission is resolved up front so every safeDb run is the policy-locked mutation.
      featureAccessSnapshot: enrolledTimeBillingSnapshot({
        userId: ctx.user.id,
        organizationId: ctx.session.activeOrganizationId,
      }),
      safeDb,
    };
  };

  test("approval and return retain the month policy lock until the mutation commits", async () => {
    const id = await seedEntry();
    const approved = await approve.handler(
      asTestRaw<ApproveCtx>({
        ...policyCheckingContext(),
        body: { ids: [id] },
      }),
    );
    expect(approved).toEqual({ results: [{ id, status: "approved" }] });
    const returned = await returnEntry.handler(
      asTestRaw<ReturnCtx>({
        ...policyCheckingContext(),
        body: { ids: [id], comment: "Revise" },
      }),
    );
    expect(returned).toEqual({ results: [{ id, status: "returned" }] });
  });

  test("an absent policy is initialized with unchanged effective defaults", async () => {
    const saved = await db.query.organizationSettings.findFirst({
      where: { organizationId: { eq: ids.orgA } },
    });
    await db
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA));
    const id = await seedEntry();
    try {
      expect(
        await approve.handler(
          asTestRaw<ApproveCtx>({
            ...context(),
            body: { ids: [id] },
          }),
        ),
      ).toEqual({ results: [{ id, status: "approved" }] });
      const initialized = await db.query.organizationSettings.findFirst({
        where: { organizationId: { eq: ids.orgA } },
      });
      expect(initialized).toMatchObject(DEFAULT_TIME_POLICY);
    } finally {
      await db
        .delete(organizationSettings)
        .where(eq(organizationSettings.organizationId, ids.orgA));
      if (saved) {
        await db.insert(organizationSettings).values(saved);
      }
    }
  });
});

test("one approval batch reconciles each client matter independently and excludes unpriced internal work", async () => {
  const firstMatter = createSafeId<"workspace">();
  const secondMatter = createSafeId<"workspace">();
  const matters = [firstMatter, secondMatter];
  await db.insert(workspaces).values(
    matters.map((id) => ({
      id,
      organizationId: ids.orgA,
      name: "Approval cap test",
      reference: id,
    })),
  );
  capWorkspaceIds.push(...matters);
  await db.insert(billingArrangements).values([
    {
      workspaceId: firstMatter,
      organizationId: ids.orgA,
      mode: "hourly",
      currency: "USD",
      capAmount: cents(10_000),
      alertThresholdBps: 8000,
    },
    {
      workspaceId: secondMatter,
      organizationId: ids.orgA,
      mode: "hourly",
      currency: "USD",
      capAmount: cents(20_000),
      alertThresholdBps: 8000,
    },
  ]);
  const first = await seedEntry({
    workspaceId: firstMatter,
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(10_000),
    billable: true,
  });
  const second = await seedEntry({
    workspaceId: secondMatter,
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(10_000),
    billable: true,
  });
  const internal = await seedEntry({
    activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
    workspaceId: null,
    billable: false,
    noCharge: false,
    billedMinutes: 0,
    rateAtEntry: cents(0),
    currency: UNPRICED_TIME_ENTRY_CURRENCY,
  });
  const ctx = {
    ...context(ids.userAdmin, "owner"),
    safeDb: createSafeDb(db, matters, ids.orgA, ids.userAdmin),
    scopedDb: createScopedDb(db, matters, ids.orgA, ids.userAdmin),
    getActiveWorkspaceIds: async () => matters,
    body: { ids: [first, internal, second] },
  };
  expect(await approve.handler(asTestRaw<ApproveCtx>(ctx))).toEqual({
    results: [
      { id: first, status: "approved" },
      { id: internal, status: "approved" },
      { id: second, status: "approved" },
    ],
  });
  const states = await db
    .select()
    .from(billingArrangements)
    .where(inArray(billingArrangements.workspaceId, matters));
  expect(states.find((row) => row.workspaceId === firstMatter)).toMatchObject({
    capState: "above",
    thresholdState: "above",
    currencyState: "matched",
    crossingSequence: 2,
  });
  expect(states.find((row) => row.workspaceId === secondMatter)).toMatchObject({
    capState: "below",
    thresholdState: "below",
    currencyState: "matched",
    crossingSequence: 0,
  });
  const crossings = await db
    .select()
    .from(auditLogs)
    .where(inArray(auditLogs.workspaceId, matters));
  expect(
    crossings.filter(
      (row) => row.metadata?.["event"] === "billing_cap_crossed",
    ),
  ).toHaveLength(2);
  const internalAudit = await db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, internal));
  expect(internalAudit).toHaveLength(1);
  expect(internalAudit.at(0)).toMatchObject({ workspaceId: null });
  expect(await approve.handler(asTestRaw<ApproveCtx>(ctx))).toMatchObject({
    results: ctx.body.ids.map((id) => ({ id, status: "approved" })),
  });
  expect(
    await db
      .select()
      .from(auditLogs)
      .where(inArray(auditLogs.workspaceId, matters)),
  ).toHaveLength(crossings.length);

  // Returned work no longer counts towards its matter's cap.
  expect(
    await returnEntry.handler(
      asTestRaw<ReturnCtx>({
        ...ctx,
        body: { ids: [first, internal], comment: "Please split the hearing" },
      }),
    ),
  ).toEqual({
    results: [
      { id: first, status: "returned" },
      { id: internal, status: "returned" },
    ],
  });
  expect(
    await db.query.billingArrangements.findFirst({
      where: { workspaceId: { eq: firstMatter } },
      columns: { capState: true, thresholdState: true },
    }),
  ).toEqual({ capState: "below", thresholdState: "below" });
});

describe("internal work approvals", () => {
  const seedInternal = async (
    overrides: Partial<Omit<typeof timeEntries.$inferInsert, "id">> = {},
  ) =>
    await seedEntry({
      activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
      workspaceId: null,
      billable: false,
      noCharge: false,
      billedMinutes: 0,
      rateAtEntry: cents(0),
      currency: UNPRICED_TIME_ENTRY_CURRENCY,
      ...overrides,
    });

  test("assigned approvers can list, approve, and return internal work with no matter audit attribution", async () => {
    const id = await seedInternal();
    const page = await listFor({ from: DAY, to: DAY });
    if (!("items" in page)) {
      throw new Error(`unexpected internal queue: ${JSON.stringify(page)}`);
    }
    expect(page.items).toHaveLength(1);
    expect(page.items.at(0)).toMatchObject({
      id,
      activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
      workspaceId: null,
      durationMinutes: 37,
      billedMinutes: 0,
    });
    expect(await listFor({ matter: ids.wsA2 })).toMatchObject({ items: [] });
    expect(await approveFor([id])).toEqual({
      results: [{ id, status: "approved" }],
    });
    expect(await returnFor([id], "Clarify internal activity")).toEqual({
      results: [{ id, status: "returned" }],
    });
    expect(await stored(id)).toMatchObject({
      workspaceId: null,
      billable: false,
      billedMinutes: 0,
      rateAtEntry: cents(0),
      returnComment: "Clarify internal activity",
      approvedAt: null,
    });
    const logs = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, id));
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log).toMatchObject({
        userId: ids.userA2,
        organizationId: ids.orgA,
        workspaceId: null,
      });
    }
  });

  test("internal visibility stays with its owner and approvers, including admins, inside its tenant", async () => {
    const assigned = await seedInternal();
    const unassigned = await seedInternal({ approverUserId: null });
    const foreign = await seedInternal({
      organizationId: ids.orgB,
      userId: ids.userB1,
    });
    const otherMember = await createSafeDb(
      db,
      [],
      ids.orgA,
      ids.userA2,
    )((tx) =>
      tx
        .select({ id: timeEntries.id })
        .from(timeEntries)
        .where(inArray(timeEntries.id, [assigned, unassigned, foreign])),
    );
    expect(otherMember.isOk() && otherMember.value).toEqual([{ id: assigned }]);
    const owner = await createSafeDb(
      db,
      [],
      ids.orgA,
      ids.userA1,
    )((tx) =>
      tx
        .select({ id: timeEntries.id })
        .from(timeEntries)
        .where(inArray(timeEntries.id, [assigned, unassigned, foreign])),
    );
    expect(owner.isOk() && owner.value.map(({ id }) => id).toSorted()).toEqual(
      [assigned, unassigned].toSorted(),
    );
    expect(await approveFor([unassigned, foreign])).toMatchObject({
      results: [
        { id: unassigned, status: "refused", reason: "not_found" },
        { id: foreign, status: "refused", reason: "not_found" },
      ],
    });
    expect(await approveFor([unassigned], ids.userAdmin, "owner")).toEqual({
      results: [{ id: unassigned, status: "approved" }],
    });
    expect((await stored(foreign))?.status).toBe("submitted");
  });

  test("internal approvals still refuse locked months", async () => {
    const id = await seedInternal();
    const date = Temporal.PlainDate.from(DAY);
    await db
      .update(organizationSettings)
      .set({
        timeLockedThroughMonth: date.with({ day: date.daysInMonth }).toString(),
      })
      .where(eq(organizationSettings.organizationId, ids.orgA));
    expect(await approveFor([id])).toMatchObject({
      results: [{ id, status: "refused", reason: "time_period_locked" }],
    });
    expect((await stored(id))?.status).toBe("submitted");
  });
});

describe("approval with a credential narrowed below its owner's role", () => {
  const key = (
    role: "member" | "owner",
    permissions: PermissionInput,
  ): AuthorizedMemberRole =>
    authorizedMemberRole({
      role,
      credential: { type: "attenuated", permissions },
    });
  const approveWith = async (
    selected: SafeId<"timeEntry">[],
    actor: SafeId<"user">,
    memberRole: AuthorizedMemberRole,
  ) =>
    await approve.handler(
      asTestRaw<ApproveCtx>({
        ...context(
          actor,
          roleForDisplay(memberRole) === "owner" ? "owner" : "member",
        ),
        memberRole,
        body: { ids: selected },
      }),
    );

  test("an owner's read-only key approves nobody else's entry; the approve grant does", async () => {
    const unassigned = await seedEntry({ approverUserId: null });

    expect(
      await approveWith(
        [unassigned],
        ids.userAdmin,
        key("owner", { timeEntry: ["read"] }),
      ),
    ).toMatchObject({ results: [{ id: unassigned, status: "refused" }] });
    expect(await stored(unassigned)).toMatchObject({
      status: "submitted",
      approvedByUserId: null,
    });

    expect(
      await approveWith(
        [unassigned],
        ids.userAdmin,
        key("owner", { timeEntry: ["read", "approve"] }),
      ),
    ).toEqual({ results: [{ id: unassigned, status: "approved" }] });
  });

  test("the assigned approver's key needs update to approve its own queue", async () => {
    const assigned = await seedEntry();

    expect(
      await approveWith(
        [assigned],
        ids.userA2,
        key("member", { timeEntry: ["read"] }),
      ),
    ).toMatchObject({ results: [{ id: assigned, status: "refused" }] });
    expect((await stored(assigned))?.status).toBe("submitted");

    expect(
      await approveWith(
        [assigned],
        ids.userA2,
        key("member", { timeEntry: ["read", "update"] }),
      ),
    ).toEqual({ results: [{ id: assigned, status: "approved" }] });
  });
});
