import { Result } from "better-result";
import * as v from "valibot";

import { deleteOrgSsoDomain } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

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
  mcp: { type: "internal", reason: "provider_secret" },
  params: paramsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const deleteOrganizationSsoDomainHandler = createSafeRootHandler(
  config,
  async function* ({ session, params, recordAuditEvent }) {
    const deleted = yield* Result.await(
      deleteOrgSsoDomain({
        organizationId: session.activeOrganizationId,
        domainId: params.domainId,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok({ deleted: true as const, id: deleted.id });
  },
);

export default deleteOrganizationSsoDomainHandler;
