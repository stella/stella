import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  CASE_LAW_VISIBILITY_REVISION_ID,
  caseLawVisibilityRevision,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { replayWrite } from "@/api/lib/case-law/replay-write";

const singleton = eq(
  caseLawVisibilityRevision.id,
  CASE_LAW_VISIBILITY_REVISION_ID,
);

/** Select decision state and its visibility fence in the same snapshot. */
export const caseLawVisibilityRevisionProjection = () =>
  sql<string | null>`(
    SELECT ${caseLawVisibilityRevision.revision}::text
    FROM ${caseLawVisibilityRevision}
    WHERE ${singleton}
  )`;

export const readCaseLawVisibilityRevisionTx = async (
  tx: Pick<Transaction, "select">,
): Promise<string> => {
  const row = (
    await tx
      .select({ revision: caseLawVisibilityRevision.revision })
      .from(caseLawVisibilityRevision)
      .where(singleton)
  ).at(0);
  return (
    row?.revision.toString() ?? panic("Missing case-law visibility revision")
  );
};

/** Bump only in the transaction that commits the visibility change. */
export const bumpCaseLawVisibilityRevisionTx = async (
  tx: Pick<Transaction, "update">,
): Promise<void> => {
  const bump = replayWrite(caseLawVisibilityRevision, {
    revision: sql`${caseLawVisibilityRevision.revision} + 1`,
  });
  // audit: skip — visibility fence, part of the owning removal's audit
  const rows = await tx
    .update(caseLawVisibilityRevision)
    .set(bump.set)
    .where(and(singleton, bump.setWhere))
    .returning({ id: caseLawVisibilityRevision.id });
  if (rows.length === 0) {
    panic("Missing case-law visibility revision");
  }
};
