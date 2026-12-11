import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import {
  CASE_LAW_VISIBILITY_REVISION_ID,
  caseLawVisibilityRevision,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";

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
