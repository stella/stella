import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readLibraryUsage } from "@/api/lib/templates/library-usage/read";

import {
  listPlaybookDefinitionsHandler,
  listPlaybookDefinitionsQuerySchema,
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
    const organizationId = session.activeOrganizationId;
    const pageResult = yield* listPlaybookDefinitionsHandler({
      safeDb,
      organizationId,
      query,
    });
    const page = yield* pageResult;
    // Each playbook's use over the last ninety days, for the library. Here
    // rather than in the shared read, which the MCP projection also serves;
    // the page's own filter chose which playbooks are counted.
    const usageOf = yield* Result.await(
      safeDb(
        async (tx) =>
          await readLibraryUsage(tx, {
            organizationId,
            kind: "playbook",
            itemIds: page.items.map((item) => item.id),
          }),
      ),
    );
    return Result.ok({
      ...page,
      items: page.items.map((item) => ({ ...item, usage: usageOf(item.id) })),
    });
  },
);

export default listPlaybookDefinitions;
