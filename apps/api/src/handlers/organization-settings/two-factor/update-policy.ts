import { Result } from "better-result";

import { updateOrganizationTwoFactorPolicyBodySchema } from "@stll/api-contract/two-factor-policy";

import { updateOrgTwoFactorRequirement } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import { mapTwoFactorPolicyError } from "./error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "auth_plumbing" },
  body: updateOrganizationTwoFactorPolicyBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const updateOrganizationTwoFactorPolicyHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, memberRole, body, recordAuditEvent }) {
    const updated = yield* Result.await(
      updateOrgTwoFactorRequirement({
        organizationId: session.activeOrganizationId,
        requirement: body.requirement,
        // An app's token carries no browser session; only an authenticator
        // app then lets its holder require two-factor.
        actor: {
          userId: user.id,
          sessionId: session.grantedScopes === undefined ? session.id : null,
          memberRole,
        },
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapTwoFactorPolicyError)),
    );
    return Result.ok({ requirement: updated.requirement });
  },
);

export default updateOrganizationTwoFactorPolicyHandler;
