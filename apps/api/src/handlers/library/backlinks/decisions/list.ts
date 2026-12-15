import { Result } from "better-result";

import {
  decisionBacklinksParamsSchema,
  decisionBacklinksQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readSavedAddressesOpenedBy } from "@/api/lib/case-law/saved-decision-address-reads";
import type { SavedAddressesReader } from "@/api/lib/case-law/saved-decision-address-reads";
import { findLibraryBacklinksForDecision } from "@/api/lib/library/reverse-lookup";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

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

type LibraryDecisionBacklinksOptions = {
  /** Reads what the named id opens; a test reads its own corpus. */
  readAddresses?: SavedAddressesReader;
};

export const createGetLibraryDecisionBacklinks = ({
  readAddresses = readSavedAddressesOpenedBy,
}: LibraryDecisionBacklinksOptions = {}) =>
  createSafeRootHandler(
    config,
    async function* ({ params, query, safeDb, session }) {
      // Before the tenant read: the public corpus has its own connection.
      const decision = yield* Result.await(
        Result.tryPromise(
          async () =>
            await readAddresses(
              brandPersistedCaseLawDecisionId(params.decisionId),
            ),
        ),
      );
      const items = yield* Result.await(
        findLibraryBacklinksForDecision({
          safeDb,
          organizationId: session.activeOrganizationId,
          decision,
          limit: query.limit,
        }),
      );

      return Result.ok({ items });
    },
  );

export default createGetLibraryDecisionBacklinks();
