import { Result } from "better-result";

import { createOrganizationSsoDomainBodySchema } from "@stll/api-contract/sso";

import { createOrgSsoDomain } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import { mapSsoManagementError } from "./sso-error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: createOrganizationSsoDomainBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const createOrganizationSsoDomainHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const created = yield* Result.await(
      createOrgSsoDomain({
        organizationId: session.activeOrganizationId,
        createdBy: user.id,
        domain: body.domain,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok(created);
  },
);

export default createOrganizationSsoDomainHandler;
