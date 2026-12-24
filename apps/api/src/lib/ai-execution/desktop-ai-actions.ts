import { panic, type Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  DEFAULT_DESKTOP_AI_ACTION_POLICY,
  type DesktopAIActionPolicy,
} from "@stll/api-contract/desktop-ai-actions";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ComputerAccess } from "@/api/lib/ai-execution/action-place";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runnerFeatureAccess } from "@/api/lib/desktop-runner/feature-access";
import type { RunOwner } from "@/api/lib/desktop-runner/store";

/** A settings row's policy; `preferred` for an organization without one. */
export const desktopAIActionPolicyOf = (
  row: { desktopAIActions: DesktopAIActionPolicy } | null | undefined,
): DesktopAIActionPolicy =>
  row?.desktopAIActions ?? DEFAULT_DESKTOP_AI_ACTION_POLICY;

const selectDesktopAIActionPolicy = async (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
) =>
  desktopAIActionPolicyOf(
    (
      await tx
        .select({ desktopAIActions: organizationSettings.desktopAIActions })
        .from(organizationSettings)
        .where(eq(organizationSettings.organizationId, organizationId))
        .limit(1)
    ).at(0),
  );

/**
 * Whether the organization's AI actions may run on its members' computers,
 * as stored now. An organization that never saved settings prefers them.
 */
export const readDesktopAIActionPolicy = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) =>
  await safeDb(
    async (tx) => await selectDesktopAIActionPolicy(tx, organizationId),
  );

/**
 * Whether AI actions may use this member's computers now: the organization
 * lets them, and the member turned on agents on their computer. The member's
 * side is the decision that lets a computer connect, read again here because
 * an open connection outlives the switch.
 */
export const readComputerAccess = async (
  safeDb: SafeDb,
  owner: RunOwner,
): Promise<Result<ComputerAccess, SafeDbError>> =>
  await safeDb(async (tx) => {
    const policy = await selectDesktopAIActionPolicy(tx, owner.organizationId);
    switch (policy) {
      case "off":
        return "organization_off";
      case "preferred":
        return (await runnerFeatureAccess({ db: tx })(owner))
          ? "allowed"
          : "feature_off";
      default:
        policy satisfies never;
        return panic("Unknown desktop AI action policy");
    }
  });

type UpdateDesktopAIActionPolicyOptions = {
  organizationId: SafeId<"organization">;
  policy: DesktopAIActionPolicy;
  recordAuditEvent: AuditRecorder;
};

/**
 * Set the organization's policy and audit the change with the value it
 * replaced. The write only lands on the value it read, so of two
 * administrators saving at once the later one is told the setting changed.
 * An action already running on a computer finishes there; the next one
 * follows the new policy.
 */
export const updateDesktopAIActionPolicy = async (
  tx: Transaction,
  {
    organizationId,
    policy,
    recordAuditEvent,
  }: UpdateDesktopAIActionPolicyOptions,
) => {
  await tx
    .insert(organizationSettings)
    .values({ id: createSafeId<"organizationSettings">(), organizationId })
    .onConflictDoNothing({ target: organizationSettings.organizationId });
  const previous = await selectDesktopAIActionPolicy(tx, organizationId);
  if (previous === policy) {
    return { type: "updated", policy } as const;
  }
  const written = await tx
    .update(organizationSettings)
    .set({ desktopAIActions: policy, updatedAt: new Date() })
    .where(
      and(
        eq(organizationSettings.organizationId, organizationId),
        eq(organizationSettings.desktopAIActions, previous),
      ),
    )
    .returning({ id: organizationSettings.id });
  if (written.length === 0) {
    return { type: "changed" } as const;
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    changes: { desktopAIActions: { old: previous, new: policy } },
  });
  return { type: "updated", policy } as const;
};
