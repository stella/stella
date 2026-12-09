import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";

import { featureEnrolments } from "@/api/db/schema";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureDeployed } from "@/api/lib/feature-access/deployment";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { selfServeDependants } from "@/api/lib/feature-access/self-serve";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { publishMcpToolProjectionChange } from "@/api/mcp/tool-freshness";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Disable a self-serve feature for yourself in the active organization, along with the features that require it.",
  // permissions-exempt: this mutation changes only the caller's own preference under user + organization RLS.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: { type: "internal", reason: "ui_navigation_state" },
  params: v.object({ featureId: v.picklist(SELF_SERVE_FEATURE_IDS) }),
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, recordAuditEvent }) {
    if (!isFeatureDeployed(FEATURE_REGISTRY, params.featureId)) {
      return Result.err(
        new HandlerError({ status: 404, message: "Not found" }),
      );
    }
    // The features that require this one stop with it.
    const featureIds = [
      params.featureId,
      ...selfServeDependants(params.featureId),
    ];
    yield* Result.await(
      safeDb(async (tx) => {
        const removed = await tx
          .delete(featureEnrolments)
          .where(
            and(
              eq(featureEnrolments.userId, user.id),
              eq(
                featureEnrolments.organizationId,
                session.activeOrganizationId,
              ),
              inArray(featureEnrolments.featureId, featureIds),
            ),
          )
          .returning({ featureId: featureEnrolments.featureId });
        if (removed.length === 0) {
          return;
        }
        await recordAuditEvent(
          tx,
          removed.map(({ featureId }) => ({
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: session.activeOrganizationId,
            metadata: {
              field: "featureEnrolment",
              featureId,
              enrolled: false,
            },
          })),
        );
      }),
    );
    afterCommit(() => {
      detached(
        async () =>
          await publishMcpToolProjectionChange({
            organizationId: session.activeOrganizationId,
            userId: user.id,
          }),
        "mcp.feature-unenrolment-tool-projection",
      );
    });
    return Result.ok({ featureId: params.featureId, enrolled: false });
  },
);
