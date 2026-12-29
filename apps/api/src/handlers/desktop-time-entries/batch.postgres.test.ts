import { panic, Result } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";
import * as v from "valibot";

import type { DesktopTimeEntryBatch } from "@stll/api-contract/desktop-time-entries";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  auditLogs,
  organizationSettings,
  rateEntries,
  rateTables,
  timeEntries,
  workspaceMembers,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createInvoiceBodySchema } from "@/api/lib/billing/invoice-create-contract";
import {
  createDraftInvoice,
  createInvoiceInput,
} from "@/api/lib/billing/invoice-create-operation";
import { submitTimeEntries } from "@/api/lib/billing/time-entry-submission";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { announceResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { verifyWrite } from "@/api/tests/helpers/write-workflow";
import { desktopBatchUndoScalingScenario } from "@/api/tests/read-scaling/desktop-batch-undo";
import {
  type DesktopDayEntriesFixture,
  fixtureDesktopAccount,
  seedDesktopDayEntriesScaling,
} from "@/api/tests/read-scaling/desktop-day-entries";
import { writeScalingViolations } from "@/api/tests/read-scaling/measurement";

import { createDesktopTimeEntryBatchEndpoint } from "./batch";
import { createDesktopTimeEntryBatchStatusEndpoint } from "./batch-status";
import { createDesktopBatchUndoEndpoint } from "./batch-undo";

const testState = createTestState({ file: import.meta.path, config: env });

const DATE = "2020-02-03";
const SEEDED = 10;

type Session = {
  fixture: Pick<
    DesktopDayEntriesFixture,
    "db" | "organizationId" | "userId" | "workspaceId"
  >;
  db?: GatedTestDb;
  /** Runs once the request wrote everything and before it commits. */
  beforeCommit?: () => Promise<void>;
};

const accountOf = async (
  { fixture, db = fixture.db, beforeCommit }: Session,
  request: Request,
) => {
  const account = await fixtureDesktopAccount(fixture, { request, db });
  const scopedDb: ScopedDb = async (run) =>
    await account.scopedDb(async (tx) => {
      const result = await run(tx);
      await beforeCommit?.();
      return result;
    });
  return Result.ok({ ...account, scopedDb });
};

const requestTo = (route: ApiRoutePath) =>
  new Request(`https://example.test${route}`, { method: "PUT" });

const answerOf = <TResponse>(response: TResponse) =>
  response instanceof HttpStatusResponse
    ? { refused: response.code }
    : response;

const batchOf = (
  { workspaceId }: Session["fixture"],
  minutes: readonly number[],
): DesktopTimeEntryBatch => ({
  idempotencyKey: "review-of-the-day",
  entries: minutes.map((durationMinutes) => ({
    matterId: workspaceId,
    dateWorked: DATE,
    timezoneId: "Europe/Prague",
    durationMinutes,
    narrative: `Reviewed the lease for ${durationMinutes} minutes`,
    billable: false,
  })),
});

/** Records the reviewed day, as the desktop app sends it. */
const send = async (session: Session, body: DesktopTimeEntryBatch) => {
  const route = "/v1/desktop/time-entries/batch";
  const request = requestTo(route);
  const endpoint = createDesktopTimeEntryBatchEndpoint(
    async () => await accountOf(session, request),
  );
  return answerOf(
    await endpoint.handler(
      asTestRaw<Parameters<typeof endpoint.handler>[0]>({
        request,
        route,
        body,
        set: { headers: {} },
      }),
    ),
  );
};

/** Asks what became of the day, which calls it off unless it was recorded. */
const recover = async (session: Session, batch?: DesktopTimeEntryBatch) => {
  const route = "/v1/desktop/time-entries/batch/status";
  const request = requestTo(route);
  const endpoint = createDesktopTimeEntryBatchStatusEndpoint(
    async () => await accountOf(session, request),
  );
  return answerOf(
    await endpoint.handler(
      asTestRaw<Parameters<typeof endpoint.handler>[0]>({
        request,
        route,
        body: batch ?? { idempotencyKey: "review-of-the-day" },
        set: { headers: {} },
      }),
    ),
  );
};

const undo = async (
  session: Session,
  entryId: string,
  announce?: typeof announceResourceSetUpdates,
) => {
  const route = "/v1/desktop/time-entries/batch/undo";
  const request = requestTo(route);
  const endpoint = createDesktopBatchUndoEndpoint(
    async () => await accountOf(session, request),
    announce,
  );
  return answerOf(
    await endpoint.handler(
      asTestRaw<Parameters<typeof endpoint.handler>[0]>({
        request,
        route,
        body: { idempotencyKey: "review-of-the-day", entryId },
        set: { headers: {} },
      }),
    ),
  );
};

/** The day's minutes on the matter; each entry is audited, and nothing else. */
const recorded = async ({
  db,
  organizationId,
  workspaceId,
}: DesktopDayEntriesFixture) => {
  const day = await db
    .select({
      id: timeEntries.id,
      userId: timeEntries.userId,
      minutes: timeEntries.durationMinutes,
    })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.dateWorked, DATE),
      ),
    );
  const audited = await db
    .select({ id: auditLogs.resourceId })
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, organizationId));
  expect(audited.map(({ id }) => id).toSorted()).toEqual(
    day.map(({ id }) => String(id)).toSorted(),
  );
  // The member's other days on the matter are untouched.
  expect(
    await db.$count(
      timeEntries,
      and(
        eq(timeEntries.workspaceId, workspaceId),
        ne(timeEntries.dateWorked, DATE),
      ),
    ),
  ).toBe(SEEDED);
  return day;
};

