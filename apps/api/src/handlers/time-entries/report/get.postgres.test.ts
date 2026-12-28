import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import {
  TIME_ENTRY_REPORT_INTERNAL_ROW_ID,
  TIME_ENTRY_REPORT_NO_CLIENT_ROW_ID,
  TIME_ENTRY_REPORT_TOO_LARGE_CODE,
  type TimeEntryReportQuery,
} from "@stll/api-contract/time-entry-report";

import { member as authMember, user as authUser } from "@/api/db/auth-schema";
import { timeEntries, workspaceMembers, workspaces } from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { HttpStatusResponse } from "@/api/http/status";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import {
  seedTimeEntryReportScaling,
  type TimeEntryReportFixture,
} from "@/api/tests/read-scaling/time-entry-report";

import approvalQueue from "../approval-queue/list";
import report from "./get";

const query = {
  from: "2020-01-01",
  to: "2020-01-31",
  groupBy: "member",
  bucket: "day",
} satisfies TimeEntryReportQuery;
const read = async (
  fixture: TimeEntryReportFixture,
  overrides: Partial<TimeEntryReportQuery> = {},
  role: "owner" | "member" = "owner",
) => {
  const response = await report.handler(
    createTestHandlerContext<Parameters<typeof report.handler>[0]>({
      ...fixture.context,
      memberRole: sessionMemberRole(role),
      route: "/v1/time-entries/report",
      query: { ...query, ...overrides },
    }),
  );
  if (response instanceof HttpStatusResponse || !("rows" in response)) {
    return panic("Expected report response");
  }
  return response;
};

