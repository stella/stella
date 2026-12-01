import { Result } from "better-result";
import { count, eq } from "drizzle-orm";
import * as v from "valibot";

import { entities } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Count all documents, folders, and tasks in a matter. The companion " +
    "total for entities.summaries.list, whose pages carry no count of their " +
    "own.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "covered", by: "list_documents" },
  access: "read",
  query: v.object({}),
} satisfies WorkspaceHandlerConfig;

/** Total entity count for the workspace; companion to `entities.summaries.list`. */
const readEntitySummariesCount = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId }) {
    const counts = yield* await safeDb((tx) =>
      tx
        .select({ total: count() })
        .from(entities)
        .where(eq(entities.workspaceId, workspaceId)),
    );

    return Result.ok({ totalCount: counts.at(0)?.total ?? 0 });
  },
);

export default readEntitySummariesCount;
