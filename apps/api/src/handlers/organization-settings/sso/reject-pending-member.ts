import { Result } from "better-result";
import * as v from "valibot";

import { rejectOrgSsoPendingMember } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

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
  mcp: { type: "internal", reason: "provider_secret" },
  params: paramsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const rejectOrganizationSsoPendingMemberHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, params, recordAuditEvent }) {
    const rejected = yield* Result.await(
      rejectOrgSsoPendingMember({
        organizationId: session.activeOrganizationId,
        pendingId: params.pendingId,
        reviewedBy: user.id,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoProvisioningError)),
    );

    return Result.ok({ rejected: true as const, id: rejected.id });
  },
);

export default rejectOrganizationSsoPendingMemberHandler;
