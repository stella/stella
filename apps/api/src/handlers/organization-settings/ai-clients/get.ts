import { Result } from "better-result";

import { readOrgAiClientSettings } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

// Read with the settings permission that changes the policy, as the members
// it allows are the page's to manage.
const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies HandlerConfig;

const readOrganizationAiClientsHandler = createSafeRootHandler(
  config,
  async function* ({ session }) {
    return Result.ok(
      yield* Result.ok(
        await readOrgAiClientSettings(session.activeOrganizationId),
      ),
    );
  },
);

export default readOrganizationAiClientsHandler;
