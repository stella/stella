import { and, eq, sql } from "drizzle-orm";
/**
 * The significance layer: what later courts made of a decision.
 *
 * It is written from the citation graph, not from the document, so it is
 * fenced separately. The document does not change when a later court
 * distinguishes the decision, so the document fingerprint cannot notice
 * it; `graphFingerprintOf` digests the cited-by neighbourhood instead, and
 * a stored significance whose fingerprint differs from the current one is
 * stale exactly the way an analysis over an old parse is stale.
 *
 * The model is shown structured facts and nothing else. It never reads the
 * citing decisions' text, so it cannot invent a treatment the graph does
 * not record, and the layer is therefore in-app only: an external producer
 * of a document analysis has not seen the corpus and is never asked to
 * guess at it (`src/scripts/decision-analysis-save.ts` rejects the layer).
 */
import * as v from "valibot";

import type { AnalysisGraphFingerprint } from "@stll/legal-ast/analysis";
import { ANALYSIS_SIGNIFICANCE_MAX_LENGTH } from "@stll/legal-ast/analysis";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { createSha256 } from "@stll/sha256/bun";

import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import {
  CITATION_SUMMARY_SCAN_LIMIT,
  treatmentOf,
} from "@/api/handlers/case-law/decisions/citation-graph";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { CITATION_TREATMENTS } from "@/api/lib/case-law/citation-vocabulary";
import type { CitationTreatment } from "@/api/lib/case-law/citation-vocabulary";
import { decisionCourtTier } from "@/api/lib/case-law/court-weights";
import {
  isSingleManifestationWork,
  readDecisionWork,
  workCitationStream,
} from "@/api/lib/case-law/decision-work";
import { POLARITY } from "@/api/lib/case-law/polarity/consts";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";

/**
 * Which revision of the significance prompt wrote a stored text. Bump it
 * only for changes that should refresh stored statements. Unlike document layers,
 * whose fingerprint digests their system prompt, the graph fingerprint
 * digests only the graph, so nothing else would notice a prompt edit.
 */
export const SIGNIFICANCE_PROMPT_VERSION = 1;

/** One decision that cites the subject, reduced to the facts that matter. */
type CitingDecisionFact = {
  id: SafeId<"caseLawDecision">;
  treatment: CitationTreatment;
  /**
   * Court tier: a directory court's by its id, any other court's from the
   * seeded court-weight table; lower is higher.
   */
  tier: number;
  /** Whether it was decided after the subject, so it can be a later reading. */
  later: boolean;
};

type CitationCounts = {
  citedByCount: number;
  /** Cited-by count per treatment; the vocabulary is the corpus's own. */
  treatmentCounts: Record<CitationTreatment, number>;
  /** Cited-by count per citing-court tier, tier ascending. */
  countsByCourtTier: { tier: number; count: number }[];
  /** Later decisions that read the subject negatively: narrowing or overruling. */
  laterNegativeCount: number;
  /**
   * Whether a publisher stated a reporter/collection citation for the
   * decision. The corpus has no leading-case flag and no collection table,
   * so the presence of a `reporter-citation` identifier is the only
   * evidence of official reporting there is; it is offered to the model as
   * exactly that and no more.
   */
  reportedInCollection: boolean;
};

/** The stored revision counts edges. The prompt counts distinct decisions. */
export type CitationGraphFacts = CitationCounts & {
  recordedDecisions: CitationCounts;
  decisionId: SafeId<"caseLawDecision">;
  /** Citing decision ids, sorted; the fingerprint's backbone. */
  citingDecisionIds: SafeId<"caseLawDecision">[];
};

const emptyTreatmentCounts = (): Record<CitationTreatment, number> => ({
  negative: 0,
  neutral: 0,
  positive: 0,
  supportive: 0,
  mixed: 0,
  unclassified: 0,
});

/** One judgment may record several treatments. Count it once per treatment
 * and once overall, regardless of how many references it contains. */
