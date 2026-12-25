/**
 * Which write of a link a check last saw, so that what the check records
 * later never replaces something newer.
 */
import { panic } from "better-result";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";

import { sharepointFileLinks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type TimestampCasToken,
  timestampCasToken,
} from "@/api/lib/db/timestamp-cas";

/**
 * A link as it was last read or written. Its generation names the remote
 * record; a check a member asked for that finds the file as it was writes
 * none, so the row's time of writing names that one.
 */
export type LinkRevision = {
  id: SafeId<"sharepointFileLink">;
  generation: number;
  updatedAt: TimestampCasToken;
};

export const LINK_REVISION_COLUMNS = {
  id: sharepointFileLinks.id,
  generation: sharepointFileLinks.generation,
  updatedAt: timestampCasToken(sharepointFileLinks.updatedAt),
} as const;

/** Matches each link that nothing wrote since its revision. */
export const linksAtRevisions = (
  revisions: readonly LinkRevision[],
): SQL | undefined =>
  revisions.length === 0
    ? sql`false`
    : and(
        // One index scan finds the rows; the tuples then compare each.
        inArray(
          sharepointFileLinks.id,
          revisions.map(({ id }) => id),
        ),
        sql`(${sharepointFileLinks.id}, ${sharepointFileLinks.generation}, ${sharepointFileLinks.updatedAt}) in (${sql.join(
          revisions.map(
            ({ id, generation, updatedAt }) =>
              sql`(${id}::uuid, ${generation}::integer, ${updatedAt}::timestamptz)`,
          ),
          sql`, `,
        )})`,
      );

type ReadWrittenRevisionOptions = {
  linkId: SafeId<"sharepointFileLink">;
  workspaceId: SafeId<"workspace">;
};

/**
 * The revision of a link this transaction has just written. The write holds
 * the row until the transaction ends, so it is the write's own.
 */
export const readWrittenRevision = async (
  tx: Transaction,
  { linkId, workspaceId }: ReadWrittenRevisionOptions,
): Promise<LinkRevision> => {
  const rows = await tx
    .select(LINK_REVISION_COLUMNS)
    .from(sharepointFileLinks)
    .where(
      and(
        eq(sharepointFileLinks.id, linkId),
        eq(sharepointFileLinks.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return rows.at(0) ?? panic("A written link stands until its write commits");
};
