import { Result } from "better-result";

import { lawComputerEnded } from "@/api/lib/agent-skills/law-member-computer-effects";
import { stopLawSuggestionsToday } from "@/api/lib/agent-skills/law-member-computers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { lawSuggestionAnswerChanged } from "../changed";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Stop the suggested wording your own computer writes now for this " +
    "organization's skills, and take none there until the next UTC day. " +
    "Your agreement stays. Refused with version_conflict when you have not " +
    "agreed. The stop is audited.",
  // permissions-exempt: the write reaches nothing but the caller's own answer
  // (user + organization RLS), so workspace:read is the grant.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  aggregateMutation: {
    type: "independent",
    reason:
      "Updates the caller's one row, only while it says that they agreed.",
  },
  realtime: noResourceSetUpdates(
    "Only the caller reads their answer; a user event tells their other clients",
  ),
  access: "write",
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
} satisfies HandlerConfig;

const stopMyLawSuggestions = createSafeRootHandler(
  config,
  async function* ({ recordAuditEvent, safeDb, session, user }) {
    const member = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const ended = yield* Result.await(
      safeDb(
        async (tx) =>
          await stopLawSuggestionsToday(tx, {
            member,
            now: new Date(),
            recordAuditEvent,
          }),
      ),
    );
    if (ended === null) {
      return Result.err(lawSuggestionAnswerChanged());
    }
    lawComputerEnded(member, ended);
    return Result.ok(ended.state);
  },
);

export default stopMyLawSuggestions;
