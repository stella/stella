/**
 * The scheduled coverage computation, bound to the ingestion adapters that
 * state each source's census scope.
 *
 * Apart from `coverage.ts` because the public routes import that module, and
 * an adapter can open a connection to its publisher.
 */

import {
  type CaseLawCoverageComputation,
  type CaseLawCoverageReadDb,
  computeCaseLawCoverage,
  coverageForV2,
} from "@/api/handlers/case-law/decisions/coverage";
import { loadAdapterByKey } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";
import type { SafeId } from "@/api/lib/branded-types";

export const computeCaseLawCoverageAnswer = async (
  caseLawDb: CaseLawCoverageReadDb,
  excludedSourceIds: readonly SafeId<"caseLawSource">[],
): Promise<CaseLawCoverageComputation> => {
  const { answer, complete } = await computeCaseLawCoverage(
    loadAdapterByKey,
    caseLawDb,
    excludedSourceIds,
  );
  return {
    answer: "message" in answer ? answer : coverageForV2(answer),
    complete,
  };
};
