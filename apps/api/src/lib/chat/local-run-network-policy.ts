import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  LOCAL_RUN_DEFAULT_NETWORK_MODE,
  localRunNetworkHostsOf,
  type LocalRunNetworkMode,
  type LocalRunNetworkPolicy,
} from "@stll/api-contract/local-run-network";

import type { SafeDb } from "@/api/db/safe-db-types";
import { organizationSettings } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";

type StoredNetworkPolicy = {
  localRunNetworkMode: LocalRunNetworkMode;
  localRunNetworkDomains: string[];
};

/**
 * A settings row's network policy; no limit for an organization without one.
 * The database keeps hosts with an allowlist or ask mode and only with them.
 */
export const localRunNetworkPolicyOf = (
  row: StoredNetworkPolicy | null | undefined,
): LocalRunNetworkPolicy => {
  if (row === null || row === undefined) {
    return { mode: LOCAL_RUN_DEFAULT_NETWORK_MODE };
  }
  const mode = row.localRunNetworkMode;
  switch (mode) {
    case "allowlist":
    case "ask":
      return { mode, domains: row.localRunNetworkDomains };
    case "open":
    case "closed":
      return { mode };
    default:
      mode satisfies never;
      return panic("Unknown local run network mode");
  }
};

const storedColumns = {
  localRunNetworkMode: organizationSettings.localRunNetworkMode,
  localRunNetworkDomains: organizationSettings.localRunNetworkDomains,
};

/**
 * What the organization lets the coding agents on members' computers reach,
 * as stored now. An organization that never saved settings sets no limit.
 */
export const readLocalRunNetworkPolicy = async (
  safeDb: SafeDb,
  organizationId: SafeId<"organization">,
) =>
  (
    await safeDb(
      async (tx) =>
        await tx
          .select(storedColumns)
          .from(organizationSettings)
          .where(eq(organizationSettings.organizationId, organizationId))
          .limit(1),
    )
  ).map((rows) => localRunNetworkPolicyOf(rows.at(0)));

const samePolicy = (a: LocalRunNetworkPolicy, b: LocalRunNetworkPolicy) => {
  const aHosts = localRunNetworkHostsOf(a);
  const bHosts = localRunNetworkHostsOf(b);
  return (
    a.mode === b.mode &&
    aHosts.length === bHosts.length &&
    aHosts.every((domain, index) => bHosts[index] === domain)
  );
};

type UpdateLocalRunNetworkPolicyOptions = {
  organizationId: SafeId<"organization">;
  policy: LocalRunNetworkPolicy;
  recordAuditEvent: AuditRecorder;
  /** When the change is saved. */
  now: Date;
};

/**
 * Set the organization's network policy and audit the change with the
 * policy it replaced. The write only lands on the policy it read, so of two
 * administrators saving at once the later one is told the setting changed
 * rather than recording a replaced value it never saw. Runs already going
 * keep the policy they started with; the next turn carries the new one.
 */
export const updateLocalRunNetworkPolicy = async (
  tx: Transaction,
  {
    organizationId,
    policy,
    recordAuditEvent,
    now,
  }: UpdateLocalRunNetworkPolicyOptions,
) => {
  await tx
    .insert(organizationSettings)
    .values({ id: createSafeId<"organizationSettings">(), organizationId })
    .onConflictDoNothing({ target: organizationSettings.organizationId });
  const stored = (
    await tx
      .select(storedColumns)
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, organizationId))
      .limit(1)
  ).at(0);
  if (stored === undefined) {
    // The insert above leaves a row whether or not one was there.
    return panic("Organization settings row missing after its insert");
  }
  const previous = localRunNetworkPolicyOf(stored);
  if (samePolicy(previous, policy)) {
    return { type: "updated", policy } as const;
  }
  const previousDomains = stored.localRunNetworkDomains;
  const domains = [...localRunNetworkHostsOf(policy)];
  const written = await tx
    .update(organizationSettings)
    .set({
      localRunNetworkMode: policy.mode,
      localRunNetworkDomains: domains,
      updatedAt: now,
    })
    .where(
      and(
        eq(organizationSettings.organizationId, organizationId),
        eq(organizationSettings.localRunNetworkMode, previous.mode),
        // Arrays compare element by element, in order.
        sql`${organizationSettings.localRunNetworkDomains} = ARRAY[${sql.join(
          previousDomains.map((domain) => sql`${domain}`),
          sql`, `,
        )}]::text[]`,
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
    changes: {
      localRunNetworkMode: { old: previous.mode, new: policy.mode },
      localRunNetworkDomains: { old: previousDomains, new: domains },
    },
  });
  return { type: "updated", policy } as const;
};
