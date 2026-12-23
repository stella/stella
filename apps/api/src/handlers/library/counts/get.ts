import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { countLibraryWorks } from "@/api/lib/library/library-work-counts";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Count the organization's library works: all, by part, in no collection, and by collection with everything under it; list the jurisdictions they cover.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
} satisfies HandlerConfig;

const getLibraryCounts = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const counts = yield* Result.await(
      safeDb(
        async (tx) => await countLibraryWorks(tx, session.activeOrganizationId),
      ),
    );
    return Result.ok(counts);
  },
);

export default getLibraryCounts;
