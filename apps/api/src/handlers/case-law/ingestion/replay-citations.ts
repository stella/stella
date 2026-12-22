import { countDistinct, eq, sql } from "drizzle-orm";

import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawCitations, caseLawProvisionCitations } from "@/api/db/schema";
import { decisionProceduralKeys } from "@/api/handlers/case-law/citation-kind";
import {
  type DecisionReference,
  deriveDecisionReferences,
} from "@/api/handlers/case-law/citations/decision-references";
import { writeRewritesCitations } from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import type { CitationPlan } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";

/**
 * What a replayed write does to the row's outgoing citations.
 *
 * - `untouched`: the write leaves the stored citation rows as they are: the
 *   observation carries no document, the source keeps annotations only, or
 *   the write keeps the row's settled document.
 * - `rewritten`: the write replaces them with the references read out of the
 *   re-parsed document, keyed as below.
 */
export type ReplayPlannedCitations =
  | { type: "untouched" }
  | { type: "rewritten"; keys: ReadonlySet<string>; keyless: number };

/**
 * The stored citations against the ones the write would leave, as counts.
 *
 * A reference is compared by the key the citation graph matches it by: the
 * match key of its normalized identifier, or of its citation key where it
 * has none (`identifier_match_key`), whatever its kind, so an ECLI, a case
 * number and a reporter citation each count. Distinct keys are compared, not
 * rows: a reference printed twice is one. A reference with neither has no
 * stable key; it is counted on its side and never compared.
 */
export type ReplayCitationComparison =
  | { type: "untouched" }
  | {
      type: "compared";
      /** Distinct keys the row holds now. */
      before: number;
      /** Distinct keys the write would leave. */
      after: number;
      /** Keys held now that the write would drop. */
      lost: number;
      /** Keys the write would add. */
      gained: number;
      /** References with no stable key, held now and after the write. */
      keyless: { before: number; after: number };
    };

/**
 * The row's provision and statute references, which a write never compares:
 * the provision extraction reads them out again after the write, from the
 * stored document, whenever the write changes one of the extraction's inputs
 * (the content hash or the decision date; a replay keeps the country and the
 * language). Counted, so that work is visible before an apply.
 */
export type ReplayLawLinks =
  { type: "kept" } | { type: "re-extracted"; stored: number };

const nonEmpty = (value: string | null): string | null =>
  value === null || value.length === 0 ? null : value;

/**
 * The key a reference is compared by, or null when it has no stable one: the
 * graph's match key of its normalized identifier, or of its citation key
 * where the identifier is missing. An empty value is no key, on either side,
 * so a reference read with an empty identifier still meets a stored one
 * under its citation key.
 */
export const citationComparisonKey = (
  normalizedIdentifierValue: string | null,
  citationKey: string | null,
): string | null => {
  const value = nonEmpty(normalizedIdentifierValue) ?? nonEmpty(citationKey);
  return value === null ? null : caseNumberMatchKey(value);
};

const keySetOf = (
  references: readonly {
    normalizedIdentifierValue: string | null;
    citationKey: string | null;
  }[],
) => {
  const keys = new Set<string>();
  let keyless = 0;
  for (const reference of references) {
    const key = citationComparisonKey(
      reference.normalizedIdentifierValue,
      reference.citationKey,
    );
    if (key === null) {
      keyless += 1;
    } else {
      keys.add(key);
    }
  }
  return { keys, keyless };
};

/**
 * The citations the writer would store for this observation, by the
 * writer's own derivation (`planDecisionWrite`): the projection's citations
 * and sections, and the procedural keys the publisher states.
 */
export const plannedReplayCitations = ({
  citingDecisionId,
  incomingCarriesDocument,
  input,
  projection,
}: {
  citingDecisionId: SafeId<"caseLawDecision">;
  /** Whether the write replaces the document; without one it keeps the rows. */
  incomingCarriesDocument: boolean;
  /** The observation as the writer is handed it, before its projection. */
  input: IngestionResult;
  /** The writer's projection of the observation: its citations and sections. */
  projection: Pick<
    Parameters<typeof deriveDecisionReferences>[0],
    "citations" | "sections"
  >;
}): ReplayPlannedCitations => {
  if (
    !writeRewritesCitations({ country: input.country, incomingCarriesDocument })
  ) {
    return { type: "untouched" };
  }
  const { references } = deriveDecisionReferences({
    language: input.language,
    citingDecisionId,
    citingJurisdiction: input.country,
    citations: projection.citations,
    proceduralKeys: decisionProceduralKeys(input.metadata),
    sections: projection.sections,
  });
  return rewrittenTo(references);
};

const rewrittenTo = (
  references: readonly Pick<DecisionReference, "identifiers" | "citationKey">[],
): ReplayPlannedCitations => ({
  type: "rewritten",
  ...keySetOf(
    references.map((reference) => ({
      normalizedIdentifierValue: reference.identifiers[0].normalizedValue,
      citationKey: reference.citationKey,
    })),
  ),
});

