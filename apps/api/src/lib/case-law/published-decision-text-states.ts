import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionTextStates } from "@/api/lib/case-law/decision-text-availability";
import type { DecisionTextState } from "@/api/lib/case-law/decision-text-availability";

/**
 * `readDecisionTextStates` on the public-law connection, for tenant handlers.
 * Kept apart from `decision-text-availability.ts` so the availability rule
 * stays free of a database handle for every module that only asks it.
 * Nothing to read opens no transaction.
 */
export const readPublishedDecisionTextStates = async (
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, DecisionTextState>> =>
  ids.length === 0
    ? new Map()
    : await caseLawPublicReadDb(
        async (tx) => await readDecisionTextStates(tx, ids),
      );
