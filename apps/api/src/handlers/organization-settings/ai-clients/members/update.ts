import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  memberAiClientAccessParamsSchema,
  updateMemberAiClientAccessBodySchema,
} from "@stll/api-contract/ai-client-access";

import { setOrgMemberAiClientAccess } from "@/api/db/root";
import { mapAiClientPolicyError } from "@/api/handlers/organization-settings/ai-clients/error-map";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { getAiClientPolicyExemptClientIds } from "@/api/lib/auth/ai-client-connection";
import { disconnectedCount } from "@/api/lib/db/ai-client-policy";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  // The settings page of every owner and admin refreshes.
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.ORGANIZATION),
  description:
    "Allow one member to connect AI assistants such as Claude or ChatGPT to the organization's data, or take it away. Taking it away disconnects that member's assistants.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
  params: memberAiClientAccessParamsSchema,
  body: updateMemberAiClientAccessBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const updateMemberAiClientAccessHandler = createSafeRootHandler(
  config,
  async function* ({
    session,
    user,
    memberRole,
    params,
    body,
    recordAuditEvent,
  }) {
    const updated = yield* Result.await(
      setOrgMemberAiClientAccess({
        organizationId: session.activeOrganizationId,
        memberId: params.memberId,
        allowed: body.allowed,
        actor: { userId: user.id, memberRole },
        exemptClientIds: getAiClientPolicyExemptClientIds(),
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapAiClientPolicyError)),
    );
    return Result.ok({
      memberId: updated.memberId,
      allowed: updated.allowed,
      disconnectedConnections: disconnectedCount(updated.revoked),
    });
  },
);

export default updateMemberAiClientAccessHandler;
