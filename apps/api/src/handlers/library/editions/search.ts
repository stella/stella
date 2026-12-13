import { Result } from "better-result";
import { and, desc, eq, sql } from "drizzle-orm";

import { LIBRARY_EDITION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { libraryEditions, librarySections } from "@/api/db/schema";
import {
  libraryEditionParamsSchema,
  searchLibraryEditionQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const MAX_SEARCH_HITS = 40;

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
    const organizationId = session.activeOrganizationId;
    const { editionId } = params;
    const term = query.query;

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const [edition] = await tx
          .select({
            id: libraryEditions.id,
            activeRevisionId: libraryEditions.activeRevisionId,
          })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.id, editionId),
              eq(libraryEditions.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!edition) {
          return null;
        }
        if (!edition.activeRevisionId) {
          return { items: [] };
        }

        const tsQuery = sql`plainto_tsquery('simple', ${term})`;
        const rankExpr = sql<number>`ts_rank(${librarySections.searchVector}, ${tsQuery})`;
        const snippetExpr = sql<string>`ts_headline('simple', ${librarySections.plainText}, ${tsQuery}, 'StartSel=, StopSel=, MaxFragments=2, MaxWords=24, MinWords=8')`;

        const hits = await readCapped(
          tx
            .select({
              sectionId: librarySections.id,
              sectionIndex: librarySections.sectionIndex,
              slug: librarySections.slug,
              title: librarySections.title,
              snippet: snippetExpr,
              rank: rankExpr,
            })
            .from(librarySections)
            .where(
              and(
                eq(librarySections.organizationId, organizationId),
                eq(librarySections.revisionId, edition.activeRevisionId),
                sql`${librarySections.searchVector} @@ ${tsQuery}`,
              ),
            )
            .orderBy(desc(rankExpr), librarySections.sectionIndex),
          MAX_SEARCH_HITS,
        );

        return {
          items: hits.rows,
          truncated: hits.truncated,
        };
      }),
    );

    if (!result) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }

    return Result.ok(result);
  },
);

export default searchLibraryEdition;
