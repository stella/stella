import {
  and,
  asc,
  count,
  eq,
  inArray,
  lte,
  notInArray,
  sql,
} from "drizzle-orm";

import {
  CORRESPONDENCE_COVERINGS_SHOWN,
  type CorrespondenceCoverings,
} from "@stll/api-contract/correspondence";

import {
  correspondence,
  correspondenceAttachments,
  correspondenceCoverings,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

const EXCERPT_CHARACTERS = 300;

type CoveringsReadOptions = {
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
};

/** Leaves out what is listed under the original it was sent with. */
export const withoutCoverings = ({ tx, workspaceId }: CoveringsReadOptions) =>
  notInArray(
    correspondence.id,
    tx
      .select({ id: correspondenceCoverings.coveringId })
      .from(correspondenceCoverings)
      .where(eq(correspondenceCoverings.workspaceId, workspaceId)),
  );

/** The first coverings of each original, and how many it has in all. */
export const readCoverings = async ({
  tx,
  workspaceId,
  originalIds,
}: CoveringsReadOptions & {
  originalIds: SafeId<"correspondence">[];
}): Promise<
  (originalId: SafeId<"correspondence">) => CorrespondenceCoverings
> => {
  const byOriginal = new Map<string, CorrespondenceCoverings>();
  if (originalIds.length > 0) {
    const ranked = tx
      .select({
        originalId: correspondenceCoverings.originalId,
        id: correspondence.id,
        from: correspondence.from,
        receivedAt: correspondence.receivedAt,
        excerpt:
          sql<string>`left(${correspondence.bodyText}, ${EXCERPT_CHARACTERS})`.as(
            "excerpt",
          ),
        position:
          sql<number>`(row_number() over (partition by ${correspondenceCoverings.originalId} order by ${correspondence.receivedAt}, ${correspondence.id}))::int`.as(
            "position",
          ),
        total:
          sql<number>`(count(*) over (partition by ${correspondenceCoverings.originalId}))::int`.as(
            "total",
          ),
      })
      .from(correspondenceCoverings)
      .innerJoin(
        correspondence,
        and(
          eq(correspondence.id, correspondenceCoverings.coveringId),
          eq(correspondence.workspaceId, correspondenceCoverings.workspaceId),
        ),
      )
      .where(
        and(
          eq(correspondenceCoverings.workspaceId, workspaceId),
          inArray(correspondenceCoverings.originalId, originalIds),
        ),
      )
      .as("ranked");
    const rows = await tx
      .select({
        originalId: ranked.originalId,
        id: ranked.id,
        from: ranked.from,
        receivedAt: ranked.receivedAt,
        excerpt: ranked.excerpt,
        total: ranked.total,
        attachmentCount: count(correspondenceAttachments.id),
      })
      .from(ranked)
      .leftJoin(
        correspondenceAttachments,
        and(
          eq(correspondenceAttachments.workspaceId, workspaceId),
          eq(correspondenceAttachments.correspondenceId, ranked.id),
        ),
      )
      .where(lte(ranked.position, CORRESPONDENCE_COVERINGS_SHOWN))
      .groupBy(
        ranked.originalId,
        ranked.id,
        ranked.from,
        ranked.receivedAt,
        ranked.excerpt,
        ranked.total,
      )
      .orderBy(asc(ranked.receivedAt), asc(ranked.id))
      .limit(originalIds.length * CORRESPONDENCE_COVERINGS_SHOWN);
    for (const { originalId, total, receivedAt, ...covering } of rows) {
      const shown = byOriginal.get(originalId) ?? { total, items: [] };
      shown.items.push({ ...covering, receivedAt: receivedAt.toISOString() });
      byOriginal.set(originalId, shown);
    }
  }
  return (originalId) => byOriginal.get(originalId) ?? { total: 0, items: [] };
};
