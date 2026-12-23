import { panic } from "better-result";
import { and, count, eq, sql } from "drizzle-orm";

import {
  libraryCollections,
  libraryCollectionWorks,
  libraryWorks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readLeading } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

import {
  isLibraryWorkUnfiled,
  isLibraryWorkUnfinished,
} from "./library-work-page";

/** How many books the whole library, its parts and its collections hold. */
export const countLibraryWorks = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const [totals = panic("A count returns one row")] = await tx
    .select({
      all: count(),
      commentaries:
        sql<number>`count(*) FILTER (WHERE ${libraryWorks.workKind} = 'commentary')`.mapWith(
          Number,
        ),
      processing:
        sql<number>`count(*) FILTER (WHERE ${isLibraryWorkUnfinished(organizationId)})`.mapWith(
          Number,
        ),
      unfiled:
        sql<number>`count(*) FILTER (WHERE ${isLibraryWorkUnfiled()})`.mapWith(
          Number,
        ),
      jurisdictions: sql<
        string[]
      >`coalesce(array_agg(DISTINCT ${libraryWorks.jurisdiction}) FILTER (WHERE ${libraryWorks.jurisdiction} <> ''), '{}')`,
    })
    .from(libraryWorks)
    .where(eq(libraryWorks.organizationId, organizationId));

  // A book in several collections of one branch counts once for the branch.
  // The collections the list shows: it reports when the organization has more.
  const collections = await readLeading(
    tx
      .select({
        collectionId: sql<SafeId<"libraryCollection">>`branch.root`,
        works:
          sql<number>`count(DISTINCT ${libraryCollectionWorks.workId})`.mapWith(
            Number,
          ),
      })
      .from(
        sql`(
          WITH RECURSIVE tree AS (
            (
              SELECT id AS root, id FROM ${libraryCollections}
              WHERE organization_id = ${organizationId}
              ORDER BY name, id LIMIT ${sql.raw(String(LIMITS.libraryCollectionsPerOrganization))}
            )
            UNION
            SELECT tree.root, child.id FROM ${libraryCollections} child
            JOIN tree ON child.parent_id = tree.id
            WHERE child.organization_id = ${organizationId}
          )
          SELECT root, id FROM tree
        ) branch`,
      )
      .innerJoin(
        libraryCollectionWorks,
        and(
          eq(libraryCollectionWorks.organizationId, organizationId),
          eq(libraryCollectionWorks.collectionId, sql`branch.id`),
        ),
      )
      .groupBy(sql`branch.root`),
    LIMITS.libraryCollectionsPerOrganization,
  );

  return {
    ...totals,
    references: totals.all - totals.commentaries,
    collections,
  };
};
