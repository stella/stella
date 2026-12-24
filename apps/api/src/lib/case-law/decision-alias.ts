import type { Column, SQL } from "drizzle-orm";
import { eq, sql } from "drizzle-orm";

import { caseLawDecisionAliases } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * One-hop canonical identity, shared by UUID reads, publisher replay,
 * identity reads and citation resolution: an alias moves no identifier, so
 * what a retired copy states is read on its row and answered by the decision
 * this names. One hop is the whole chain: the alias validator refuses a
 * retired target, and registering an alias for a decision that is already a
 * target fails, since the flattening update would change an alias identity
 * (20261022120000_refuse_chained_decision_aliases).
 */
export const canonicalDecisionIdSql = (
  id: SafeId<"caseLawDecision"> | Column | SQL,
): SQL<SafeId<"caseLawDecision">> =>
  sql`coalesce((SELECT ${caseLawDecisionAliases.canonicalDecisionId}
    FROM ${caseLawDecisionAliases}
    WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${id}), ${id})`;

// parser-output-unchanged: [case-law-citations] Only removals read the retired ids; the citation producer does not call this.
/**
 * A canonical decision and every id retired into it: what was stored or
 * recorded under one of them before the merge still names that one. Whatever
 * is taken from the decision is taken from all of them.
 */
export const readDecisionIdsWithRetiredTx = async (
  tx: Transaction,
  canonicalId: SafeId<"caseLawDecision">,
): Promise<[SafeId<"caseLawDecision">, ...SafeId<"caseLawDecision">[]]> => {
  const retired = await tx
    .select({ id: caseLawDecisionAliases.retiredDecisionId })
    .from(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.canonicalDecisionId, canonicalId));
  return [canonicalId, ...retired.map(({ id }) => id)];
};
