import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { localRunNetworkPolicySchema } from "@stll/api-contract/local-run-network";

import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { updateLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Set what the coding agents on members' computers may reach on the " +
    "internet beyond their model and stella: open, closed, an allowlist " +
    "of domains (lowercase DNS names, optionally led by *.), or ask, where " +
    "any domain not listed is reached only once the member allows it in " +
    "the chat. The next turn " +
    "carries the new policy; a harness that cannot keep to it is refused " +
    "before the prompt is sent. A save that raced another administrator's is " +
    "refused with version_conflict. Changes are audited.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  // An agent that could change this could lift its own limit.
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
  body: v.strictObject({ policy: localRunNetworkPolicySchema }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Two columns of the organization's settings row, written only while they still hold the values read; a concurrent save fails instead of overwriting them.",
  },
} satisfies HandlerConfig;

const updateLocalRunNetworkPolicyRoute = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await updateLocalRunNetworkPolicy(tx, {
            organizationId: session.activeOrganizationId,
            policy: body.policy,
            recordAuditEvent,
            now: new Date(),
          }),
      ),
    );
    switch (outcome.type) {
      case "updated":
        return Result.ok({ policy: outcome.policy });
      case "changed":
        return Result.err(
          new HandlerError({
            status: 409,
            code: API_VERSION_CONFLICT_ERROR_CODE,
            message:
              "The local run network policy changed; reload and try again",
          }),
        );
      default:
        outcome satisfies never;
        return panic("Unhandled local run network policy outcome");
    }
  },
);

export default updateLocalRunNetworkPolicyRoute;
