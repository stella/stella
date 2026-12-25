import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { DESKTOP_AI_ACTION_POLICIES } from "@stll/api-contract/desktop-ai-actions";

import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { updateDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Set whether the organization's AI actions, chats run on a member's " +
    "computer included, run on the acting member's connected computer when " +
    "it can take them (preferred) or never on members' computers (off). An " +
    "action or chat run already running on a computer finishes there. A " +
    "save that raced another administrator's is refused with " +
    "version_conflict. Changes are audited.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  // An agent that could change this could move where its own work runs.
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
  body: v.strictObject({
    policy: v.picklist(DESKTOP_AI_ACTION_POLICIES),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "One column of the organization's settings row, written only while it still holds the value read; a concurrent save fails instead of overwriting it.",
  },
} satisfies HandlerConfig;

const updateDesktopAIActionPolicyRoute = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await updateDesktopAIActionPolicy(tx, {
            organizationId: session.activeOrganizationId,
            policy: body.policy,
            recordAuditEvent,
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
            message: "Where AI actions run changed; reload and try again",
          }),
        );
      default:
        outcome satisfies never;
        return panic("Unhandled desktop AI action policy outcome");
    }
  },
);

export default updateDesktopAIActionPolicyRoute;
