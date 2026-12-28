import { panic, Result } from "better-result";
import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq, ne } from "drizzle-orm";

import type { DesktopTimeEntryBatch } from "@stll/api-contract/desktop-time-entries";
import { createTestState } from "@stll/test-state";

import { member, user } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  auditLogs,
  organizationSettings,
  timeEntries,
  workspaceMembers,
} from "@/api/db/schema";
import { env } from "@/api/env";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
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
import {
  type DesktopDayEntriesFixture,
  fixtureDesktopAccount,
  seedDesktopDayEntriesScaling,
} from "@/api/tests/read-scaling/desktop-day-entries";

import { createDesktopTimeEntryBatchEndpoint } from "./batch";
import { createDesktopTimeEntryBatchStatusEndpoint } from "./batch-status";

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
    },
    {
      id: expect.any(String),
      matterId: expect.any(String),
      updatedAt: expect.any(String),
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
