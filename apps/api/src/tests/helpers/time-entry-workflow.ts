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
  await db.insert(timeEntries).values(
    [entryId, neighborId].map((id) => ({
      ...draft,
      id,
      organizationId,
      workspaceId,
      userId,
      dateWorked: "2026-01-02",
      timezoneId: "UTC",
      billable: true,
    })),
  );
  const read = async () =>
    await scopedRead(async (tx) => {
      const rows = await tx
        .select({
          id: timeEntries.id,
          status: timeEntries.status,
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
  return { context, read, entryId, neighborId, userId, draft };
};

export const withTimeEntryWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedTimeEntries>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "time-entries", async (fixture) => {
    await run(await seedTimeEntries(fixture));
  });
