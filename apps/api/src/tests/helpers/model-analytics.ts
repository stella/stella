import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

/** For model fixtures with no member ledger. */
export const testModelAnalytics = () =>
  createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    modelTier: MANAGED_MODEL_TIER.standard,
    feature: "test.generation",
    traceId: Bun.randomUUIDv7(),
    usageMetering: "no_member",
  });

export const testUsageMetering = () =>
  ({
    actionType: "chat",
    organizationId: toSafeId<"organization">("org_model_fixture"),
    userId: toSafeId<"user">("user_model_fixture"),
    workspaceId: noMatter("organization"),
    serviceTier: "standard",
    callId: Bun.randomUUIDv7(),
    safeDb: createScopedDbMock({
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => [{ id: "event" }],
          }),
        }),
      }),
    }).safeDb,
  }) as const;
