import { and, eq } from "drizzle-orm";

import { BILLING_STATUS, timeEntries } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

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
};

const seedTimeEntries = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  scopedRead,
  readEvents,
  context,
}: BillingWorkflow) => {
  const entryId = createSafeId<"timeEntry">();
  const neighborId = createSafeId<"timeEntry">();
  const work = {
    organizationId,
    workspaceId,
    userId,
    dateWorked: "2026-01-02",
    timezoneId: "UTC",
  };
  await db
    .insert(timeEntries)
    .values([entryId, neighborId].map((id) => ({ ...work, ...draft, id })));
  const addApproved = async () => {
    const approvedId = createSafeId<"timeEntry">();
    const approved = {
      ...draft,
      status: BILLING_STATUS.APPROVED,
      approvedByUserId: userId,
      approvedAt: new Date("2026-01-03T08:30:00Z"),
    };
    await db
      .insert(timeEntries)
      .values({ ...work, ...approved, id: approvedId });
    return { approvedId, approved };
  };
  const read = async () =>
    await scopedRead(async (tx) => {
      const rows = await tx
        .select({
          id: timeEntries.id,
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
  return { context, read, entryId, neighborId, userId, draft, addApproved };
};

export const withTimeEntryWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedTimeEntries>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "time-entries", async (fixture) => {
    await run(await seedTimeEntries(fixture));
  });
