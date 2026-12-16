import { eq, sql } from "drizzle-orm";

import { caseLawSources, unredactedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";

/**
 * One decision with its source, through every column the publication gate
 * judges a decision by: a role missing a grant or a policy on either side
 * fails or reads no row.
 */
export const readGatedDecisionRow = async (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  decisionId: SafeId<"caseLawDecision">,
) =>
  await tx
    .select({
      id: unredactedCaseLawDecisions.id,
      country: unredactedCaseLawDecisions.country,
      sourceId: unredactedCaseLawDecisions.sourceId,
      metadata: unredactedCaseLawDecisions.metadata,
      published: sql<boolean>`${publishedCaseLawDecisionFor(unredactedCaseLawDecisions)}`,
      descriptor: caseLawSources.descriptor,
    })
    .from(unredactedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, unredactedCaseLawDecisions.sourceId),
    )
    .where(eq(unredactedCaseLawDecisions.id, decisionId));
