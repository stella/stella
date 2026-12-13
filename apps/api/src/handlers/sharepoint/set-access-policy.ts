import { panic, Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { SHAREPOINT_ACCESS_POLICIES } from "@stll/api-contract/sharepoint-access";

import { organizationSettings } from "@/api/db/schema";
import { sharepointRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { lockSharepointPolicy } from "@/api/lib/db/sharepoint-policy-lock";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const requestBody = v.strictObject({
  policy: v.pipe(
    v.picklist(SHAREPOINT_ACCESS_POLICIES),
    v.description(
      "warn asks a member to confirm who will be able to read files they " +
        "import from SharePoint, or start keeping up to date, whenever " +
        "anyone else can open the matter; off asks nothing",
    ),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: sharepointRealtimeUpdates,
  // An agent that could turn the confirmation off could skip it.
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
  body: requestBody,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["organizationSettings"],
  },
} satisfies HandlerConfig;

/**
 * `PUT /v1/sharepoint/access-policy`: whether members confirm who will be
 * able to read files they bring in from SharePoint. The choice is kept while
 * SharePoint is turned off.
 */
export const createSetSharepointAccessPolicy = (
  deploymentEnabled: typeof isDeploymentFeatureEnabled = isDeploymentFeatureEnabled,
) =>
  createSafeRootHandler(
    config,
    async function* ({ body: { policy }, safeDb, session, recordAuditEvent }) {
      // The route is also gated; the handler fails closed wherever it mounts.
      if (!deploymentEnabled("FEATURE_SHAREPOINT")) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Not found",
          }),
        );
      }
      const organizationId = session.activeOrganizationId;
      yield* Result.await(
        safeDb(async (tx) => {
          await lockSharepointPolicy({ tx, organizationId, recordAuditEvent });
          const previous =
            (
              await tx
                .select({ policy: organizationSettings.sharepointAccessPolicy })
                .from(organizationSettings)
                .where(eq(organizationSettings.organizationId, organizationId))
            ).at(0) ??
            // The lock creates the row when it is missing.
            panic("SharePoint policy row missing after the lock");
          if (previous.policy === policy) {
            return;
          }
          await tx
            .update(organizationSettings)
            .set({ sharepointAccessPolicy: policy, updatedAt: sql`now()` })
            .where(eq(organizationSettings.organizationId, organizationId));
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: organizationId,
            workspaceId: null,
            changes: {
              sharepointAccessPolicy: { old: previous.policy, new: policy },
            },
          });
        }),
      );
      return Result.ok({ policy });
    },
  );

const setSharepointAccessPolicy = createSetSharepointAccessPolicy();

export default setSharepointAccessPolicy;
