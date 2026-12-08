import { Result } from "better-result";

import { readOrgTwoFactorSettings } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

// The members list names people, so it is read with the settings permission
// that changes the policy.
const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies HandlerConfig;

const readOrganizationTwoFactorHandler = createSafeRootHandler(
  config,
  async function* ({ session }) {
    return Result.ok(
      yield* Result.ok(
        await readOrgTwoFactorSettings(session.activeOrganizationId),
      ),
    );
  },
);

export default readOrganizationTwoFactorHandler;
