import { Result } from "better-result";
import { asc, eq } from "drizzle-orm";

import { libraryCollections } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readCapped } from "@/api/lib/db/read-bounded";

const MAX_COLLECTIONS_PER_ORG = 500;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List all Zotero-style internal library collections for the active organization.",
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

const listLibraryCollections = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const organizationId = session.activeOrganizationId;

    const { rows, truncated } = yield* Result.await(
      safeDb(async (tx) =>
        readCapped(
          tx
            .select()
            .from(libraryCollections)
            .where(eq(libraryCollections.organizationId, organizationId))
            .orderBy(asc(libraryCollections.name), asc(libraryCollections.id)),
          MAX_COLLECTIONS_PER_ORG,
        ),
      ),
    );

    return Result.ok({ items: rows, truncated });
  },
);

export default listLibraryCollections;
