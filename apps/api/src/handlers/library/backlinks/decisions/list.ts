import { Result } from "better-result";

import {
  decisionBacklinksParamsSchema,
  decisionBacklinksQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { findLibraryBacklinksForDecision } from "@/api/lib/library/reverse-lookup";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Find internal library sections in the caller's organization that cite a public court decision.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: decisionBacklinksParamsSchema,
  query: decisionBacklinksQuerySchema,
} satisfies HandlerConfig;

const getLibraryDecisionBacklinks = createSafeRootHandler(
  config,
  async function* ({ params, query, safeDb, session }) {
    const items = yield* Result.await(
      findLibraryBacklinksForDecision({
        safeDb,
        organizationId: session.activeOrganizationId,
        decisionId: params.decisionId,
        limit: query.limit,
      }),
    );

    return Result.ok({ items });
  },
);

export default getLibraryDecisionBacklinks;
