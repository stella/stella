import { sql } from "drizzle-orm";

import { caseLawDecisionAliases, caseLawDecisions } from "@/api/db/schema";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";

// A retired member keeps its raw generation, but only the canonical decision
// carries the group's withdrawal mark. Never redirect a stored input to it.
export const replayInputOpen = () =>
  sql<boolean>`(${decisionTextShownSql(caseLawDecisions)} AND NOT EXISTS (
    SELECT FROM ${caseLawDecisionAliases}
    WHERE ${caseLawDecisionAliases.retiredDecisionId} = ${caseLawDecisions.id}
  ))`;

export const replayRawAvailable = () =>
  sql<boolean>`(${replayInputOpen()} AND ${caseLawDecisions.sourceRawS3Key} IS NOT NULL)`;
