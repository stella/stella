import { Result } from "better-result";

import { readOrgAutoConnectSettings } from "@/api/db/root";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

// Read with the permission that changes it: only those who can trust an
// issuer need to see which ones are trusted.
const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies HandlerConfig;

const readOrganizationAutoConnectHandler = createSafeRootHandler(
  config,
  async function* ({ session }) {
    return Result.ok(
      yield* Result.ok(
        await readOrgAutoConnectSettings(session.activeOrganizationId),
      ),
    );
  },
);

export default readOrganizationAutoConnectHandler;
