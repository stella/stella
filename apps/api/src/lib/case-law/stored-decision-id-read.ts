import { inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import { decisionIdOf } from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";

/**
 * The stored decisions resolved ids name, published or not: for a tenant
 * transaction, which holds no public reader. Public reads take their
 * conditions from `decision-id-read.ts`.
 */
export const storedDecisionAmong = (ids: readonly ResolvedDecisionId[]): SQL =>
  inArray(caseLawDecisions.id, ids.map(decisionIdOf));
