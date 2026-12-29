import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";

import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { lawSuggestionsTurnedOff } from "@/api/lib/agent-skills/law-member-computer-effects";
import { updateLawSuggestions } from "@/api/lib/agent-skills/law-suggestions";
import { ownAIKeyRequiredError } from "@/api/lib/ai-config-response";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Turn on or off suggested new wording for skills when a provision they " +
    "cite changes. Suggestions cover changes recorded from the moment it is " +
    "turned on and wait for approval. They are written on the computer of a " +
    "member who agreed, otherwise on the organization's own AI key. Turning " +
    "it on is refused with ai_own_key_required without that key while AI " +
    "actions are kept off members' computers; " +
    "turning it off never is, and leaves accepted suggestions to be " +
    "published on their day. A save that raced another administrator's is " +
    "refused with version_conflict. Changes are audited.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  // An agent that could change this could start its own background work.
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
  // Every member reads this switch beside their own answer.
  realtime: organizationRealtimeUpdates,
  body: v.strictObject({ enabled: v.boolean() }),
  aggregateMutation: {
    type: "independent",
    reason:
      "One column of the organization's settings row, written only while it is still on or off as read; a concurrent save fails instead of overwriting it.",
  },
} satisfies HandlerConfig;

const updateLawSuggestionsRoute = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const outcome = yield* Result.await(
      safeDb(
        async (tx) =>
          await updateLawSuggestions(tx, {
            organizationId: session.activeOrganizationId,
            enabled: body.enabled,
            recordAuditEvent,
          }),
      ),
    );
    switch (outcome.type) {
      case "updated":
        if (!outcome.enabled) {
          lawSuggestionsTurnedOff(session.activeOrganizationId);
        }
        return Result.ok({ enabled: outcome.enabled });
      case "own_key_required":
        return Result.err(ownAIKeyRequiredError());
      case "changed":
        return Result.err(
          new HandlerError({
            status: 409,
            code: API_VERSION_CONFLICT_ERROR_CODE,
            message:
              "The law suggestions setting changed; reload and try again",
          }),
        );
      default:
        outcome satisfies never;
        return panic("Unhandled law suggestions outcome");
    }
  },
);

export default updateLawSuggestionsRoute;
