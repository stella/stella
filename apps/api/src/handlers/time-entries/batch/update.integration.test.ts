import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { user as authUser } from "@/api/db/auth-schema";
import {
  BILLING_STATUS,
  featureEnrolments,
  timeEntries,
  timeTimers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { interceptSafeDb } from "@/api/tests/helpers/intercept-safe-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import batchUpdate from "./update";

setDefaultTimeout(120_000);
const ids = createTestIds();
let db: TestDatabase;
const createdEntryIds: (typeof timeEntries.$inferSelect.id)[] = [];
const START = new Date("2026-09-01T10:00:00Z");
type BatchContext = Parameters<typeof batchUpdate.handler>[0];

beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);

  await db
    .update(authUser)
    .set({ emailVerified: true })
    .where(inArray(authUser.id, [ids.userAdmin]));
  await db
    .insert(featureEnrolments)
    .values([
      {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        featureId: "time-billing",
      },
    ])
    .onConflictDoNothing();
});
beforeEach(async () => {
  await db.delete(timeTimers).where(eq(timeTimers.organizationId, ids.orgA));
  if (createdEntryIds.length > 0) {
    await db
      .delete(timeEntries)
      .where(inArray(timeEntries.id, createdEntryIds.splice(0)));
  }
});
afterAll(async () => {
  await releaseTestDb();
});

const createEntry = async (timer: "none" | "running" | "stopped" = "none") => {
  const id = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    id,
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    workspaceId: ids.wsA2,
    dateWorked: "2026-09-01",
    timezoneId: "UTC",
    durationMinutes: 30,
    billedMinutes: 30,
    narrative: "Recorded work",
    rateAtEntry: cents(0),
    currency: "USD",
    billable: false,
    timerStartedAt: timer === "none" ? null : START,
    timerStoppedAt: timer === "stopped" ? START : null,
  });
  createdEntryIds.push(id);
  return id;
};

const runBatch = async (
  body: BatchContext["body"],
  events: AuditEvent[] = [],
) =>
  await batchUpdate.handler(
    asTestRaw<BatchContext>({
      request: new Request("https://example.test/time-entries/batch", {
        method: "PATCH",
      }),
      route: "/v1/time-entries/:workspaceId/batch" satisfies ApiRoutePath,
      body,
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      workspaceId: ids.wsA2,
      safeDb: createSafeDb(db, [ids.wsA2], ids.orgA, ids.userAdmin),
      scopedDb: createScopedDb(db, [ids.wsA2], ids.orgA, ids.userAdmin),
      recordAuditEvent: (async (_tx, event) => {
        events.push(...(Array.isArray(event) ? event : [event]));
      }) satisfies BatchContext["recordAuditEvent"],
    }),
  );

const readEntry = async (id: typeof timeEntries.$inferSelect.id) =>
  (await db.select().from(timeEntries).where(eq(timeEntries.id, id))).at(0);

test("approval records its actor and time, clears return provenance, and revert clears approval provenance", async () => {
  const id = await createEntry();
  await db
    .update(timeEntries)
    .set({
      returnedByUserId: ids.userA1,
      returnedAt: START,
      returnComment: "Clarify recorded work",
    })
    .where(eq(timeEntries.id, id));
  const events: AuditEvent[] = [];
  const before = new Date();
  expect(await runBatch({ ids: [id], action: "approve" }, events)).toEqual({
    updated: 1,
  });
  const approved = await readEntry(id);
  expect(approved).toMatchObject({
    status: BILLING_STATUS.APPROVED,
    approvedByUserId: ids.userAdmin,
    returnedByUserId: null,
    returnedAt: null,
    returnComment: null,
  });
  expect(approved?.approvedAt?.getTime()).toBeGreaterThanOrEqual(
    before.getTime(),
  );
  expect(approved?.approvedAt?.getTime()).toBeLessThanOrEqual(Date.now());
  expect(
    await runBatch({ ids: [id], action: "revert_to_draft" }, events),
  ).toEqual({ updated: 1 });
  expect(await readEntry(id)).toMatchObject({
    status: BILLING_STATUS.DRAFT,
    approvedByUserId: null,
    approvedAt: null,
  });
  expect(events).toHaveLength(2);
  expect(events.at(0)?.changes).toHaveProperty("status", {
    old: BILLING_STATUS.DRAFT,
    new: BILLING_STATUS.APPROVED,
  });
  expect(events.at(1)?.changes).toHaveProperty("status", {
    old: BILLING_STATUS.APPROVED,
    new: BILLING_STATUS.DRAFT,
  });
});

