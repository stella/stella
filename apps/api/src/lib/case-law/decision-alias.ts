import type { Column, SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import { caseLawDecisionAliases } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** One-hop canonical identity, shared by UUID reads and publisher replay. */
export const canonicalDecisionIdSql = (
  id: SafeId<"caseLawDecision"> | Column,
): SQL<SafeId<"caseLawDecision">> =>
  sql`coalesce((SELECT ${caseLawDecisionAliases.canonicalDecisionId}
    FROM ${caseLawDecisionAliases}
    WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${id}), ${id})`;

/**
 * No alias names the decision: it was not retired into a canonical copy, so it
 * stands as a decision of its own. A lookup that lists candidates keeps only
 * these; a read by a retired id follows the alias instead.
 */
export const unretiredDecisionSql = (id: Column): SQL<boolean> =>
  sql`NOT EXISTS (SELECT 1 FROM ${caseLawDecisionAliases}
    WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${id})`;
