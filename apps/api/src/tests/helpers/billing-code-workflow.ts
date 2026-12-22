import { and, eq } from "drizzle-orm";

import { billingCodes, timeEntries } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedBillingCodes = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  scopedRead,
  readEvents,
  context,
}: BillingWorkflow) => {
  const activityId = createSafeId<"billingCode">();
  const taskId = createSafeId<"billingCode">();
  const entryId = createSafeId<"timeEntry">();
  // Task and activity codes have separate namespaces, even in one matter.
  const activity = {
    type: "activity",
    code: "A1",
    label: "Research",
    active: true,
  } as const;
  const task = { ...activity, type: "task", label: "Review" } as const;
  await db.insert(billingCodes).values([
    {
      id: activityId,
      organizationId,
      workspaceId,
      scope: "matter",
      ...activity,
    },
    { id: taskId, organizationId, workspaceId, scope: "matter", ...task },
  ]);
  const recorded = {
    id: entryId,
    taskCode: task.code,
    activityCode: activity.code,
    rateAtEntry: cents(12_000),
    currency: "USD",
  };
  await db.insert(timeEntries).values({
    ...recorded,
    organizationId,
    workspaceId,
    userId,
    dateWorked: "2026-01-02",
    timezoneId: "UTC",
    narrative: "Research lease terms",
    durationMinutes: 60,
    billedMinutes: 60,
  });
  const read = async () =>
    await scopedRead(async (tx) => {
      const codes = await tx
        .select({
          id: billingCodes.id,
          type: billingCodes.type,
          code: billingCodes.code,
          label: billingCodes.label,
          active: billingCodes.active,
        })
        .from(billingCodes)
        .where(
          and(
            eq(billingCodes.organizationId, organizationId),
            eq(billingCodes.workspaceId, workspaceId),
          ),
        );
      const entries = await tx
        .select({
          id: timeEntries.id,
          taskCode: timeEntries.taskCode,
          activityCode: timeEntries.activityCode,
          rateAtEntry: timeEntries.rateAtEntry,
          currency: timeEntries.currency,
        })
        .from(timeEntries)
        .where(
          and(
            eq(timeEntries.organizationId, organizationId),
            eq(timeEntries.workspaceId, workspaceId),
          ),
        );
      return {
        codes: Object.fromEntries(codes.map(({ id, ...code }) => [id, code])),
        entries,
        events: await readEvents(tx),
      };
    });
  const before = {
    codes: { [activityId]: activity, [taskId]: task },
    entries: [recorded],
    events: [],
  };
  const addActivity = async () => {
    const id = createSafeId<"billingCode">();
    const sibling = { ...activity, code: "A2", label: "Drafting" };
    await db.insert(billingCodes).values({
      id,
      organizationId,
      workspaceId,
      scope: "matter",
      ...sibling,
    });
    return { id, sibling };
  };
  return {
    context,
    read,
    activityId,
    taskId,
    userId,
    before,
    activity,
    addActivity,
  };
};

export const withBillingCodeWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedBillingCodes>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "billing-codes", async (fixture) => {
    await run(await seedBillingCodes(fixture));
  });

const seedFirmCodes = async (
  {
    db,
    context,
    organizationId,
    workspaceId,
    userId,
    readEvents,
    scopedRead,
  }: BillingWorkflow,
  matterContext: BillingWorkflow["context"],
) => {
  const matter = {
    id: createSafeId<"billingCode">(),
    workspaceId,
    type: "activity" as const,
    code: "A1",
    label: "Review",
    active: true,
    sortOrder: 0,
  };
  const firm = {
    ...matter,
    id: createSafeId<"billingCode">(),
    workspaceId: null,
  };
  await db.insert(billingCodes).values([
    { ...matter, organizationId, scope: "matter" },
    { ...firm, organizationId, scope: "organization" },
  ]);
  const read = async () =>
    await scopedRead(async (tx) => ({
      codes: new Set(
        await tx
          .select({
            id: billingCodes.id,
            workspaceId: billingCodes.workspaceId,
            type: billingCodes.type,
            code: billingCodes.code,
            label: billingCodes.label,
            active: billingCodes.active,
            sortOrder: billingCodes.sortOrder,
          })
          .from(billingCodes)
          .where(eq(billingCodes.organizationId, organizationId)),
      ),
      events: await readEvents(tx),
    }));
  return { context, matterContext, userId, read, firm, matter };
};
export const withFirmCodes = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedFirmCodes>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "firm-billing-codes",
    async (fixture, contextFor) =>
      await run(await seedFirmCodes(fixture, contextFor("billing-codes"))),
  );

export const duplicateBillingCode = {
  code: 409,
  response: {
    code: "billing_code_exists",
    message: "A billing code with this code already exists",
  },
};