export const recordedDecisionsOf = (
  facts: readonly CitingDecisionFact[],
  reportedInCollection: boolean,
): CitationCounts => {
  const seen = new Map<CitingDecisionFact["id"], Set<CitationTreatment>>();
  const treatmentCounts = emptyTreatmentCounts();
  const tiers = new Map<number, number>();
  let laterNegativeCount = 0;
  for (const { id, tier, treatment, later } of facts) {
    let treatments = seen.get(id);
    if (!treatments) {
      treatments = new Set();
      seen.set(id, treatments);
      tiers.set(tier, (tiers.get(tier) ?? 0) + 1);
    }
    if (!treatments.has(treatment)) {
      treatments.add(treatment);
      treatmentCounts[treatment] += 1;
      if (later && treatment === POLARITY.NEGATIVE) {
        laterNegativeCount += 1;
      }
    }
  }
  return {
    citedByCount: seen.size,
    treatmentCounts,
    countsByCourtTier: [...tiers]
      .map(([tier, count]) => ({ tier, count }))
      .toSorted((a, b) => a.tier - b.tier),
    laterNegativeCount,
    reportedInCollection,
  };
};

/**
 * The subject's cited-by neighbourhood in one pass, plus the two lookups
 * that pass cannot carry: the court-weight map (cached) and whether a
 * publisher reported the decision.
 *
 * Only `precedent` citations count. A `procedural` row names the case's
 * own appeal history, which says nothing about how later courts read it.
 */
export const readCitationGraphFacts = async ({
  decisionId,
  tx,
}: {
  decisionId: SafeId<"caseLawDecision">;
  tx: CaseLawPublicReadTransaction;
}): Promise<CitationGraphFacts | null> => {
  const [subject] = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      decisionDate: publishedCaseLawDecisions.decisionDate,
    })
    .from(publishedCaseLawDecisions)
    .where(eq(publishedCaseLawDecisions.id, decisionId))
    .limit(1);
  if (!subject) {
    return null;
  }

  // The judgment's cited-by neighbourhood, whichever language version each
  // citation landed on, each citation once. A work of several versions reads
  // the bounded window the citation summary counts.
  const work = await readDecisionWork(tx, decisionId);
  const cited = workCitationStream({
    tx,
    work,
    direction: "incoming",
    where: eq(caseLawCitations.kind, CITATION_KIND.PRECEDENT),
    limit: isSingleManifestationWork(work)
      ? undefined
      : CITATION_SUMMARY_SCAN_LIMIT,
  });
  const rows = await tx
    .select({
      citingId: publishedCaseLawDecisions.id,
      polarity: cited.polarity,
      court: publishedCaseLawDecisions.court,
      country: publishedCaseLawDecisions.country,
      courtId: publishedCaseLawDecisions.courtId,
      decisionDate: publishedCaseLawDecisions.decisionDate,
    })
    .from(cited)
    .innerJoin(
      publishedCaseLawDecisions,
      eq(publishedCaseLawDecisions.id, cited.relatedId),
    )
    .where(sql`${cited.canonical}`);

  const reporter = await tx
    .select({ decisionId: caseLawDecisionIdentifiers.decisionId })
    .from(caseLawDecisionIdentifiers)
    .where(
      and(
        eq(caseLawDecisionIdentifiers.decisionId, decisionId),
        eq(
          caseLawDecisionIdentifiers.type,
          DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        ),
      ),
    )
    .limit(1);

  // On this transaction: a cold registry must not wait for a second reader
  // connection while this one is held.
  const weights = await loadPublicCourtWeightsWithin(tx);
  const subjectDate = subject.decisionDate;

  const facts: CitingDecisionFact[] = rows.map((row) => ({
    id: row.citingId,
    treatment: treatmentOf(row.polarity),
    tier: decisionCourtTier(weights, row).tier,
    later:
      subjectDate !== null &&
      row.decisionDate !== null &&
      row.decisionDate > subjectDate,
  }));

  const treatmentCounts = emptyTreatmentCounts();
  const tierCounts = new Map<number, number>();
  for (const fact of facts) {
    treatmentCounts[fact.treatment] += 1;
    tierCounts.set(fact.tier, (tierCounts.get(fact.tier) ?? 0) + 1);
  }

  return {
    decisionId,
    recordedDecisions: recordedDecisionsOf(facts, reporter.length > 0),
    citedByCount: facts.length,
    treatmentCounts,
    countsByCourtTier: [...tierCounts.entries()]
      .map(([tier, count]) => ({ tier, count }))
      .toSorted((a, b) => a.tier - b.tier),
    laterNegativeCount: facts.filter(
      (fact) => fact.later && fact.treatment === POLARITY.NEGATIVE,
    ).length,
    reportedInCollection: reporter.length > 0,
    citingDecisionIds: facts.map((fact) => fact.id).toSorted(),
  };
};

