import { Result } from "better-result";

import { createOrganizationSsoDomainBodySchema } from "@stll/api-contract/sso";

import { createOrgSsoDomain } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { mapSsoManagementError } from "./sso-error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "provider_secret" },
  body: createOrganizationSsoDomainBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Domain uniqueness is enforced by unique indexes on organization_sso_domain.",
  },
} satisfies HandlerConfig;

const createOrganizationSsoDomainHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, body, safeDb, recordAuditEvent }) {
    const created = await createOrgSsoDomain({
      organizationId: session.activeOrganizationId,
      createdBy: user.id,
      domain: body.domain,
    });
    if (created.isErr()) {
      return Result.err(mapSsoManagementError(created.error));
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: created.value.id,
          metadata: {
            setting: "sso_domain",
            domain: created.value.domain,
          },
        });
      }),
    );

    return Result.ok(created.value);
  },
);

export default createOrganizationSsoDomainHandler;
