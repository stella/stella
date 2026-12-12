import { Result } from "better-result";

import { provisionBacklinksQuerySchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { findLibraryBacklinksForProvision } from "@/api/lib/library/reverse-lookup";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Find internal library commentaries and sections in the caller's organization that cover or cite a statutory provision (exact, descendant, or ancestor anchor).",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  query: provisionBacklinksQuerySchema,
} satisfies HandlerConfig;

const getLibraryProvisionBacklinks = createSafeRootHandler(
  config,
  async function* ({ query, safeDb, session }) {
    const items = yield* Result.await(
      findLibraryBacklinksForProvision({
        safeDb,
        organizationId: session.activeOrganizationId,
        jurisdiction: query.jurisdiction,
        eli: query.eli,
        anchor: query.anchor,
        limit: query.limit,
      }),
    );

    return Result.ok({ items });
  },
);

export default getLibraryProvisionBacklinks;
