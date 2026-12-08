import { Result } from "better-result";

import { updateOrganizationTwoFactorPolicyBodySchema } from "@stll/api-contract/two-factor-policy";

import { updateOrgTwoFactorRequirement } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";

import { mapTwoFactorPolicyError } from "./error-map";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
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
  async function* ({ session, user, body, safeDb, recordAuditEvent }) {
    const updated = await updateOrgTwoFactorRequirement({
      organizationId: session.activeOrganizationId,
      requirement: body.requirement,
      // An app's token carries no browser session; only an authenticator
      // app then lets its holder require two-factor.
      actor: {
        userId: user.id,
        sessionId: session.grantedScopes === undefined ? session.id : null,
      },
    });
    if (updated.isErr()) {
      return Result.err(mapTwoFactorPolicyError(updated.error));
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: session.activeOrganizationId,
          metadata: {
            setting: "two_factor_policy",
            requirement: updated.value.requirement,
            previousRequirement: updated.value.previousRequirement,
          },
        });
      }),
    );

    return Result.ok({ requirement: updated.value.requirement });
  },
);

export default updateOrganizationTwoFactorPolicyHandler;
