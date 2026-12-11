import { panic, Result } from "better-result";
import type { InferErr } from "better-result";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { decisionProceduralKeys } from "@/api/handlers/case-law/citation-kind";
import type { DecisionCitationExtraction } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  annotationOnlyCitationPlan,
  planDecisionCitations,
} from "@/api/handlers/case-law/ingestion/pipeline/citations";
import type { CitationPlan } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import type { decisionSections } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/pipeline/decision-reviews";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";

export type PlanDecisionDerivationsOptions = {
  citations: DecisionCitationExtraction["citations"];
  /** The row the citations are stored under. */
  citingDecisionId: SafeId<"caseLawDecision">;
  polarityRules?: RuleCache | undefined;
  result: Pick<IngestionResult, "country" | "language" | "metadata">;
  scopedDb: ScopedDb;
  sections: ReturnType<typeof decisionSections>;
};

/**
 * Derive a decision's citation rows and the appeal-review rows its metadata
 * records. The one owner of both derivations: the writer plans with it, and
 * the parser-output proof derives its fixtures with it.
 */
export const planDecisionDerivations = async ({
  citations,
  citingDecisionId,
  polarityRules,
  result,
  scopedDb,
  sections,
}: PlanDecisionDerivationsOptions) => {
  let plannedCitations: Result<
    CitationPlan,
    InferErr<Awaited<ReturnType<typeof planDecisionCitations>>>
  >;
  const citationMode = citationModeOf(result.country);
  switch (citationMode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      plannedCitations = Result.ok(annotationOnlyCitationPlan());
      break;
    case CITATION_MODE.GRAPH:
      plannedCitations = await planDecisionCitations({
        citations,
        citingDecisionId,
        citingJurisdiction: result.country,
        language: result.language,
        polarityRules,
        proceduralKeys: decisionProceduralKeys(result.metadata),
        scopedDb,
        sections,
      });
      break;
    default:
      citationMode satisfies never;
      return panic("Unhandled citation mode");
  }
  if (plannedCitations.isErr()) {
    return Result.err(plannedCitations.error);
  }
  return Result.ok({
    citations: plannedCitations.value,
    reviews: planDecisionReviews({
      country: result.country,
      sections,
      metadata: result.metadata,
    }),
  });
};
