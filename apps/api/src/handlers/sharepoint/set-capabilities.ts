import { Result } from "better-result";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  MICROSOFT365_CAPABILITIES,
  microsoft365CapabilitySet,
} from "@stll/api-contract/microsoft365";

import { organizationSettings } from "@/api/db/schema";
import { sharepointRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { capabilityEnabled } from "@/api/lib/auth/microsoft365/capabilities";
import { lockSharepointPolicy } from "@/api/lib/db/sharepoint-policy-lock";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { disableAndPurgeSharepointForOrg } from "@/api/lib/sharepoint-disable-purge";

const requestBody = v.pipe(
  v.object({
    capabilities: microsoft365CapabilitySet,
    expectedCapabilities: v.optional(microsoft365CapabilitySet),
  }),
  // The separate purge operation cannot compare a policy in this transaction.
  v.check(
    ({ capabilities, expectedCapabilities }) =>
      expectedCapabilities === undefined || capabilities.length > 0,
  ),
);

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: sharepointRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  body: requestBody,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["organizationSettings"],
  },
} satisfies HandlerConfig;

// This endpoint changes individual capability policy and exists only where
// the deployment offers SharePoint. The /enablement endpoint remains the
// whole-organization kill operation on every deployment.
export const createSetSharepointCapabilities = (
  deploymentEnabled: typeof isDeploymentFeatureEnabled = isDeploymentFeatureEnabled,
) =>
  createSafeRootHandler(
    config,
    async function* ({ body, safeDb, session, recordAuditEvent }) {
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
      if (body.capabilities.length === 0) {
        const purge = await disableAndPurgeSharepointForOrg({
          organizationId,
          recordAuditEvent,
        });
        if (Result.isError(purge)) {
          return Result.err(purge.error);
        }
        return Result.ok({ capabilities: [] });
      }

      const filesReadEnabled = body.capabilities.includes("files.read");
      const calendarReadEnabled = body.capabilities.includes("calendar.read");
      const fileWriteEnabled = body.capabilities.includes("files.readwrite");
      const applied = yield* Result.await(
        safeDb(async (tx) => {
          const previous = await lockSharepointPolicy({
            tx,
            organizationId,
            recordAuditEvent,
          });

          const expected = body.expectedCapabilities;
          if (
            expected !== undefined &&
            MICROSOFT365_CAPABILITIES.some(
              (capability) =>
                capabilityEnabled(previous, capability) !==
                expected.includes(capability),
            )
          ) {
            return false;
          }

          // The marker is local to scopedDb's transaction and bound to this
          // server-derived org. Old API tasks never set it; their file-off write
          // clears calendar policy in the database trigger, including false-to-false.
          await tx.execute(
            sql`SELECT pg_catalog.set_config('app.microsoft365_capability_policy_org', ${organizationId}, true)`,
          );
          await tx
            .update(organizationSettings)
            .set({
              sharepointConnectionEnabled: filesReadEnabled,
              microsoft365CalendarReadEnabled: calendarReadEnabled,
              sharepointFileWriteEnabled: fileWriteEnabled,
              updatedAt: new Date(),
            })
            .where(eq(organizationSettings.organizationId, organizationId));

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
            resourceId: organizationId,
            workspaceId: null,
            changes: {
              sharepointConnectionEnabled: {
                old: previous.sharepointConnectionEnabled,
                new: filesReadEnabled,
              },
              microsoft365CalendarReadEnabled: {
                old: previous.microsoft365CalendarReadEnabled,
                new: calendarReadEnabled,
              },
              sharepointFileWriteEnabled: {
                old: previous.sharepointFileWriteEnabled,
                new: fileWriteEnabled,
              },
            },
          });
          return true;
        }),
      );
      if (!applied) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "conflict",
            message: "SharePoint settings changed. Refresh and try again.",
          }),
        );
      }
      return Result.ok({ capabilities: body.capabilities });
    },
  );

const setSharepointCapabilities = createSetSharepointCapabilities();

export default setSharepointCapabilities;