/**
 * The citations a stored document's derivation would store
 * (`planStoredDerivations`), keyed as an observation's write is, so the run
 * weighs what it drops by the same rule.
 */
export const storedPlanCitations = (plan: {
  citations: CitationPlan;
}): ReplayPlannedCitations =>
  plan.citations.disposition === "legacy-graph"
    ? rewrittenTo(plan.citations.references.map(({ reference }) => reference))
    : { type: "untouched" };

/** The row's stored citations against the planned ones. */
export const compareReplayCitations = async ({
  decisionId,
  planned,
  scopedDb,
}: {
  decisionId: SafeId<"caseLawDecision">;
  planned: ReplayPlannedCitations;
  scopedDb: ScopedDb;
}): Promise<ReplayCitationComparison> => {
  if (planned.type === "untouched") {
    return { type: "untouched" };
  }
  const stored = keySetOf(
    await scopedDb(
      async (tx) =>
        await tx
          .select({
            normalizedIdentifierValue:
              caseLawCitations.normalizedIdentifierValue,
            citationKey: caseLawCitations.citationKey,
          })
          .from(caseLawCitations)
          .where(eq(caseLawCitations.citingDecisionId, decisionId)),
    ),
  );
  return {
    type: "compared",
    before: stored.keys.size,
    after: planned.keys.size,
    lost: [...stored.keys].filter((key) => !planned.keys.has(key)).length,
    gained: [...planned.keys].filter((key) => !stored.keys.has(key)).length,
    keyless: { before: stored.keyless, after: planned.keyless },
  };
};

/** Whether the write adds or drops a reference the row holds. */
export const citationsRewritten = (
  comparison: ReplayCitationComparison | undefined,
): boolean =>
  comparison?.type === "compared" &&
  (comparison.lost > 0 || comparison.gained > 0);

/** The row's stored provision references, by work and anchor. */
export const readReplayLawLinks = async ({
  decisionId,
  reextracted,
  scopedDb,
}: {
  decisionId: SafeId<"caseLawDecision">;
  /** Whether the write changes an input of the provision extraction. */
  reextracted: boolean;
  scopedDb: ScopedDb;
}): Promise<ReplayLawLinks> => {
  if (!reextracted) {
    return { type: "kept" };
  }
  const [counted] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          stored: countDistinct(
            sql`(${caseLawProvisionCitations.workIdentifier}, ${caseLawProvisionCitations.anchor})`,
          ),
        })
        .from(caseLawProvisionCitations)
        .where(eq(caseLawProvisionCitations.decisionId, decisionId)),
  );
  return { type: "re-extracted", stored: counted?.stored ?? 0 };
};

/** A run's citation comparisons, summed. */
export type ReplayCitationTotals = {
  /** Rows whose write would rewrite, or rewrote, the citation rows. */
  compared: number;
  /** Rows of those that drop at least one key. */
  losing: number;
  lost: number;
  gained: number;
  /** References with no stable key, never compared. */
  keyless: { before: number; after: number };
  /** Rows written with their loss accepted. */
  accepted: number;
};

/** A dry run's law-link counts, summed. */
export type ReplayLawLinkTotals = {
  /** Rows whose write re-queues the provision extraction. */
  reextracted: number;
  /** Their stored provision references, by work and anchor. */
  stored: number;
};

export const emptyCitationTotals = (): ReplayCitationTotals => ({
  compared: 0,
  losing: 0,
  lost: 0,
  gained: 0,
  keyless: { before: 0, after: 0 },
  accepted: 0,
});

export const emptyLawLinkTotals = (): ReplayLawLinkTotals => ({
  reextracted: 0,
  stored: 0,
});

export const addCitationComparison = (
  totals: ReplayCitationTotals,
  comparison: ReplayCitationComparison | undefined,
  accepted: boolean,
): void => {
  if (comparison?.type !== "compared") {
    return;
  }
  totals.compared += 1;
  totals.lost += comparison.lost;
  totals.gained += comparison.gained;
  totals.keyless.before += comparison.keyless.before;
  totals.keyless.after += comparison.keyless.after;
  if (comparison.lost > 0) {
    totals.losing += 1;
  }
  if (accepted) {
    totals.accepted += 1;
  }
};

export const addLawLinks = (
  totals: ReplayLawLinkTotals,
  links: ReplayLawLinks | undefined,
): void => {
  if (links?.type !== "re-extracted") {
    return;
  }
  totals.reextracted += 1;
  totals.stored += links.stored;
};

/** Whether an apply writes a row whose write would drop a stored reference. */
export const REPLAY_CITATION_LOSS_POLICY = {
  /** The row is held: not written, recorded with its counts. */
  HOLD: "hold",
  /** The row is written, and the accepted loss recorded with it. */
  ACCEPT: "accept",
} as const;

export type ReplayCitationLossPolicy =
  (typeof REPLAY_CITATION_LOSS_POLICY)[keyof typeof REPLAY_CITATION_LOSS_POLICY];
