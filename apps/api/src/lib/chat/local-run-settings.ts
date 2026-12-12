import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { organizationSettings } from "@/api/db/schema";
import { desktopAIActionPolicyOf } from "@/api/lib/ai-execution/desktop-ai-actions";
import type { SafeId } from "@/api/lib/branded-types";
import { localRunApprovalCeilingOf } from "@/api/lib/chat/local-run-approval-ceiling";
import { localRunNetworkPolicyOf } from "@/api/lib/chat/local-run-network-policy";

const readinessColumns = {
  desktopAIActions: organizationSettings.desktopAIActions,
  localRunMaxApprovalMode: organizationSettings.localRunMaxApprovalMode,
};

/**
 * Reads the three organization settings that govern starting a local run
 * (desktop AI policy, approval ceiling, and network policy) in a single
 * scoped transaction and snapshot.
 */
export const readLocalRunSettings = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) =>
  (
    await safeDb((tx) =>
      tx
        .select({
          ...readinessColumns,
          localRunNetworkMode: organizationSettings.localRunNetworkMode,
          localRunNetworkDomains: organizationSettings.localRunNetworkDomains,
        })
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId))
        .limit(1),
    )
  ).map((rows) => {
    const row = rows.at(0);

    return {
      policy: desktopAIActionPolicyOf(row),
      maxApprovals: localRunApprovalCeilingOf(row),
      network: localRunNetworkPolicyOf(row),
    };
  });

/**
 * Reads the narrower organization settings needed for desktop runner readiness
 * (desktop AI policy and approval ceiling) in a single scoped transaction.
 */
export const readLocalRunReadinessSettings = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) =>
  (
    await safeDb((tx) =>
      tx
        .select(readinessColumns)
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId))
        .limit(1),
    )
  ).map((rows) => {
    const row = rows.at(0);

    return {
      policy: desktopAIActionPolicyOf(row),
      maxApprovals: localRunApprovalCeilingOf(row),
    };
  });