test("approval audits each entry's own previous status: submitted, or the caller's draft", async () => {
  const submittedId = await createEntry();
  await db
    .update(timeEntries)
    .set({ status: BILLING_STATUS.SUBMITTED })
    .where(eq(timeEntries.id, submittedId));
  const draftId = await createEntry();
  const events: AuditEvent[] = [];
  expect(
    await runBatch({ ids: [submittedId, draftId], action: "approve" }, events),
  ).toEqual({ updated: 2 });
  const statusChange = (id: string) =>
    events.find((event) => event.resourceId === id)?.changes;
  expect(statusChange(submittedId)).toHaveProperty("status", {
    old: BILLING_STATUS.SUBMITTED,
    new: BILLING_STATUS.APPROVED,
  });
  expect(statusChange(draftId)).toHaveProperty("status", {
    old: BILLING_STATUS.DRAFT,
    new: BILLING_STATUS.APPROVED,
  });
});

test("approval accepts stopped legacy timers and paused linked timers despite a persisted start timestamp", async () => {
  const stoppedId = await createEntry("stopped");
  expect((await readEntry(stoppedId))?.timerStartedAt).toEqual(
    expect.any(Date),
  );
  expect(await runBatch({ ids: [stoppedId], action: "approve" })).toEqual({
    updated: 1,
  });
  expect(await readEntry(stoppedId)).toMatchObject({
    status: BILLING_STATUS.APPROVED,
  });
  await db.delete(timeEntries).where(eq(timeEntries.id, stoppedId));
  const pausedId = await createEntry("running");
  const timerId = createSafeId<"timeTimer">();
  await db.insert(timeTimers).values({
    id: timerId,
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    workspaceId: ids.wsA2,
    legacyTimeEntryId: pausedId,
    state: "paused",
    startedAt: START,
    lastResumedAt: null,
  });
  expect((await readEntry(pausedId))?.timerStartedAt).toEqual(expect.any(Date));
  expect(await runBatch({ ids: [pausedId], action: "approve" })).toEqual({
    updated: 1,
  });
  expect(await readEntry(pausedId)).toMatchObject({
    status: BILLING_STATUS.APPROVED,
  });
});

test("approval refuses its actor's direct and projected running timers without approving any selected row", async () => {
  const readyId = await createEntry();
  const directId = await createEntry("running");
  const projectedId = await createEntry();
  await db.insert(timeTimers).values({
    id: createSafeId<"timeTimer">(),
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    workspaceId: ids.wsA2,
    legacyTimeEntryId: projectedId,
    state: "running",
    startedAt: START,
    lastResumedAt: START,
  });
  for (const runningId of [directId, projectedId]) {
    const events: AuditEvent[] = [];
    const result = await runBatch(
      { ids: [readyId, runningId], action: "approve" },
      events,
    );
    expect(result).toBeInstanceOf(HttpStatusResponse);
    if (result instanceof HttpStatusResponse) {
      expect(result.code).toBe(400);
      expect(result.response).toMatchObject({
        message: "Stop running timers before approval",
      });
    }
    expect(await readEntry(runningId)).toMatchObject({
      status: BILLING_STATUS.DRAFT,
      approvedByUserId: null,
      approvedAt: null,
    });
    expect(await readEntry(readyId)).toMatchObject({
      status: BILLING_STATUS.DRAFT,
    });
    expect(events).toEqual([]);
  }
});

test("every batch action preserves billed and written-off entries and their approval provenance", async () => {
  const billedId = await createEntry();
  const writtenOffId = await createEntry();
  await db
    .update(timeEntries)
    .set({
      status: BILLING_STATUS.BILLED,
      approvedByUserId: ids.userAdmin,
      approvedAt: START,
    })
    .where(eq(timeEntries.id, billedId));
  await db
    .update(timeEntries)
    .set({ status: BILLING_STATUS.WRITTEN_OFF })
    .where(eq(timeEntries.id, writtenOffId));
  const before = [await readEntry(billedId), await readEntry(writtenOffId)];
  const actions = [
    "approve",
    "revert_to_draft",
    "mark_billable",
    "mark_non_billable",
  ] as const satisfies readonly BatchContext["body"]["action"][];
  const events: AuditEvent[] = [];
  for (const action of actions) {
    expect(
      await runBatch({ ids: [billedId, writtenOffId], action }, events),
    ).toEqual({
      updated: 0,
    });
    expect([await readEntry(billedId), await readEntry(writtenOffId)]).toEqual(
      before,
    );
  }
  expect(events).toEqual([]);
});

