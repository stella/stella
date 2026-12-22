import { panic } from "better-result";

import { decisionReadTiming } from "@/api/lib/case-law/decision-read-timing";
import type { DecisionTextAvailabilityColumns } from "@/api/lib/case-law/decision-text-availability";
import {
  decisionPayloadKey,
  type DecisionPayloadVersion,
} from "@/api/lib/case-law/decision-versioned-payload";
import {
  caseLawPayloadCacheKey,
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawPayload,
  readAdmittedCaseLawSizedAst,
} from "@/api/lib/case-law/payload-read-admission";
import { createCorpusAstCache } from "@/api/lib/legal-search/corpus-ast-cache";
import type { CorpusAstCacheReadOptions } from "@/api/lib/legal-search/corpus-ast-cache";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { LIMITS } from "@/api/lib/limits";

// Shared by reader phases, citation passages and analysis input.
const decisionAstCache = createCorpusAstCache({
  maxHeapBytes: LIMITS.caseLawDecisionAstCacheMaxHeapBytes,
  read: async (
    key,
    {
      context: owner,
      readTombstones,
      report,
    }: CorpusAstCacheReadOptions<CaseLawPayloadOwner>,
  ) => {
    const started = performance.now();
    try {
      return await readAdmittedCaseLawSizedAst(
        owner ??
          panic("Decision AST cache requires its caller's payload owner"),
        key,
        {
          readTombstones:
            readTombstones ??
            panic("Decision AST cache requires its caller's denial reader"),
          ...(report === undefined ? {} : { report }),
        },
      );
    } finally {
      const timing = decisionReadTiming();
      if (timing) {
        timing.astLoadMs += Math.round(performance.now() - started);
      }
    }
  },
});

type DecisionAstCacheScope = DecisionPayloadVersion &
  DecisionTextAvailabilityColumns & { astS3Key: string };

export const readCachedDecisionAst = async (
  scope: DecisionAstCacheScope,
  readTombstones: CorpusTombstoneReader,
) => {
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: scope.id,
    generation: decisionPayloadKey(scope),
    redactedAt: scope.redactedAt,
    textWithdrawnAt: scope.textWithdrawnAt,
  });
  const location = scope.astS3Key;
  return await readAdmittedCaseLawPayload(
    owner,
    async () =>
      await decisionAstCache.read(location, {
        cacheKey: caseLawPayloadCacheKey({ ...owner, location }),
        readTombstones,
        report: { documentId: scope.id },
        context: owner,
        onLookup: (result) => {
          const timing = decisionReadTiming();
          if (timing) {
            timing[result === "hit" ? "astHits" : "astMisses"] += 1;
          }
        },
      }),
  );
};
