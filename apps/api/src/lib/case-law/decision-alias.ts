import type { Column, SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import { caseLawDecisionAliases } from "@/api/db/schema";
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