/**
 * A builder that runs `before` once, right before the statement it builds is
 * executed: a write another request commits between this action's lock and
 * its update, which the update would otherwise see.
 */
/** Narrows a proxied member to a callable that can be bound to its owner. */
const isCallable = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

const runningFirst = (before: () => Promise<void>, builder: object): object =>
  new Proxy(builder, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property === "then" && typeof value === "function") {
        return async (
          onFulfilled?: (result: unknown) => unknown,
          onRejected?: (error: unknown) => unknown,
        ) => {
          await before();
          const settled: unknown = await Reflect.apply(value, target, [
            onFulfilled,
            onRejected,
          ]);
          return settled;
        };
      }
      return typeof value === "function"
        ? (...args: unknown[]) => {
            const next: unknown = Reflect.apply(value, target, args);
            return typeof next === "object" && next !== null
              ? runningFirst(before, next)
              : next;
          }
        : value;
    },
  });

test("approval updates only the entries it locked and checked, never one moved into the matter since", async () => {
  const lockedId = await createEntry();
  // The caller's own draft on another matter, with no narrative: approving it
  // would skip the narrative check.
  const movedId = createSafeId<"timeEntry">();
  await db.insert(timeEntries).values({
    id: movedId,
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    workspaceId: ids.wsA1,
    dateWorked: "2026-09-01",
    timezoneId: "UTC",
    durationMinutes: 30,
    billedMinutes: 30,
    narrative: "",
    rateAtEntry: cents(0),
    currency: "USD",
    billable: false,
  });
  createdEntryIds.push(movedId);
  const base = createSafeDb(db, [ids.wsA1, ids.wsA2], ids.orgA, ids.userAdmin);
  let moved = false;
  const safeDb = interceptSafeDb(
    base,
    (run) => async (fn, retry) =>
      await run(async (tx) => {
        const moveIn = async () => {
          if (moved) {
            return;
          }
          moved = true;
          await tx
            .update(timeEntries)
            .set({ workspaceId: ids.wsA2 })
            .where(eq(timeEntries.id, movedId));
        };
        const watched = new Proxy(tx, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (property === "execute") {
              return async (query: Parameters<typeof tx.execute>[0]) => {
                const statement =
                  typeof query === "string"
                    ? query
                    : new PgDialect().sqlToQuery(query.getSQL()).sql;
                if (/^\s*UPDATE "time_entries"\s/u.test(statement)) {
                  await moveIn();
                }
                return await target.execute(query);
              };
            }
            if (property === "update" && typeof value === "function") {
              return (table: unknown) =>
                table === timeEntries
                  ? runningFirst(moveIn, Reflect.apply(value, target, [table]))
                  : (Reflect.apply(value, target, [table]) as unknown);
            }
            return isCallable(value) ? value.bind(target) : value;
          },
        });
        return await fn(watched);
      }, retry),
  );
  const events: AuditEvent[] = [];
  const result = await batchUpdate.handler(
    asTestRaw<BatchContext>({
      request: new Request("https://example.test/time-entries/batch", {
        method: "PATCH",
      }),
      route: "/v1/time-entries/:workspaceId/batch" satisfies ApiRoutePath,
      body: { ids: [lockedId, movedId], action: "approve" },
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      workspaceId: ids.wsA2,
      safeDb,
      scopedDb: createScopedDb(db, [ids.wsA2], ids.orgA, ids.userAdmin),
      recordAuditEvent: (async (_tx, event) => {
        events.push(...(Array.isArray(event) ? event : [event]));
      }) satisfies BatchContext["recordAuditEvent"],
    }),
  );
  expect(moved).toBe(true);
  expect(result).toEqual({ updated: 1 });
  expect(await readEntry(lockedId)).toMatchObject({
    status: BILLING_STATUS.APPROVED,
  });
  expect(await readEntry(movedId)).toMatchObject({
    status: BILLING_STATUS.DRAFT,
    workspaceId: ids.wsA2,
  });
  expect(events.map(({ resourceId }) => resourceId)).toEqual([lockedId]);
});
