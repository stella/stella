import { eq } from "drizzle-orm";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  type ReadDecisionAnalysisAstOptions,
  resolveDecisionAnalysisAst,
} from "@/api/lib/case-law/decision-analysis-ast";
import { readCachedDecisionAst } from "@/api/lib/case-law/decision-ast-cache";
import { publishedDecisionIs } from "@/api/lib/case-law/decision-id-read";
import { decisionTextAvailabilitySelection } from "@/api/lib/case-law/decision-text-availability";
import type { DecisionTextAvailabilityColumns } from "@/api/lib/case-law/decision-text-availability";
import {
  type DecisionPayloadRead,
  type DecisionPayloadVersion,
  readDecisionVersionedPayload,
} from "@/api/lib/case-law/decision-versioned-payload";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";
import { pgTimestampCursorValue } from "@/api/lib/db-pagination";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";

const decisionAnalysisColumns = {
  id: publishedCaseLawDecisions.id,
  language: publishedCaseLawDecisions.language,
  court: publishedCaseLawDecisions.court,
  country: publishedCaseLawDecisions.country,
  decisionType: publishedCaseLawDecisions.decisionType,
  updatedAt: publishedCaseLawDecisions.updatedAt,
  versionTimestamp: pgTimestampCursorValue(publishedCaseLawDecisions.updatedAt),
  analysis: publishedCaseLawDecisions.analysis,
  // Object-storage pointers: under canonical corpus storage the row's own
  // `documentAst` is trimmed and the object is the document.
  astS3Key: publishedCaseLawDecisions.astS3Key,
  contentHash: publishedCaseLawDecisions.contentHash,
  // The rest identifies the document to its publisher, for the
  // development-only re-parse on read (`decisions/dev-reparse.ts`).
  caseNumber: publishedCaseLawDecisions.caseNumber,
  ecli: publishedCaseLawDecisions.ecli,
  decisionDate: publishedCaseLawDecisions.decisionDate,
  documentUrl: publishedCaseLawDecisions.documentUrl,
  metadata: publishedCaseLawDecisions.metadata,
  ...decisionTextAvailabilitySelection(publishedCaseLawDecisions),
};

export const readDecisionAnalysis = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawAnalysis,
  async (tx: CaseLawPublicReadTransaction, decisionId: ResolvedDecisionId) => {
    const [row] = await tx
      .select({
        ...decisionAnalysisColumns,
        // The join key keeps a matched source from reading back as no source
        // when its other columns are NULL; consumers ignore it.
        source: {
          id: caseLawSources.id,
          adapterKey: caseLawSources.adapterKey,
          descriptor: caseLawSources.descriptor,
        },
      })
      .from(publishedCaseLawDecisions)
      .leftJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(publishedDecisionIs(decisionId))
      .limit(1);
    return row;
  },
);

type DecisionAnalysisAstVersion = {
  decisionId: SafeId<"caseLawDecision">;
  versionTimestamp: string;
  contentHash: string | null;
  astS3Key: string | null;
};

export type DecisionAnalysisAstColumnRead = DecisionPayloadRead<"documentAst">;

/** Lazy fallback: metadata reads do not transfer an AST served by storage. */
export const readDecisionAnalysisAstColumn = async (
  tx: CaseLawPublicReadTransaction,
  { decisionId, ...version }: DecisionAnalysisAstVersion,
): Promise<DecisionAnalysisAstColumnRead> =>
  await readDecisionVersionedPayload(
    tx,
    { id: decisionId, ...version },
    "documentAst",
  );

type DecisionAstPointers = Omit<DecisionPayloadVersion, "versionTimestamp"> & {
  /** Operator reads with no grant on the row version use storage directly. */
  versionTimestamp: string | null;
  documentAst: unknown;
} & DecisionTextAvailabilityColumns;

export const readDecisionAnalysisAst = async (
  pointers: DecisionAstPointers,
  options: ReadDecisionAnalysisAstOptions,
) => {
  const { versionTimestamp } = pointers;
  return await resolveDecisionAnalysisAst(pointers, {
    ...options,
    ...(versionTimestamp === null
      ? {}
      : {
          readCachedAst: async (astS3Key) =>
            await readCachedDecisionAst(
              { ...pointers, astS3Key, versionTimestamp },
              options.readTombstones,
            ),
        }),
  });
};
