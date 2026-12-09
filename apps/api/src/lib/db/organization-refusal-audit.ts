import { and, eq, sql } from "drizzle-orm";

// The constants come from the contract: the owner connection's import graph,
// which background workers share, stays clear of request-bound auditing.
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import { auditLogs } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockOrganizationRefusalAudit,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";

/**
 * The audit of an organization policy refusing a member: the two-factor
 * requirement, and the AI assistant policy. Each policy records under its
 * own action, with the same window, so the log shows every member and
 * surface that was blocked without one row per request.
 */
export const ORGANIZATION_REFUSAL_POLICIES = {
  two_factor: {
    action: AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED,
    setting: "two_factor_policy",
  },
  ai_client: {
    action: AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED,
    setting: "ai_client_policy",
  },
} as const;

export type OrganizationRefusalPolicy =
  keyof typeof ORGANIZATION_REFUSAL_POLICIES;

/** One refusal audit per policy, member, organization and surface in this window. */
const ORGANIZATION_REFUSAL_AUDIT_WINDOW_SECONDS = 15 * 60;

export type OrganizationRefusal = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /**
   * Where the refusal happened: a member route, MCP, the organization
   * endpoints, an OAuth grant, or another credential boundary.
   */
  surface:
    | "route"
    | "mcp"
    | "organization_endpoint"
    | "oauth_grant"
    | "credential_lookup";
  /** What the caller presented. */
  credential: "session" | "app_token" | "credential" | "server";
};

export type OrganizationRefusalAuditDb = Pick<
  RootDatabase,
  "select" | "insert" | "update" | "delete" | "execute" | "transaction"
>;

/**
 * Records that an organization policy refused a member. A client that
 * keeps retrying is recorded once per window (concurrent refusals wait for
 * each other). `recordAuditEvent` describes the request or server work
 * that was refused.
 */
export const recordOrganizationRefusalAudit = async (
  db: OrganizationRefusalAuditDb,
  {
    policy,
    refusal: { organizationId, userId, surface, credential },
    recordAuditEvent,
  }: {
    policy: OrganizationRefusalPolicy;
    refusal: OrganizationRefusal;
    recordAuditEvent: AuditRecorder;
  },
): Promise<void> =>
  await withAggregateTransaction(db, async (tx) => {
    const { action, setting } = ORGANIZATION_REFUSAL_POLICIES[policy];
    await lockOrganizationRefusalAudit(tx, {
      policy,
      organizationId,
      userId,
      surface,
    });
    // The window is measured on the database clock the rows are stamped by.
    const recent = await tx
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.userId, userId),
          sql`${auditLogs.createdAt} > now() - make_interval(secs => ${ORGANIZATION_REFUSAL_AUDIT_WINDOW_SECONDS})`,
          eq(auditLogs.action, action),
          sql`${auditLogs.metadata} ->> 'surface' = ${surface}`,
        ),
      )
      .limit(1);
    if (recent.length > 0) {
      return;
    }
    await recordAuditEvent(tx, {
      action,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
      metadata: { setting, surface, credential },
    });
  });
