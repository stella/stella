import { and, eq } from "drizzle-orm";

import {
  BILLING_STATUS,
  TIME_ENTRY_SOURCE,
  timeEntries,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedTimeEntries = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  memberId,
  scopedRead,
  readEvents,
  context,
}: BillingWorkflow) => {
  const entryId = createSafeId<"timeEntry">();
  const neighborId = createSafeId<"timeEntry">();
  const draft = {
    status: BILLING_STATUS.DRAFT,
    approvedByUserId: null,
    approvedAt: null,
    billable: true,
    durationMinutes: 60,
    billedMinutes: 60,
    narrative: "Review draft",
    rateAtEntry: cents(12_000),
    currency: "USD",
    workItemId: null,
    organizationId,
    workspaceId,
    userId,
    dateWorked: "2026-01-02",
    timezoneId: "UTC",
    narrativeLanguage: null,
    taskCode: null,
    activityCode: null,
    source: TIME_ENTRY_SOURCE.MANUAL,
  };
  await db
    .insert(timeEntries)
    .values([entryId, neighborId].map((id) => ({ ...draft, id })));
  const addApproved = async () => {
    const approvedId = createSafeId<"timeEntry">();
    const approved = {
      ...draft,
      status: BILLING_STATUS.APPROVED,
      approvedByUserId: userId,
      approvedAt: new Date("2026-01-03T08:30:00Z"),
    };
    await db.insert(timeEntries).values({ ...approved, id: approvedId });
    return { approvedId, approved };
  };
  /** The member's own entries, handed in and waiting for the owner. */
  const addSubmitted = async () => {
    const submitted = {
      ...draft,
      userId: memberId,
      status: BILLING_STATUS.SUBMITTED,
    };
    const submittedId = createSafeId<"timeEntry">();
    const waitingId = createSafeId<"timeEntry">();
    await db
      .insert(timeEntries)
      .values([submittedId, waitingId].map((id) => ({ ...submitted, id })));
    return { submittedId, waitingId, submitted };
  };
  const read = async () =>
    await scopedRead(async (tx) => {
      const rows = await tx
        .select({
          id: timeEntries.id,
          organizationId: timeEntries.organizationId,
          workspaceId: timeEntries.workspaceId,
          userId: timeEntries.userId,
          dateWorked: timeEntries.dateWorked,
          timezoneId: timeEntries.timezoneId,
          narrativeLanguage: timeEntries.narrativeLanguage,
          taskCode: timeEntries.taskCode,
          activityCode: timeEntries.activityCode,
          source: timeEntries.source,
          status: timeEntries.status,
          approvedByUserId: timeEntries.approvedByUserId,
          approvedAt: timeEntries.approvedAt,
          billable: timeEntries.billable,
          durationMinutes: timeEntries.durationMinutes,
          billedMinutes: timeEntries.billedMinutes,
          narrative: timeEntries.narrative,
          rateAtEntry: timeEntries.rateAtEntry,
          currency: timeEntries.currency,
          workItemId: timeEntries.workItemId,
        })
        .from(timeEntries)
        .where(
          and(
            eq(timeEntries.organizationId, organizationId),
            eq(timeEntries.workspaceId, workspaceId),
          ),
        );
      return {
        entries: Object.fromEntries(
          rows.map(({ id, ...entry }) => [id, entry]),
        ),
        events: await readEvents(tx),
      };
    });
  /** `updatedAt` as the lists give it to whoever reads the entry now. */
  const versionOf = async (id: typeof entryId) => {
    const [row] = await db
      .select({ updatedAt: timeEntries.updatedAt })
      .from(timeEntries)
      .where(eq(timeEntries.id, id));
    return row?.updatedAt?.toISOString() ?? null;
  };
  const setStatus = async (
    id: typeof entryId,
    status: typeof timeEntries.$inferInsert.status,
  ) => {
    await db
      .update(timeEntries)
      .set({ status, updatedAt: new Date() })
      .where(eq(timeEntries.id, id));
  };
  return {
    versionOf,
    setStatus,
    db,
    organizationId,
    workspaceId,
    context,
    read,
    entryId,
    neighborId,
    userId,
    memberId,
    draft,
    addApproved,
    addSubmitted,
  };
};

export const withTimeEntryWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedTimeEntries>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "time-entries", async (fixture) => {
    await run(await seedTimeEntries(fixture));
  });
