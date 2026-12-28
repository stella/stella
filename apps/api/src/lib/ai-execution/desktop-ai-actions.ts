import { panic, type Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  DEFAULT_DESKTOP_AI_ACTION_POLICY,
  type DesktopAIActionPolicy,
} from "@stll/api-contract/desktop-ai-actions";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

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
import {
  type FeatureAccessSnapshot,
  isFeatureAccessSnapshotForPrincipal,
  isFeatureEnabled,
} from "@/api/lib/feature-access/policy";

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
 * Whether AI actions may use a member's computers: the organization lets them,
 * and the member turned on agents on their computer, asked only then.
 */
const computerAccessUnder = async (
  policy: DesktopAIActionPolicy,
  agentsOn: () => boolean | Promise<boolean>,
): Promise<Exclude<ComputerAccess, "unreadable">> => {
  switch (policy) {
    case "off":
      return "organization_off";
    case "preferred":
      return (await agentsOn()) ? "allowed" : "feature_off";
    default:
      policy satisfies never;
      return panic("Unknown desktop AI action policy");
  }
};

/**
 * The access to this member's computers now. The member's side is the decision
 * that lets a computer connect, read again here because an open connection
 * outlives the switch.
 */
export const readComputerAccessIn = async (
  tx: Pick<Transaction, "select">,
  owner: RunOwner,
): Promise<Exclude<ComputerAccess, "unreadable">> =>
  await computerAccessUnder(
    await selectDesktopAIActionPolicy(tx, owner.organizationId),
    async () => await runnerFeatureAccess({ db: tx })(owner),
  );

/** The same access in a transaction of its own. */
export const readComputerAccess = async (
  safeDb: SafeDb,
  owner: RunOwner,
): Promise<Result<ComputerAccess, SafeDbError>> =>
  await safeDb(async (tx) => await readComputerAccessIn(tx, owner));

/** What a member's request has read before its handler runs. */
export type RequestComputerFacts = {
  /** From the organization's AI settings; null when those cannot be read. */
  desktopAIActions: DesktopAIActionPolicy | null;
  /** The member's feature decisions; absent for a caller that carries none. */
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
};

/**
 * The same access from what the member's request already read, without a query;
 * null when that does not say, or says it of someone other than the owner.
 */
export const requestComputerAccess = async (
  { desktopAIActions, featureAccessSnapshot }: RequestComputerFacts,
  owner: RunOwner,
): Promise<ComputerAccess | null> =>
  desktopAIActions === null ||
  featureAccessSnapshot === undefined ||
  !isFeatureAccessSnapshotForPrincipal(featureAccessSnapshot, owner)
    ? null
    : await computerAccessUnder(desktopAIActions, () =>
        isFeatureEnabled(
          featureAccessSnapshot,
          DESKTOP_RUNNER_FEATURE_ID,
          owner,
        ),
      );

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
