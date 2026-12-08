import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

import {
  listPlaybookDefinitionsQuerySchema,
  listPlaybookDefinitionsWithUsageHandler,
} from "./read";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's playbook definitions with cursor pagination, " +
    "each with its scope, status, and approval metadata. Read one playbook's " +
    "positions in full with playbooks.get.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "tool", name: "list_playbooks" },
  access: "read",
  query: listPlaybookDefinitionsQuerySchema,
} satisfies HandlerConfig;

const listPlaybookDefinitions = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    // The library shows each playbook's use; the MCP projection reads the
    // same page without it.
    return yield* listPlaybookDefinitionsWithUsageHandler({
      safeDb,
      organizationId: session.activeOrganizationId,
      query,
    });
  },
);

export default listPlaybookDefinitions;
