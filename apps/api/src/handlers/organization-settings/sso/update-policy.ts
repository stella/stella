import { Result } from "better-result";

import { updateOrganizationSsoPolicyBodySchema } from "@stll/api-contract/sso";

import { updateOrgSsoRequirement } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import { mapSsoManagementError } from "./sso-error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "provider_secret" },
  body: updateOrganizationSsoPolicyBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const updateOrganizationSsoPolicyHandler = createSafeRootHandler(
  config,
  async function* ({ session, body, recordAuditEvent }) {
    const updated = yield* Result.await(
      updateOrgSsoRequirement({
        organizationId: session.activeOrganizationId,
        ...(body.requirement !== undefined
          ? { requirement: body.requirement }
          : {}),
        ...(body.provisioningMode !== undefined
          ? { provisioningMode: body.provisioningMode }
          : {}),
        ...(body.seatLimit !== undefined ? { seatLimit: body.seatLimit } : {}),
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapSsoManagementError)),
    );

    return Result.ok(updated);
  },
);

export default updateOrganizationSsoPolicyHandler;
