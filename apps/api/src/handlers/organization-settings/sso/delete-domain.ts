import { Result } from "better-result";
import * as v from "valibot";

import { deleteOrgSsoDomain } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { mapSsoManagementError } from "./sso-error-map";
import { ssoDomainParam } from "./sso-params";

const paramsSchema = v.strictObject({
  domainId: ssoDomainParam,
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
    reason: "Single-row domain deletion scoped to active organization.",
  },
} satisfies HandlerConfig;

const deleteOrganizationSsoDomainHandler = createSafeRootHandler(
  config,
  async function* ({ session, params, safeDb, recordAuditEvent }) {
    const deleted = await deleteOrgSsoDomain({
      organizationId: session.activeOrganizationId,
      domainId: params.domainId,
    });
    if (deleted.isErr()) {
      return Result.err(mapSsoManagementError(deleted.error));
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: deleted.value.id,
          metadata: {
            setting: "sso_domain",
            domain: deleted.value.domain,
          },
        });
      }),
    );

    return Result.ok({ deleted: true as const, id: deleted.value.id });
  },
);

export default deleteOrganizationSsoDomainHandler;