/**
 * Keep the stored edge-based revision stable. Refining the prompt for future
 * runs must not start a model call for every existing analysis.
 */
export const graphFingerprintOf = (
  facts: Pick<
    CitationGraphFacts,
    | "citingDecisionIds"
    | "countsByCourtTier"
    | "laterNegativeCount"
    | "reportedInCollection"
    | "treatmentCounts"
  >,
): AnalysisGraphFingerprint => {
  const hasher = createSha256();
  hasher.update(facts.reportedInCollection ? "reported" : "unreported");
  hasher.update(`\nlater-negative=${String(facts.laterNegativeCount)}`);
  // The corpus's own vocabulary, in its own order: a fixed list rather than
  // a sort, so the digest cannot move because a key order did.
  for (const treatment of CITATION_TREATMENTS) {
    hasher.update(`\n${treatment}=${String(facts.treatmentCounts[treatment])}`);
  }
  // `readCitationGraphFacts` returns these tier-ascending; sorted again here
  // so the digest is a property of the counts, not of the caller's order.
  for (const { count, tier } of [...facts.countsByCourtTier].toSorted(
    (a, b) => a.tier - b.tier,
  )) {
    hasher.update(`\ntier${String(tier)}=${String(count)}`);
  }
  for (const id of facts.citingDecisionIds) {
    hasher.update(`\n${id}`);
  }
  return hasher.digest("hex");
};

/** What the model may return: the statement, nothing else. */
export const significanceOutputSchema = v.strictObject({
  significance: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(ANALYSIS_SIGNIFICANCE_MAX_LENGTH),
  ),
});

export const significanceSystemPrompt = (language: string): string =>
  `You are a legal analyst. You are given STRUCTURED FACTS about how later
courts have cited one decision. You are not given the text of any of them.

Write \`significance\`: what later courts have made of this decision, in at
most ${String(ANALYSIS_SIGNIFICANCE_MAX_LENGTH)} characters, in the language with code "${language}".

Rules

1. Say only what the facts support. You may not name a citing court, a case
   number or a proposition: you were not shown any.
2. Counts are lower bounds on distinct decisions with recorded citations.
   A judgment may have multiple treatments. Describe only the recorded
   treatments and court tiers (tier 1 is highest). Do not infer frequency,
   absence or consensus from omitted facts.
3. Discuss a negative reading with care. Do not call a decision overruled.
4. No headings, lists or citations. Two to four sentences of prose.`;

export const significanceUserMessage = (facts: CitationCounts): string => {
  const treatments = Object.entries(facts.treatmentCounts)
    .filter(([, count]) => count > 0)
    .map(([treatment, count]) => `${treatment} ${String(count)}`);
  const tiers = facts.countsByCourtTier
    .filter(({ count }) => count > 0)
    .map(({ count, tier }) => `tier ${String(tier)}: ${String(count)}`);
  return [
    "Recorded citing decisions. All counts are lower bounds.",
    ...(facts.citedByCount > 0
      ? [
          `Cited by: ${String(facts.citedByCount)} ${facts.citedByCount === 1 ? "decision" : "decisions"}`,
        ]
      : []),
    ...(treatments.length ? [`Treatment: ${treatments.join(", ")}`] : []),
    ...(tiers.length
      ? [`Citing courts by tier (1 is highest): ${tiers.join(", ")}`]
      : []),
    ...(facts.laterNegativeCount > 0
      ? [
          `Later decisions reading it negatively: ${String(facts.laterNegativeCount)}`,
        ]
      : []),
    ...(facts.reportedInCollection
      ? ["Stated in an official reporter: yes"]
      : []),
  ].join("\n");
};
