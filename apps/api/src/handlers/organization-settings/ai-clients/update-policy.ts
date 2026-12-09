import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { updateOrganizationAiClientPolicyBodySchema } from "@stll/api-contract/ai-client-access";

import { updateOrgAiClientMode } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { getAiClientPolicyExemptClientIds } from "@/api/lib/auth/ai-client-connection";
import { disconnectedCount } from "@/api/lib/db/ai-client-policy";
import { organizationResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { mapAiClientPolicyError } from "./error-map";

const config = {
  effect: "write",
  contract: "patch",
  // The settings page of every owner and admin refreshes.
  realtime: organizationResourceSetUpdates(RESOURCE_TYPE.ORGANIZATION),
  description:
    "Choose who may connect AI assistants such as Claude or ChatGPT to the organization's data: every member, or only members an owner or admin allows. Limiting it disconnects the assistants of members it no longer allows.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
  body: updateOrganizationAiClientPolicyBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization.",
  },
} satisfies HandlerConfig;

const updateOrganizationAiClientPolicyHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, memberRole, body, recordAuditEvent }) {
    const updated = yield* Result.await(
      updateOrgAiClientMode({
        organizationId: session.activeOrganizationId,
        mode: body.mode,
        actor: { userId: user.id, memberRole },
        exemptClientIds: getAiClientPolicyExemptClientIds(),
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapAiClientPolicyError)),
    );
    return Result.ok({
      mode: updated.mode,
      disconnectedConnections: disconnectedCount(updated.revoked),
    });
  },
);

export default updateOrganizationAiClientPolicyHandler;
