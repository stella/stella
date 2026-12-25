import { Result } from "better-result";
import * as v from "valibot";

import { rejectOrgSsoPendingMember } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { mapSsoProvisioningError } from "./sso-error-map";
import { ssoPendingMemberParam } from "./sso-params";

const paramsSchema = v.strictObject({
  pendingId: ssoPendingMemberParam,
});

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  params: paramsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Single-row pending SSO member status transition scoped to active organization.",
  },
} satisfies HandlerConfig;

const rejectOrganizationSsoPendingMemberHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, params, safeDb, recordAuditEvent }) {
    const rejected = await rejectOrgSsoPendingMember({
      organizationId: session.activeOrganizationId,
      pendingId: params.pendingId,
      reviewedBy: user.id,
    });
    if (rejected.isErr()) {
      return Result.err(mapSsoProvisioningError(rejected.error));
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: rejected.value.id,
          metadata: {
            setting: "sso_pending_member",
            decision: "rejected",
            userId: rejected.value.userId,
          },
        });
      }),
    );

    return Result.ok({ rejected: true as const, id: rejected.value.id });
  },
);

export default rejectOrganizationSsoPendingMemberHandler;
