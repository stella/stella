import { Result } from "better-result";

import { readLawComputer } from "@/api/lib/agent-skills/law-member-computers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Whether you agreed that your own computer writes this organization's " +
    "suggested wording for skills when a provision they cite changes, until " +
    "when you stopped it, and whether it writes one now. `answer` is " +
    "never_asked until you answer. `organization` says whether the " +
    "organization has these suggestions turned on, and `agentsOnComputer` " +
    "whether your computer takes AI actions there at all: off is your own " +
    "setting, organization_off the organization's. Send `revision` back to agree.",
  // permissions-exempt: the read reaches nothing but the caller's own answer
  // (user + organization RLS), so workspace:read is the grant.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  access: "read",
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
} satisfies HandlerConfig;

const getMyLawSuggestions = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    const state = yield* Result.await(
      safeDb(
        async (tx) =>
          await readLawComputer(
            tx,
            { organizationId: session.activeOrganizationId, userId: user.id },
            new Date(),
          ),
      ),
    );
    return Result.ok(state);
  },
);

export default getMyLawSuggestions;
