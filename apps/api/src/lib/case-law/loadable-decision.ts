import { type Column, sql } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";

// Aliases predating the retirement trigger can await the online backfill.
// Keep the row check too: a concurrent retirement updates the locked tuple
// even when its alias is newer than the statement snapshot.
export const loadableDecisionSql = (
  row: { id: Column; retiredAt: Column } = caseLawDecisions,
) =>
  sql<boolean>`(${row.retiredAt} IS NULL AND ${canonicalDecisionIdSql(row.id)} = ${row.id})`;
