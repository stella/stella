import type { SafeDb } from "@/api/db/safe-db-types";
import type { UsageEventLane } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";

type NoMatterReason =
  | "organization"
  | "personal"
  | "public_corpus"
  | "multiple_matters"
  | "unscoped_chat"
  | "unscoped_request";

export const noMatter = (reason: NoMatterReason) =>
  ({ type: "no_matter", reason }) as const;

export type UsageLane = UsageEventLane | "uncounted";

/** Only pool units affect the plan. Other budgets settle separately.
 * Activity outside all budgets keeps its raw amount without a lane debit. */
export const usageSettlement = (
  unitsConsumed: number,
  lane: UsageLane = "pool",
) => ({
  lane: lane === "uncounted" ? "pool" : lane,
  unitsConsumed: lane === "pool" ? unitsConsumed : 0,
});

export const uncountedUsage = (
  admission: ModelDispatchAdmission,
  safeDb: SafeDb,
  workspaceId: SafeId<"workspace"> | ReturnType<typeof noMatter>,
) =>
  admission.userId === null
    ? "no_member"
    : ({
        actionType: "chat",
        lane: "uncounted",
        organizationId: admission.organizationId,
        safeDb,
        serviceTier: "standard",
        userId: admission.userId,
        workspaceId,
      } as const);
