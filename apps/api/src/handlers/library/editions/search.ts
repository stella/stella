import { Result } from "better-result";

import { LIBRARY_EDITION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  libraryEditionParamsSchema,
  searchLibraryEditionQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { searchLibraryEditionSections } from "@/api/lib/library/library-reads";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Server-side full-text search across all section shards of an edition's active revision.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: libraryEditionParamsSchema,
  query: searchLibraryEditionQuerySchema,
} satisfies HandlerConfig;

const searchLibraryEdition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, query }) {
    const result = yield* Result.await(
      safeDb(
        async (tx) =>
          await searchLibraryEditionSections(tx, {
            editionId: params.editionId,
            organizationId: session.activeOrganizationId,
            query: query.query,
          }),
      ),
    );

    if (result.type === "not_found") {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }

    return Result.ok(
      result.type === "not_ready"
        ? { items: [] }
        : {
            items: result.items.map(
              ({ sectionId, sectionIndex, slug, title, snippet, rank }) => ({
                sectionId,
                sectionIndex,
                slug,
                title,
                snippet,
                rank,
              }),
            ),
            truncated: result.truncated,
          },
    );
  },
);

export default searchLibraryEdition;
