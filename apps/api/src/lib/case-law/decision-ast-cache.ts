import { panic } from "better-result";

import {
  type DecisionTextAvailabilityColumns,
  decisionTextShown,
} from "@/api/lib/case-law/decision-text-availability";
import {
  decisionPayloadKey,
  type DecisionPayloadVersion,
} from "@/api/lib/case-law/decision-versioned-payload";
import {
  caseLawPayloadCacheKey,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import { createCorpusAstCache } from "@/api/lib/legal-search/corpus-ast-cache";
import { readSizedCorpusAst } from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";

// Shared by reader phases, citation passages and analysis input.
const decisionAstCache = createCorpusAstCache({
  maxHeapBytes: LIMITS.caseLawDecisionAstCacheMaxHeapBytes,
  read: async (key, readTombstones, report) =>
    await readSizedCorpusAst(key, {
      readTombstones:
        readTombstones ??
        panic("Decision AST cache requires its caller's denial reader"),
      ...(report === undefined ? {} : { report }),
    }),
});

type DecisionAstCacheScope = DecisionPayloadVersion &
  DecisionTextAvailabilityColumns & { astS3Key: string };

export const readCachedDecisionAst = async (
  scope: DecisionAstCacheScope,
  readTombstones: CorpusTombstoneReader,
) => {
  const owner = {
    decisionId: scope.id,
    generation: decisionPayloadKey(scope),
    available: decisionTextShown(scope),
  };
  const location = scope.astS3Key;
  return await readAdmittedCaseLawPayload(
    owner,
    async () =>
      await decisionAstCache.read(location, {
        cacheKey: caseLawPayloadCacheKey({ ...owner, location }),
        readTombstones,
        report: { documentId: scope.id },
      }),
  );
};
