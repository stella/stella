import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import {
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  usageAllocations,
  usageEntitlements,
  usageEvents,
  usagePolicies,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { allocateUsage, recordUsageEvent } from "@/api/lib/usage/usage-ledger";
import { NO_TOKENS_REPORTED } from "@/api/lib/usage/usage-model-call";

const PERIOD = {
  start: new Date("2026-01-01T00:00:00.000Z"),
  end: new Date("2099-01-01T00:00:00.000Z"),
};
const GRANTED_UNITS = 5;

type BindUsagePolicyOptions = {
  organizationId: SafeId<"organization">;
  priceBasis: (typeof usagePolicies.$inferInsert)["priceBasis"];
};

/** Binds the organization to a policy of its own; resolves to its removal. */
const bindUsagePolicy = async ({
  organizationId,
  priceBasis,
}: BindUsagePolicyOptions): Promise<() => Promise<void>> => {
  const usagePolicyId = createSafeId<"usagePolicy">();
  await rootDb.insert(usagePolicies).values({
    id: usagePolicyId,
    policyKey: `limits_${Bun.randomUUIDv7()}`,
    displayName: "Usage limits fixture",
    monthlyUsageUnits: GRANTED_UNITS,
    priceBasis,
  });
  await rootDb.insert(usageEntitlements).values({
    id: createSafeId<"usageEntitlement">(),
    organizationId,
    usagePolicyId,
    status: "active",
    seats: 1,
    currentPeriodStart: PERIOD.start,
    currentPeriodEnd: PERIOD.end,
    source: "manual",
  });
  return async () => {
    await rootDb
      .delete(usageEntitlements)
      .where(eq(usageEntitlements.usagePolicyId, usagePolicyId));
    await rootDb
      .delete(usagePolicies)
      .where(eq(usagePolicies.id, usagePolicyId));
  };
};

/**
 * Grants the organization units on the deployment's models and spends them
 * all. Resolves to the removal of the policy and of both ledger rows.
 */
export const spendManagedBudget = async ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}): Promise<() => Promise<void>> => {
  const unbind = await bindUsagePolicy({ organizationId, priceBasis: "flat" });
  const idempotencyKey = `limits_${Bun.randomUUIDv7()}`;
  const allocationId = await rootDb.transaction(async (tx) => {
    const allocated = await allocateUsage({
      tx,
      organizationId,
      units: GRANTED_UNITS,
      reason: "manual",
      sourceType: "admin",
      sourceRef: null,
      period: PERIOD,
    });
    await recordUsageEvent({
      tx,
      organizationId,
      workspaceId: null,
      userId,
      actionType: "chat",
      modelTask: "chat",
      modelCall: {
        provider: "anthropic",
        requestedModelId: "claude-sonnet-4-6",
        answeredModelId: undefined,
        tokens: NO_TOKENS_REPORTED,
      },
      unitsConsumed: GRANTED_UNITS,
      serviceTier: "standard",
      isByok: false,
      idempotencyKey,
    });
    return allocated.status === "allocated"
      ? allocated.id
      : panic(`The budget was not granted: ${allocated.status}`);
  });
  return async () => {
    await rootDb
      .delete(usageEvents)
      .where(eq(usageEvents.idempotencyKey, idempotencyKey));
    await rootDb
      .delete(usageAllocations)
      .where(eq(usageAllocations.id, allocationId));
    await unbind();
  };
};

/**
 * Leaves AI work to the organization's assigned members, of which it has
 * none. Read only while `FEATURE_ORG_ACCESS_STATE` is on. Resolves to the
 * removal of the policy that asks for a seat.
 */
export const requireAssignedSeats = async (
  organizationId: SafeId<"organization">,
): Promise<() => Promise<void>> => {
  await rootDb
    .update(organizationAccessStates)
    .set({
      state: ORGANIZATION_ACCESS_STATE.evaluationPeriod,
      evaluationStartedAt: sql`now() - interval '1 day'`,
      evaluationEndsAt: sql`now() + interval '30 days'`,
    })
    .where(eq(organizationAccessStates.organizationId, organizationId));
  return await bindUsagePolicy({ organizationId, priceBasis: "per_seat" });
};
