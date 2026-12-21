import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { listLibraryWorks as readLibraryWorks } from "@/api/lib/library/library-reads";

import { listLibraryWorksQuerySchema } from "./schemas";

const MAX_WORKS_PER_PAGE = 200;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the organization's internal library works (commentaries, monographs, " +
    "textbooks, and manuals) with their editions and latest processing status.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  query: listLibraryWorksQuerySchema,
} satisfies HandlerConfig;

const listLibraryWorks = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, query }) {
    const organizationId = session.activeOrganizationId;
    const search =
      query.query && query.query.length > 0 ? query.query : undefined;

    const { items, truncated } = yield* Result.await(
      readLibraryWorks({
        limit: MAX_WORKS_PER_PAGE,
        organizationId,
        safeDb,
        search,
      }),
    );

    return Result.ok({ items, truncated });
  },
);

export default listLibraryWorks;
