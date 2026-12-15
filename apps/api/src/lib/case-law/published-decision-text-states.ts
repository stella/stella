import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { readDecisionTextStates } from "@/api/lib/case-law/decision-text-availability";
import type { DecisionTextState } from "@/api/lib/case-law/decision-text-availability";
import {
  decisionIdOf,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";

/**
 * `readDecisionTextStates` on the public-law connection, for tenant handlers,
 * keyed by the ids the caller named: an absorbed row's id carries the state
 * of the decision it went into (`resolveDecisionIds`), in the same snapshot.
 * Kept apart from `decision-text-availability.ts` so the availability rule
 * stays free of a database handle for every module that only asks it.
 * Nothing to read opens no transaction.
 */
export const readPublishedDecisionTextStates = async (
  ids: readonly SafeId<"caseLawDecision">[],
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, DecisionTextState>> =>
  ids.length === 0
    ? new Map()
    : await caseLawDb(
        async (tx) => {
          const resolutions = await resolveDecisionIds(tx, ids);
          const states = await readDecisionTextStates(
            tx,
            resolvedDecisionIdsOf(resolutions),
          );
          return new Map(
            [...resolutions.values()].flatMap(({ requestedId, decisionId }) => {
              const state = states.get(decisionIdOf(decisionId));
              return state === undefined ? [] : [[requestedId, state] as const];
            }),
          );
        },
        { isolation: "repeatable-read" },
      );