const minutesOf = (day: Awaited<ReturnType<typeof recorded>>) =>
  day.map(({ minutes }) => minutes).toSorted((left, right) => left - right);

const COMMITTED_DAY = {
  entries: [
    {
      id: expect.any(String),
      matterId: expect.any(String),
      updatedAt: expect.any(String),
      undo: "available" as const,
    },
    {
      id: expect.any(String),
      matterId: expect.any(String),
      updatedAt: expect.any(String),
      undo: "available" as const,
    },
  ],
};

/** A member whose organization still takes time worked on {@link DATE}. */
const seedMember = async (db: GatedTestDb) => {
  const fixture = await seedDesktopDayEntriesScaling(db, SEEDED);
  await db.insert(organizationSettings).values({
    organizationId: fixture.organizationId,
    timeEditWindowDays: 100_000,
  });
  return fixture;
};

const databaseUrl = () =>
  process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "recording a reviewed day from the desktop",
  () => {
    beforeEach(() => {
      testState.setConfig("FEATURE_TIME_BILLING", true);
    });

    test("an inaccessible matter refuses Undo and restoring membership permits just the original draft", async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient();
        const fixture = await seedMember(db);
        try {
          const body = batchOf(fixture, [30, 45]);
          expect(await send({ fixture }, body)).toEqual(COMMITTED_DAY);
          const target =
            (await recorded(fixture)).find((row) => row.minutes === 30) ??
            panic("Missing draft");
          const { userId, workspaceId } = fixture;
          await db
            .delete(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                eq(workspaceMembers.userId, userId),
              ),
            );
          const route = "/v1/desktop/time-entries/batch/undo";
          const announcements: string[] = [];
          const endpoint = createDesktopBatchUndoEndpoint(
            async (request) => await accountOf({ fixture }, request),
            ({ organizationId }) => {
              announcements.push(organizationId);
            },
          );
          const input = () =>
            asTestRaw<Parameters<typeof endpoint.handler>[0]>({
              request: requestTo(route),
              route,
              body: { entryId: target.id, idempotencyKey: body.idempotencyKey },
              set: { headers: {} },
            });
          await verifyWrite(endpoint, async (verify) => {
            await verify({
              read: async () =>
                (
                  await db
                    .select({ minutes: timeEntries.durationMinutes })
                    .from(timeEntries)
                    .where(
                      and(
                        eq(timeEntries.workspaceId, workspaceId),
                        eq(timeEntries.dateWorked, DATE),
                      ),
                    )
                    .orderBy(timeEntries.durationMinutes)
                ).map((row) => row.minutes),
              before: [30, 45],
              refused: input(),
              refusal: {
                code: 404,
                response: {
                  code: "time_entry_not_found",
                  message: "Time entry not found",
                },
              },
              recover: async () => {
                expect(announcements).toHaveLength(0);
                await db
                  .insert(workspaceMembers)
                  .values({ workspaceId, userId });
              },
              retry: input(),
              success: { type: "removed" },
              after: [45],
            });
          });
        } finally {
          await fixture.cleanup();
        }
      });
    }, 120_000); // timeout: PostgreSQL refusal and recovery with a new desktop proof each time

    test("Undo announces the matter only after a committed removal", async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient();
        const fixture = await seedMember(db);
        try {
          expect(await send({ fixture }, batchOf(fixture, [30, 45]))).toEqual(
            COMMITTED_DAY,
          );
          const target =
            (await recorded(fixture)).find((row) => row.minutes === 30) ??
            panic("Missing draft");
          const events: Parameters<typeof announceResourceSetUpdates>[0][] = [];
          const announce: typeof announceResourceSetUpdates = (event) => {
            events.push(event);
          };
          const failed = await undo(
            {
              fixture,
              beforeCommit: async () => {
                throw new Error("Rollback before commit");
              },
            },
            target.id,
            announce,
          );
          expect(failed).toMatchObject({ refused: 500 });
          expect(events).toHaveLength(0);
          expect(minutesOf(await recorded(fixture))).toEqual([30, 45]);
          expect(
            await undo(
              {
                fixture,
                beforeCommit: async () => {
                  expect(events).toHaveLength(0);
                },
              },
              target.id,
              announce,
            ),
          ).toEqual({ type: "removed" });
          expect(events).toEqual([
            {
              realtime: timeEntryRealtimeUpdates,
              organizationId: fixture.organizationId,
              workspaceId: fixture.workspaceId,
              result: { type: "removed" },
            },
          ]);
          expect(await undo({ fixture }, target.id, announce)).toEqual({
            type: "already_removed",
          });
          expect(events).toHaveLength(1);
        } finally {
          await fixture.cleanup();
        }
      });
    }, 120_000); // timeout: real PostgreSQL rollback and retry

    test("Undo takes the same round trips as the number of drafts grows", async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const measure = async (size: number) => {
          const fixture = await seedDesktopDayEntriesScaling(db, size);
          try {
            return await desktopBatchUndoScalingScenario.measure(fixture);
          } finally {
            await fixture.cleanup();
          }
        };
        const small = await measure(10);
        const large = await measure(200);
        expect(
          writeScalingViolations({
            small,
            large,
            budget: { maxStatements: 32, maxTransactionRoundTrips: 2 },
          }),
        ).toEqual([]);
      });
    }, 120_000); // timeout: seeds two differently sized PostgreSQL matters

    test("simultaneous undos remove only the chosen line once and both forms of recovery report removal", async () => {
      await withContendingWriters(
        databaseUrl(),
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMember(observer.db);
          try {
            const body = batchOf(fixture, [30, 45]);
            expect(await send({ fixture }, body)).toEqual(COMMITTED_DAY);
            const target =
              (await recorded(fixture)).find((row) => row.minutes === 30) ??
              panic("Missing draft");
            let first: unknown;
            const second = await race(async ({ block }) => {
              first = await undo(
                {
                  fixture,
                  db: holder.db,
                  beforeCommit: async () =>
                    await block(
                      async () =>
                        await undo({ fixture, db: waiter.db }, target.id),
                    ),
                },
                target.id,
              );
            });
            expect(first).toEqual({ type: "removed" });
            expect(second).toEqual({ type: "already_removed" });
            expect(await undo({ fixture }, target.id)).toEqual({
              type: "already_removed",
            });
            const survivor =
              (
                await observer.db
                  .select({
                    id: timeEntries.id,
                    updatedAt: timeEntries.updatedAt,
                  })
                  .from(timeEntries)
                  .where(
                    and(
                      eq(timeEntries.workspaceId, fixture.workspaceId),
                      eq(timeEntries.dateWorked, DATE),
                    ),
                  )
              )[0] ?? panic("Missing survivor");
            const ids = {
              index: 1,
              id: survivor.id,
              matterId: fixture.workspaceId,
            };
            const removed = {
              type: "removed" as const,
              removedEntryIds: [target.id],
              remaining: [
                {
                  ...ids,
                  updatedAt: survivor.updatedAt?.toISOString(),
                  undo: "available" as const,
                },
              ],
            };
            expect(await send({ fixture }, body)).toEqual(removed);
            expect(await recover({ fixture })).toEqual({
              ...removed,
              remaining: [ids],
            });
            expect(await recover({ fixture }, body)).toEqual(removed);
            const day = await observer.db
              .select({ minutes: timeEntries.durationMinutes })
              .from(timeEntries)
              .where(
                and(
                  eq(timeEntries.workspaceId, fixture.workspaceId),
                  eq(timeEntries.dateWorked, DATE),
                ),
              );
            expect(day).toEqual([{ minutes: 45 }]);
            const events = await observer.db
              .select({ userId: auditLogs.userId, changes: auditLogs.changes })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.resourceId, target.id),
                  eq(auditLogs.action, "delete"),
                ),
              );
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({
              userId: fixture.userId,
              changes: { deleted: { old: { reason: "activity_undo" } } },
            });
            expect(JSON.stringify(events)).not.toContain("Reviewed the lease");
            expect(await undo({ fixture }, survivor.id)).toEqual({
              type: "removed",
            });
            expect(await recover({ fixture }, body)).toEqual({
              type: "removed",
              removedEntryIds: [target.id, survivor.id],
              remaining: [],
            });
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: observes the second PostgreSQL transaction waiting for the first

    for (const action of ["submit", "invoice"] as const) {
      test(`Undo waits for a concurrent ${action} and keeps its result`, async () => {
        await withContendingWriters(
          databaseUrl(),
          async ({ holder, waiter, observer, race }) => {
            const fixture = await seedMember(observer.db);
            const { userId, workspaceId, organizationId, db } = fixture;
            try {
              const rateTableId = createSafeId<"rateTable">();
              await db.insert(rateTables).values({
                id: rateTableId,
                organizationId,
                workspaceId,
                name: "Default",
                currency: "EUR",
                isDefault: true,
              });
              await db.insert(rateEntries).values({
                id: createSafeId<"rateEntry">(),
                workspaceId,
                rateTableId,
                userId,
                hourlyRate: cents(20_000),
                effectiveFrom: DATE,
              });
              const body = batchOf(fixture, [30]);
              const entry = body.entries[0] ?? panic("Missing submitted work");
              entry.billable = true;
              expect(await send({ fixture }, body)).toHaveProperty("entries");
              const target =
                (await recorded(fixture))[0] ?? panic("Missing draft");
              const request = requestTo("/v1/desktop/time-entries/batch");
              const account = await fixtureDesktopAccount(fixture, {
                request,
                db: holder.db,
              });
              const memberRole = sessionMemberRole("owner");
              const recordAuditEvent = createAuditRecorder({
                organizationId,
                userId,
                workspaceId,
                request,
                server: null,
              });
              const answer = await race(async ({ block }) => {
                await account.scopedDb(async (tx) => {
                  const submitted = await submitTimeEntries({
                    safeDb: safeDbFromScoped(async (run) => await run(tx)),
                    organizationId,
                    userId,
                    memberRole,
                    startDate: DATE,
                    endDate: DATE,
                    approve: action === "invoice",
                    recordAuditEvent,
                  });
                  expect(submitted.unwrap().unwrap().results).toEqual([
                    {
                      id: target.id,
                      status: action === "invoice" ? "approved" : "submitted",
                    },
                  ]);
                  if (action === "invoice") {
                    // An invoice requires approved work. While both changes are
                    // uncommitted the other writer still sees the original draft.
                    const invoice = await createDraftInvoice(tx, {
                      actorUserId: userId,
                      memberRole,
                      organizationId,
                      workspaceId,
                      recordAuditEvent,
                      body: createInvoiceInput(
                        v.parse(createInvoiceBodySchema, {
                          invoiceNumber: "TEST-17",
                          invoiceDate: DATE,
                          currency: "EUR",
                          timeEntryIds: [target.id],
                        }),
                      ),
                    });
                    expect(invoice.unwrap().entryCount).toBe(1);
                  }
                  await block(
                    async () =>
                      await undo({ fixture, db: waiter.db }, target.id),
                  );
                });
              });
              expect(answer).toEqual({ refused: 409 });
              const [retained] = await db
                .select({
                  status: timeEntries.status,
                  invoiceId: timeEntries.invoiceId,
                })
                .from(timeEntries)
                .where(eq(timeEntries.id, target.id));
              expect(retained).toEqual(
                action === "invoice"
                  ? { status: "billed", invoiceId: expect.any(String) }
                  : { status: "submitted", invoiceId: null },
              );
              expect(await recover({ fixture }, body)).toHaveProperty(
                "type",
                "committed",
              );
            } finally {
              await fixture.cleanup();
            }
          },
        );
      }, 120_000); // timeout: observes the PostgreSQL writer lock before allowing the workflow to commit
    }

    test("an edit holding the source row wins and Undo preserves the new version", async () => {
      await withContendingWriters(
        databaseUrl(),
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMember(observer.db);
          try {
            const body = batchOf(fixture, [30, 45]);
            expect(await send({ fixture }, body)).toEqual(COMMITTED_DAY);
            const target =
              (await recorded(fixture))[0] ?? panic("Missing draft");
            const answer = await race(async ({ block }) => {
              await holder.db.transaction(async (tx) => {
                await tx
                  .update(timeEntries)
                  .set({
                    narrative: "Later edit",
                  })
                  .where(eq(timeEntries.id, target.id));
                await block(
                  async () => await undo({ fixture, db: waiter.db }, target.id),
                );
              });
            });
            expect(answer).toEqual({ refused: 409 });
            expect(
              await observer.db
                .select({ text: timeEntries.narrative })
                .from(timeEntries)
                .where(eq(timeEntries.id, target.id)),
            ).toEqual([{ text: "Later edit" }]);
            expect(await send({ fixture }, body)).toEqual(COMMITTED_DAY);
            expect(minutesOf(await recorded(fixture))).toEqual([30, 45]);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: observes a PostgreSQL source-row lock wait

    test("a day sent twice at once is recorded once, and both answers name the same entries", async () => {
      await withContendingWriters(
        databaseUrl(),
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMember(observer.db);
          try {
            const body = batchOf(fixture, [30, 45]);
            let first: unknown;
            const second = await race(async ({ block }) => {
              first = await send(
                {
                  fixture,
                  db: holder.db,
                  beforeCommit: async () =>
                    await block(
                      async () => await send({ fixture, db: waiter.db }, body),
                    ),
                },
                body,
              );
            });
            expect(first).toEqual(COMMITTED_DAY);
            expect(second).toEqual(first);
            expect(minutesOf(await recorded(fixture))).toEqual([30, 45]);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: seeds a member and entries in real PostgreSQL

    test("asking about a day while it is being recorded answers with its entries and calls nothing off", async () => {
      await withContendingWriters(
        databaseUrl(),
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMember(observer.db);
          try {
            let sent: Awaited<ReturnType<typeof send>> | undefined;
            const asked = await race(async ({ block }) => {
              sent = await send(
                {
                  fixture,
                  db: holder.db,
                  beforeCommit: async () =>
                    await block(
                      async () =>
                        await recover(
                          { fixture, db: waiter.db },
                          batchOf(fixture, [30, 45]),
                        ),
                    ),
                },
                batchOf(fixture, [30, 45]),
              );
            });
            expect(sent).toEqual(COMMITTED_DAY);
            expect(asked).toHaveProperty("type", "committed");
            expect(asked).toHaveProperty("verification", "entries_matched");
            expect(asked).toMatchObject(sent ?? panic("The day was not sent"));
            expect(minutesOf(await recorded(fixture))).toEqual([30, 45]);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: seeds a member and entries in real PostgreSQL

    test("a day that arrives while it is being called off is refused and never recorded", async () => {
      await withContendingWriters(
        databaseUrl(),
        async ({ holder, waiter, observer, race }) => {
          const fixture = await seedMember(observer.db);
          try {
            const body = batchOf(fixture, [30, 45]);
            let asked: unknown;
            const late = await race(async ({ block }) => {
              asked = await recover({
                fixture,
                db: holder.db,
                beforeCommit: async () =>
                  await block(
                    async () => await send({ fixture, db: waiter.db }, body),
                  ),
              });
            });
            expect(asked).toEqual({ type: "cancelled" });
            expect(late).toEqual({ refused: 409 });
            expect(await recover({ fixture })).toEqual({ type: "cancelled" });
            expect(await send({ fixture }, body)).toEqual({ refused: 409 });
            expect(await recorded(fixture)).toEqual([]);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: seeds a member and entries in real PostgreSQL

    test("a recorded day answers again only as it was sent, for the member who sent it, while they are on the matter", async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const fixture = await seedMember(db);
        const colleagueId = mintAuthProviderId<"user">();
        try {
          await db.insert(user).values({
            id: colleagueId,
            name: "Colleague",
            email: `${colleagueId}@example.test`,
            emailVerified: true,
          });
          await db.insert(member).values({
            id: mintAuthProviderIdValue(),
            organizationId: fixture.organizationId,
            userId: colleagueId,
            role: "member",
            createdAt: new Date("2020-01-01T00:00:00Z"),
          });
          const colleague = { ...fixture, userId: colleagueId };
          const body = batchOf(fixture, [30, 45]);
          const first = await send({ fixture }, body);
          expect(first).toEqual(COMMITTED_DAY);
          expect(await send({ fixture }, body)).toEqual(first);
          expect(await send({ fixture }, batchOf(fixture, [30, 60]))).toEqual({
            refused: 409,
          });

          // The same key from a colleague is a day of their own, and only
          // once they are on the matter.
          expect(await send({ fixture: colleague }, body)).toEqual({
            refused: 404,
          });
          expect(minutesOf(await recorded(fixture))).toEqual([30, 45]);
          await db.insert(workspaceMembers).values({
            workspaceId: fixture.workspaceId,
            userId: colleagueId,
          });
          expect(await send({ fixture: colleague }, body)).toEqual(
            COMMITTED_DAY,
          );
          const both = await recorded(fixture);
          expect(minutesOf(both)).toEqual([30, 30, 45, 45]);
          expect(
            both.filter(({ userId }) => userId === colleagueId),
          ).toHaveLength(2);

          await db
            .delete(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, fixture.workspaceId),
                eq(workspaceMembers.userId, fixture.userId),
              ),
            );
          expect(await send({ fixture }, body)).toEqual({ refused: 404 });
          expect(await recover({ fixture }, body)).toEqual({ refused: 404 });
          const own = (await recorded(fixture)).filter(
            ({ userId }) => userId === fixture.userId,
          );
          expect(await recover({ fixture })).toEqual({
            type: "committed",
            entries: own
              .toSorted((a, b) => a.minutes - b.minutes)
              .map(({ id }) => ({ id, matterId: fixture.workspaceId })),
          });
          expect(await recorded(fixture)).toHaveLength(4);
        } finally {
          await fixture.cleanup();
          await db.delete(user).where(eq(user.id, colleagueId));
        }
      });
    }, 120_000); // timeout: seeds two members and entries in real PostgreSQL
  },
);
