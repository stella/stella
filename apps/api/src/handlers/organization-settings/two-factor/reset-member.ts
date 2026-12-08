import { Result } from "better-result";

import { resetMemberTwoFactorParamsSchema } from "@stll/api-contract/two-factor-policy";

import { resetOrgMemberTwoFactor } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { revokeAllUserDurableCredentials } from "@/api/lib/auth-artifacts";

import { mapTwoFactorPolicyError } from "./error-map";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove a member's two-factor authentication after they lost their authenticator, so they can set it up again. Signs the member out everywhere.",
  permissions: { member: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
  params: resetMemberTwoFactorParamsSchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization; the account row is locked before its credentials end.",
  },
} satisfies HandlerConfig;

const resetMemberTwoFactorHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, params, safeDb, recordAuditEvent }) {
    const reset = await resetOrgMemberTwoFactor({
      organizationId: session.activeOrganizationId,
      memberId: params.memberId,
      actorUserId: user.id,
      revokeCredentials: revokeAllUserDurableCredentials,
    });
    if (reset.isErr()) {
      return Result.err(mapTwoFactorPolicyError(reset.error));
    }

    yield* Result.await(
      safeDb(async (tx) => {
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.TWO_FACTOR_RESET,
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: session.activeOrganizationId,
          metadata: {
            setting: "two_factor_policy",
            memberId: reset.value.memberId,
            targetUserId: reset.value.userId,
          },
        });
      }),
    );

    return Result.ok({ memberId: reset.value.memberId });
  },
);

export default resetMemberTwoFactorHandler;
