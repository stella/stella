import { panic } from "better-result";
import { count, eq, sql } from "drizzle-orm";

import {
  libraryCollections,
  libraryCollectionWorks,
  libraryWorks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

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
  // One row holds every collection's count, so none is left out and read as 0.
  const [{ collections } = panic("An aggregate returns one row")] = await tx
    .select({
      collections: sql<
        { collectionId: SafeId<"libraryCollection">; works: number }[]
      >`coalesce(jsonb_agg(jsonb_build_object('collectionId', counted.root, 'works', counted.works)), '[]'::jsonb)`,
    })
    .from(
      sql`(
        WITH RECURSIVE tree AS (
          SELECT id AS root, id FROM ${libraryCollections}
          WHERE organization_id = ${organizationId}
          UNION
          SELECT tree.root, child.id FROM ${libraryCollections} child
          JOIN tree ON child.parent_id = tree.id
          WHERE child.organization_id = ${organizationId}
        )
        SELECT tree.root, count(DISTINCT filed.work_id) AS works
        FROM tree
        JOIN ${libraryCollectionWorks} filed
          ON filed.organization_id = ${organizationId}
          AND filed.collection_id = tree.id
        GROUP BY tree.root
      ) counted`,
    )
    .limit(1);

  return {
    ...totals,
    references: totals.all - totals.commentaries,
    collections,
  };
};
