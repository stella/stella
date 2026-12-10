import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  FEATURE_ENROLMENT_REFUSAL_CODE,
  SELF_SERVE_FEATURE_IDS,
} from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";

import type { SafeDb } from "@/api/db/safe-db-types";
import { featureEnrolments } from "@/api/db/schema";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureDeployed } from "@/api/lib/feature-access/deployment";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { selfServePrerequisites } from "@/api/lib/feature-access/self-serve";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { publishMcpToolProjectionChange } from "@/api/mcp/tool-freshness";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Enable a self-serve feature for yourself in the active organization.",
  // permissions-exempt: this mutation changes only the caller's own preference under user + organization RLS.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "ui_navigation_state" },
  params: v.object({ featureId: v.picklist(SELF_SERVE_FEATURE_IDS) }),
} satisfies HandlerConfig;

export type EnrolFeatureHandlerProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  featureId: SelfServeFeatureId;
  recordAuditEvent: AuditRecorder;
};

// Shared self-serve enrolment reused by the settings toggle and the review
// organization seed, so both write the same preference and audit row.
export const enrolFeatureHandler = async function* ({
  safeDb,
  organizationId,
  userId,
  featureId,
  recordAuditEvent,
}: EnrolFeatureHandlerProps) {
  if (!isFeatureDeployed(FEATURE_REGISTRY, featureId)) {
    return Result.err(new HandlerError({ status: 404, message: "Not found" }));
  }
  const prerequisites = selfServePrerequisites(featureId);
  const outcome = yield* Result.await(
    safeDb(async (tx) => {
      // A prerequisite turned off concurrently can leave this row behind;
      // access is decided over the prerequisite closure, so the row alone
      // never enables the feature.
      const held =
        prerequisites.length === 0
          ? []
          : await tx
              .select({ featureId: featureEnrolments.featureId })
              .from(featureEnrolments)
              .where(
                and(
                  eq(featureEnrolments.userId, userId),
                  eq(featureEnrolments.organizationId, organizationId),
                  inArray(featureEnrolments.featureId, prerequisites),
                ),
              );
      const missing = prerequisites.find(
        (prerequisite) => !held.some((row) => row.featureId === prerequisite),
      );
      if (missing !== undefined) {
        return { type: "prerequisite-missing", prerequisite: missing } as const;
      }
      const rows = await tx
        .insert(featureEnrolments)
        .values({ userId, organizationId, featureId })
        .onConflictDoNothing()
        .returning({ featureId: featureEnrolments.featureId });
      if (rows.length === 0) {
        return { type: "enrolled" } as const;
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
        resourceId: organizationId,
        metadata: {
          field: "featureEnrolment",
          featureId,
          enrolled: true,
        },
      });
      return { type: "enrolled" } as const;
    }),
  );
  switch (outcome.type) {
    case "prerequisite-missing":
      return Result.err(
        new HandlerError({
          status: 409,
          code: FEATURE_ENROLMENT_REFUSAL_CODE.prerequisiteNotEnrolled,
          message: `${featureId} requires ${outcome.prerequisite}`,
          hint: `Turn on ${outcome.prerequisite} first, then ${featureId}.`,
        }),
      );
    case "enrolled":
      break;
    default:
      outcome satisfies never;
      return panic("Unknown feature enrolment outcome");
  }
  afterCommit(() => {
    detached(
      async () =>
        await publishMcpToolProjectionChange({ organizationId, userId }),
      "mcp.feature-enrolment-tool-projection",
    );
  });
  return Result.ok({ featureId, enrolled: true });
};

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, recordAuditEvent }) {
    return yield* enrolFeatureHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      featureId: params.featureId,
      recordAuditEvent,
    });
  },
);