/** The queue /time/approvals reads, for the same person and range. */
const readQueue = async (fixture: TimeEntryReportFixture) => {
  const response = await approvalQueue.handler(
    createTestHandlerContext<Parameters<typeof approvalQueue.handler>[0]>({
      ...fixture.context,
      memberRole: sessionMemberRole("member"),
      route: "/v1/time-entries/approval-queue",
      query: { from: query.from, to: query.to },
    }),
  );
  if (response instanceof HttpStatusResponse || !("items" in response)) {
    return panic("Expected approval queue response");
  }
  return response;
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "team time report",
  () => {
    test("shows approvers the team and everyone else their own time, within tenant and matter boundaries", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          const fixture = await seedTimeEntryReportScaling(db, 10);
          const other = await seedTimeEntryReportScaling(db, 10);
          const approverId = mintAuthProviderId<"user">();
          try {
            await db.insert(authUser).values({
              id: approverId,
              name: "Approver on the matter",
              email: `${approverId}@example.test`,
              emailVerified: true,
            });
            await db.insert(authMember).values(
              [other.userId, approverId].map((userId) => ({
                id: mintAuthProviderIdValue(),
                organizationId: fixture.organizationId,
                userId,
                role: "member",
                createdAt: new Date("2020-01-01"),
              })),
            );
            // Only the approver is on the matter, so only they can decide it.
            await db
              .insert(workspaceMembers)
              .values({ workspaceId: fixture.workspaceId, userId: approverId });
            await db.insert(timeEntries).values(
              [
                { approverUserId: approverId, minutes: 99 },
                { approverUserId: other.userId, minutes: 60 },
              ].map(({ approverUserId, minutes }) => ({
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: fixture.workspaceId,
                userId: other.userId,
                approverUserId,
                dateWorked: "2020-01-15",
                timezoneId: "UTC",
                durationMinutes: minutes,
                billedMinutes: minutes,
                rateAtEntry: cents(1000),
                currency: "USD",
                narrative: "Colleague's time with another approver",
                status: "submitted" as const,
              })),
            );
            // Without approval access a member reports only their own time.
            expect(
              (await read(fixture, {}, "member")).summary.current
                .recordedMinutes,
            ).toBe(300);
            // An approver sees the colleague's time whoever approves it.
            const { current: owner, reviewableEntries } = (await read(fixture))
              .summary;
            expect(owner.recordedMinutes).toBe(459);
            // Both of the colleague's entries wait: one for its approver, the
            // other, whose approver is not on the matter, for the owner.
            expect(owner.pendingEntries).toBe(12);
            expect(owner.pendingWithOthers).toBe(1);
            expect(reviewableEntries).toBe(11);
            const inaccessible = {
              ...fixture,
              context: {
                ...fixture.context,
                user: { id: other.userId },
                featureAccessSnapshot: enrolledTimeBillingSnapshot({
                  organizationId: fixture.organizationId,
                  userId: other.userId,
                }),
                safeDb: createMembershipSafeDb(markRlsDatabase(db), {
                  organizationId: fixture.organizationId,
                  userId: other.userId,
                  serverValidatedWorkspaceIds: [],
                  featureAccessSnapshot: enrolledTimeBillingSnapshot({
                    organizationId: fixture.organizationId,
                    userId: other.userId,
                  }),
                }),
              },
            };
            expect((await read(inaccessible, {}, "member")).rows).toEqual([]);
            expect((await read(other)).summary.current.recordedMinutes).toBe(
              300,
            );
          } finally {
            await other.cleanup();
            await fixture.cleanup();
            await db.delete(authUser).where(eq(authUser.id, approverId));
          }
        },
      );
    }, 120_000); // timeout: exercises scoped report reads against two PostgreSQL tenants
    test("groups the same visible minutes by member, matter and client and compares equal periods", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const fixture = await seedTimeEntryReportScaling(
            openClient({ max: 1 }).db,
            10,
          );
          const secondUserId = mintAuthProviderId<"user">();
          const secondClientId = createSafeId<"contact">();
          const secondMatterId = createSafeId<"workspace">();
          try {
            await fixture.db.insert(authUser).values({
              id: secondUserId,
              name: "Second report member",
              email: `${secondUserId}@example.test`,
              emailVerified: true,
            });
            await fixture.db.insert(authMember).values({
              id: mintAuthProviderIdValue(),
              organizationId: fixture.organizationId,
              userId: secondUserId,
              role: "member",
              createdAt: new Date("2020-01-01"),
            });
            await insertOwnerContacts(fixture.db, [
              {
                id: secondClientId,
                organizationId: fixture.organizationId,
                type: "person",
                displayName: "Second report client",
              },
            ]);
            await fixture.db.insert(workspaces).values({
              id: secondMatterId,
              organizationId: fixture.organizationId,
              clientId: secondClientId,
              name: "Second report matter",
              color: "violet",
              reference: secondMatterId,
            });
            await fixture.db.insert(workspaceMembers).values([
              { workspaceId: secondMatterId, userId: fixture.userId },
              { workspaceId: secondMatterId, userId: secondUserId },
            ]);
            const visibleMatters = [fixture.workspaceId, secondMatterId];
            const reportFixture = {
              ...fixture,
              context: {
                ...fixture.context,
                getActiveWorkspaceIds: async () => visibleMatters,
                safeDb: createMembershipSafeDb(markRlsDatabase(fixture.db), {
                  organizationId: fixture.organizationId,
                  userId: fixture.userId,
                  serverValidatedWorkspaceIds: visibleMatters,
                  featureAccessSnapshot: fixture.context.featureAccessSnapshot,
                }),
              },
            };
            await fixture.db.insert(timeEntries).values([
              ...[
                {
                  userId: secondUserId,
                  dateWorked: "2020-01-18",
                  durationMinutes: 60,
                  status: "draft" as const,
                },
                {
                  userId: fixture.userId,
                  dateWorked: "2020-01-18",
                  durationMinutes: 15,
                  status: "submitted" as const,
                },
                {
                  userId: secondUserId,
                  dateWorked: "2019-12-15",
                  durationMinutes: 30,
                  status: "submitted" as const,
                },
              ].map((entry) => ({
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: secondMatterId,
                approverUserId: fixture.userId,
                timezoneId: "UTC",
                billedMinutes: entry.durationMinutes,
                rateAtEntry: cents(1000),
                currency: "EUR",
                narrative: "Second group work",
                ...entry,
              })),
              {
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: fixture.workspaceId,
                userId: fixture.userId,
                approverUserId: fixture.userId,
                dateWorked: "2019-12-31",
                timezoneId: "UTC",
                durationMinutes: 45,
                billedMinutes: 45,
                rateAtEntry: cents(1000),
                currency: "USD",
                narrative: "Previous work",
                status: "approved",
              },
              ...["USD", "EUR"].map((currency) => ({
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: fixture.workspaceId,
                userId: fixture.userId,
                approverUserId: fixture.userId,
                dateWorked: "2020-01-16",
                timezoneId: "UTC",
                durationMinutes: 10,
                billedMinutes: 1,
                rateAtEntry: cents(1000),
                currency,
                narrative: "Approved work",
                status: "approved" as const,
              })),
              {
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: fixture.workspaceId,
                userId: fixture.userId,
                approverUserId: fixture.userId,
                dateWorked: "2020-01-17",
                timezoneId: "UTC",
                durationMinutes: 20,
                billedMinutes: 20,
                rateAtEntry: cents(1000),
                currency: "USD",
                narrative: "No charge",
                noCharge: true,
                status: "approved",
              },
            ]);
            const member = await read(reportFixture);
            expect(
              member.rows
                .filter((row) => row.parentId === null)
                .reduce((sum, row) => sum + row.minutes, 0),
            ).toBe(415);
            expect(
              member.rows
                .filter((row) => row.parentId !== null)
                .reduce((sum, row) => sum + row.minutes, 0),
            ).toBe(415);
            expect(member.summary.current).toMatchObject({
              recordedMinutes: 415,
              billableMinutes: 395,
              pendingEntries: 11,
              pendingWithOthers: 0,
              activeMembers: 2,
            });
            // The colleague's entry of the period before is not counted.
            expect(member.summary.reviewableEntries).toBe(11);
            expect(member.summary.current.unbilledValues).toEqual(
              expect.arrayContaining([
                { currency: "USD", value: 17 },
                { currency: "EUR", value: 17 },
              ]),
            );
            expect(member.summary.current.unbilledValues).toHaveLength(2);
            expect(member.summary.previous).toEqual({
              recordedMinutes: 75,
              billableMinutes: 75,
              pendingEntries: 1,
              pendingWithOthers: 0,
              activeMembers: 2,
              unbilledValues: [{ currency: "USD", value: 750 }],
            });
            const groupedMembers = await read(reportFixture, {
              bucket: "month",
            });
            expect(
              groupedMembers.rows
                .filter((row) => row.parentId === null)
                .map(({ rowId, minutes }) => ({ rowId, minutes })),
            ).toEqual(
              expect.arrayContaining([
                { rowId: fixture.userId, minutes: 355 },
                { rowId: secondUserId, minutes: 60 },
              ]),
            );
            expect(
              groupedMembers.rows.filter((row) => row.parentId === null),
            ).toHaveLength(2);
            expect(
              groupedMembers.rows
                .filter((row) => row.parentId !== null)
                .map(({ parentId, matterId, minutes }) => ({
                  parentId,
                  matterId,
                  minutes,
                })),
            ).toEqual(
              expect.arrayContaining([
                {
                  parentId: fixture.userId,
                  matterId: fixture.workspaceId,
                  minutes: 340,
                },
                {
                  parentId: fixture.userId,
                  matterId: secondMatterId,
                  minutes: 15,
                },
                {
                  parentId: secondUserId,
                  matterId: secondMatterId,
                  minutes: 60,
                },
              ]),
            );
            expect(
              groupedMembers.rows.filter((row) => row.parentId !== null),
            ).toHaveLength(3);
            for (const groupBy of ["matter", "client"] as const) {
              const response = await read(reportFixture, {
                groupBy,
                bucket: "month",
              });
              expect(
                response.rows.map(({ rowId, minutes }) => ({ rowId, minutes })),
              ).toEqual(
                expect.arrayContaining([
                  {
                    rowId:
                      groupBy === "matter"
                        ? fixture.workspaceId
                        : fixture.clientId,
                    minutes: 340,
                  },
                  {
                    rowId:
                      groupBy === "matter" ? secondMatterId : secondClientId,
                    minutes: 75,
                  },
                ]),
              );
              expect(response.rows).toHaveLength(2);
              // What the row is drawn as: the matter's tile, the client's mark.
              expect(
                response.rows.find((row) => row.minutes === 75),
              ).toMatchObject(
                groupBy === "matter"
                  ? { matterColor: "violet", clientType: null }
                  : { matterColor: null, clientType: "person" },
              );
              expect(
                response.rows.reduce((sum, row) => sum + row.minutes, 0),
              ).toBe(415);
              expect(response.rows.every((row) => row.parentId === null)).toBe(
                true,
              );
            }
            expect(
              (await read(reportFixture, {}, "member")).summary.current
                .unbilledValues,
            ).toBeNull();
            for (const bucket of ["week", "month"] as const) {
              expect((await read(reportFixture, { bucket })).summary).toEqual(
                member.summary,
              );
            }
          } finally {
            await fixture.cleanup();
            await fixture.db
              .delete(authUser)
              .where(eq(authUser.id, secondUserId));
          }
        },
      );
    }, 120_000); // timeout: exercises grouping and billing projection against real PostgreSQL
    test("counts what an assigned approver's own queue lists, and names a person without a name by email", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const fixture = await seedTimeEntryReportScaling(
            openClient({ max: 1 }).db,
            10,
          );
          const approverId = mintAuthProviderId<"user">();
          const approverEmail = `${approverId}@example.test`;
          const ownEntries = [
            createSafeId<"timeEntry">(),
            createSafeId<"timeEntry">(),
          ];
          try {
            await fixture.db.insert(authUser).values({
              id: approverId,
              name: " ",
              email: approverEmail,
              emailVerified: true,
            });
            await fixture.db.insert(authMember).values({
              id: mintAuthProviderIdValue(),
              organizationId: fixture.organizationId,
              userId: approverId,
              role: "member",
              createdAt: new Date("2020-01-01"),
            });
            await fixture.db
              .insert(workspaceMembers)
              .values({ workspaceId: fixture.workspaceId, userId: approverId });
            const entry = {
              organizationId: fixture.organizationId,
              workspaceId: fixture.workspaceId,
              userId: fixture.userId,
              approverUserId: approverId,
              dateWorked: "2020-01-15",
              timezoneId: "UTC",
              durationMinutes: 20,
              billedMinutes: 20,
              rateAtEntry: cents(1000),
              currency: "USD",
              narrative: "Work to review",
              status: "submitted" as const,
            };
            await fixture.db.insert(timeEntries).values([
              { ...entry, id: createSafeId<"timeEntry">() },
              { ...entry, id: createSafeId<"timeEntry">() },
              // Outside the range: neither the report nor the queue has it.
              {
                ...entry,
                id: createSafeId<"timeEntry">(),
                dateWorked: "2019-12-15",
              },
              { ...entry, id: ownEntries[0], userId: approverId },
              // Waits for an owner or admin, who decides on unassigned time.
              {
                ...entry,
                id: ownEntries[1],
                userId: approverId,
                approverUserId: null,
              },
            ]);
            const featureAccessSnapshot = enrolledTimeBillingSnapshot({
              organizationId: fixture.organizationId,
              userId: approverId,
            });
            const approver = {
              ...fixture,
              context: {
                ...fixture.context,
                user: { id: approverId },
                featureAccessSnapshot,
                safeDb: createMembershipSafeDb(markRlsDatabase(fixture.db), {
                  organizationId: fixture.organizationId,
                  userId: approverId,
                  serverValidatedWorkspaceIds: [fixture.workspaceId],
                  featureAccessSnapshot,
                }),
              },
            };
            const withOwn = await read(approver, {}, "member");
            expect(withOwn.summary.reviewableEntries).toBe(3);
            const queue = await readQueue(approver);
            expect(queue.items).toHaveLength(3);
            expect(queue.pendingCount).toBe(3);
            expect(withOwn.summary.current).toMatchObject({
              recordedMinutes: 40,
              pendingEntries: 2,
              pendingWithOthers: 1,
            });
            expect(
              withOwn.rows.find((row) => row.parentId === null)?.rowName,
            ).toBe(approverEmail);

            await fixture.db
              .delete(timeEntries)
              .where(inArray(timeEntries.id, ownEntries));
            const withoutOwn = await read(approver, {}, "member");
            expect(withoutOwn.rows).toEqual([]);
            expect(withoutOwn.summary.reviewableEntries).toBe(2);
            expect((await readQueue(approver)).pendingCount).toBe(2);
          } finally {
            await fixture.cleanup();
            await fixture.db
              .delete(authUser)
              .where(eq(authUser.id, approverId));
          }
        },
      );
    }, 120_000); // timeout: exercises report and queue reads against real PostgreSQL
    test("keeps internal work apart from client matters that have no client", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const fixture = await seedTimeEntryReportScaling(
            openClient({ max: 1 }).db,
            10,
          );
          const clientlessMatterId = createSafeId<"workspace">();
          try {
            await fixture.db.insert(workspaces).values({
              id: clientlessMatterId,
              organizationId: fixture.organizationId,
              clientId: null,
              name: "Clientless report matter",
              reference: clientlessMatterId,
            });
            await fixture.db.insert(workspaceMembers).values({
              workspaceId: clientlessMatterId,
              userId: fixture.userId,
            });
            const visibleMatters = [fixture.workspaceId, clientlessMatterId];
            const reportFixture = {
              ...fixture,
              context: {
                ...fixture.context,
                getActiveWorkspaceIds: async () => visibleMatters,
                safeDb: createMembershipSafeDb(markRlsDatabase(fixture.db), {
                  organizationId: fixture.organizationId,
                  userId: fixture.userId,
                  serverValidatedWorkspaceIds: visibleMatters,
                  featureAccessSnapshot: fixture.context.featureAccessSnapshot,
                }),
              },
            };
            await fixture.db.insert(timeEntries).values([
              {
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: clientlessMatterId,
                userId: fixture.userId,
                approverUserId: fixture.userId,
                dateWorked: "2020-01-16",
                timezoneId: "UTC",
                durationMinutes: 40,
                billedMinutes: 40,
                rateAtEntry: cents(1000),
                currency: "USD",
                narrative: "Clientless matter work",
                status: "submitted",
              },
              {
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: null,
                activityGroup: TIME_ENTRY_ACTIVITY_GROUP.INTERNAL,
                userId: fixture.userId,
                dateWorked: "2020-01-17",
                timezoneId: "UTC",
                durationMinutes: 25,
                billedMinutes: 0,
                rateAtEntry: cents(0),
                currency: UNPRICED_TIME_ENTRY_CURRENCY,
                billable: false,
                narrative: "Internal work",
                status: "approved",
              },
            ]);
            const byClient = await read(reportFixture, {
              groupBy: "client",
              bucket: "month",
            });
            expect(
              byClient.rows.map(({ rowId, rowName, minutes }) => ({
                rowId,
                rowName,
                minutes,
              })),
            ).toEqual(
              expect.arrayContaining([
                {
                  rowId: fixture.clientId,
                  rowName: "Report client",
                  minutes: 300,
                },
                {
                  rowId: TIME_ENTRY_REPORT_NO_CLIENT_ROW_ID,
                  rowName: null,
                  minutes: 40,
                },
                {
                  rowId: TIME_ENTRY_REPORT_INTERNAL_ROW_ID,
                  rowName: null,
                  minutes: 25,
                },
              ]),
            );
            expect(byClient.rows).toHaveLength(3);
            const byMatter = await read(reportFixture, {
              groupBy: "matter",
              bucket: "month",
            });
            expect(
              byMatter.rows.map(({ rowId, minutes }) => ({ rowId, minutes })),
            ).toEqual(
              expect.arrayContaining([
                { rowId: fixture.workspaceId, minutes: 300 },
                { rowId: clientlessMatterId, minutes: 40 },
                { rowId: TIME_ENTRY_REPORT_INTERNAL_ROW_ID, minutes: 25 },
              ]),
            );
            expect(byMatter.rows).toHaveLength(3);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: exercises client grouping against real PostgreSQL
    test("bounds member and matter rows together by one bucket budget", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const fixture = await seedTimeEntryReportScaling(
            openClient({ max: 1 }).db,
            10,
          );
          // 28 members on each of 366 days: 10,248 member rows and as many
          // matter rows, each under the cap alone and over it together.
          const userIds = Array.from({ length: 28 }, () =>
            mintAuthProviderId<"user">(),
          );
          const year = { from: "2020-01-01", to: "2020-12-31" };
          try {
            await fixture.db.insert(authUser).values(
              userIds.map((id) => ({
                id,
                name: `Report member ${id}`,
                email: `${id}@example.test`,
                emailVerified: true,
              })),
            );
            await fixture.db.insert(authMember).values(
              userIds.map((userId) => ({
                id: mintAuthProviderIdValue(),
                organizationId: fixture.organizationId,
                userId,
                role: "member",
                createdAt: new Date("2020-01-01"),
              })),
            );
            const days = Array.from({ length: 366 }, (_, index) =>
              new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10),
            );
            const entries = userIds.flatMap((userId) =>
              days.map((dateWorked) => ({
                id: createSafeId<"timeEntry">(),
                organizationId: fixture.organizationId,
                workspaceId: fixture.workspaceId,
                userId,
                approverUserId: fixture.userId,
                dateWorked,
                timezoneId: "UTC",
                durationMinutes: 30,
                billedMinutes: 30,
                rateAtEntry: cents(1000),
                currency: "USD",
                narrative: "Year of work",
                status: "submitted" as const,
              })),
            );
            for (let start = 0; start < entries.length; start += 1000) {
              await fixture.db
                .insert(timeEntries)
                .values(entries.slice(start, start + 1000));
            }
            const respond = async (groupBy: TimeEntryReportQuery["groupBy"]) =>
              await report.handler(
                createTestHandlerContext<Parameters<typeof report.handler>[0]>({
                  ...fixture.context,
                  route: "/v1/time-entries/report",
                  query: { ...year, groupBy, bucket: "day" },
                }),
              );
            expect(await respond("member")).toMatchObject({
              code: 422,
              response: { code: TIME_ENTRY_REPORT_TOO_LARGE_CODE },
            });
            expect(
              (await read(fixture, { ...year, groupBy: "matter" })).rows,
            ).toHaveLength(366);
          } finally {
            await fixture.cleanup();
            await fixture.db
              .delete(authUser)
              .where(inArray(authUser.id, userIds));
          }
        },
      );
    }, 240_000); // timeout: seeds a year of entries for many members against real PostgreSQL
  },
);
