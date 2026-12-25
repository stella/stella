import { Result } from "better-result";

import { resetMemberTwoFactorParamsSchema } from "@stll/api-contract/two-factor-policy";

import { resetOrgMemberTwoFactor } from "@/api/db/root";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { revokeAllUserDurableCredentials } from "@/api/lib/auth-artifacts";

import { mapTwoFactorPolicyError } from "./error-map";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove a member's two-factor authentication after they lost their authenticator, so they can set it up again. Signs the member out everywhere.",
  permissions: { member: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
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
  async function* ({ session, user, memberRole, params, recordAuditEvent }) {
    const reset = yield* Result.await(
      resetOrgMemberTwoFactor({
        organizationId: session.activeOrganizationId,
        memberId: params.memberId,
        actor: {
          userId: user.id,
          sessionId: session.grantedScopes === undefined ? session.id : null,
          memberRole,
        },
        revokeCredentials: revokeAllUserDurableCredentials,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapTwoFactorPolicyError)),
    );
    return Result.ok({ memberId: reset.memberId });
  },
);

export default resetMemberTwoFactorHandler;
