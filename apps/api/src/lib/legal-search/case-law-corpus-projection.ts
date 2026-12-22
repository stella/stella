import { inArray, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import {
  corpusIndexJurisdictionServing,
  corpusIndexProjectionStates,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { caseLawIndexIdSql } from "@/api/lib/legal-search/case-law-index-groups";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusAppliedProjection,
  corpusAppliedProjection,
  type CorpusProjectionRevision,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import {
  corpusAppliedCopyCanRecur,
  corpusAppliedRevision,
  type CorpusCopy,
  corpusCopyStateAnswers,
} from "@/api/lib/legal-search/corpus-index-served-copy";

const CASE_LAW_FAMILY = "case_law" as const satisfies CorpusFamily;

/**
 * The generation whose projection state answers for the decision's country:
 * the one the jurisdiction-serving pointer names, else the serving generation
 * the caller passes. The acceptance of an indexed hit follows the pointer and
 * nothing else, so it can never disagree with where the read went.
 */
export const caseLawCorpusServingGeneration = (generation: string) =>
  sql<string>`COALESCE((
    SELECT pointer.${sql.identifier(corpusIndexJurisdictionServing.generation.name)}
    FROM ${corpusIndexJurisdictionServing} pointer
    WHERE pointer.${sql.identifier(corpusIndexJurisdictionServing.family.name)} = ${CASE_LAW_FAMILY}
      AND pointer.${sql.identifier(corpusIndexJurisdictionServing.jurisdiction.name)} = ${publishedCaseLawDecisions.country}
  ), ${generation})`;

/** The decision as `generation` projects it, for a read beside its row. */
const caseLawCopyOf = (generation: string) => ({
  family: CASE_LAW_FAMILY,
  generation: caseLawCorpusServingGeneration(generation),
  entityId: sql`${publishedCaseLawDecisions}.${sql.identifier(publishedCaseLawDecisions.id.name)}`,
});

/** Whether another passage of the decision's applied copy can be a hit too. */
export const caseLawCorpusDocumentCanRecur = (generation: string) =>
  corpusAppliedCopyCanRecur(caseLawCopyOf(generation));

/** The copy of the decision a passage read may return (`corpusAppliedRevision`). */
export const caseLawCorpusAppliedRevision = (generation: string) =>
  corpusAppliedRevision(caseLawCopyOf(generation));

/**
 * The state whose copy answers for the decision (`corpusCopyStateAnswers`) at
 * `resolvedGeneration`, the generation the jurisdiction-serving pointer
 * resolved for the decision's country, never a bare generation.
 */
const acceptedCaseLawProjectionStateAt = (
  resolvedGeneration: SQLWrapper,
  copy: CorpusCopy,
): SQL =>
  corpusCopyStateAnswers({
    family: CASE_LAW_FAMILY,
    generation: resolvedGeneration,
    entityId: publishedCaseLawDecisions.id,
    routedIndexId: caseLawIndexIdSql(
      resolvedGeneration,
      publishedCaseLawDecisions.country,
    ),
    copy,
  });

/** The jurisdiction-serving pointer row of the decision's country. */
const caseLawDecisionPointer = sql`
        pointer.${sql.identifier(corpusIndexJurisdictionServing.family.name)} = ${CASE_LAW_FAMILY}
        AND pointer.${sql.identifier(corpusIndexJurisdictionServing.jurisdiction.name)} = ${publishedCaseLawDecisions.country}`;

/**
 * Accept a physical hit only when the generation that serves the decision's
 * country holds an applied copy of the decision in its current jurisdiction
 * and no erasure is queued: the one the jurisdiction-serving pointer names,
 * else the serving generation the caller passes.
 *
 * A queued erasure sets `desired_action` to erase and is not accepted. A
 * queued upsert is: the applied copy answers until the new one replaces it.
 * No row at all, or no applied upsert, means the generation does not hold the
 * decision.
 *
 * The pointer is joined rather than read by a scalar subquery, so the
 * generation is a plain column of the lookup and the states table's primary
 * key, `(family, generation, entity_id)`, answers it once per candidate row.
 */
const caseLawCorpusCopyExists = (generation: string, copy: CorpusCopy): SQL =>
  sql`EXISTS (
      SELECT 1
      FROM (VALUES (1)) serving_anchor (present)
      LEFT JOIN ${corpusIndexJurisdictionServing} pointer
        ON ${caseLawDecisionPointer}
      JOIN ${corpusIndexProjectionStates}
        ON ${acceptedCaseLawProjectionStateAt(sql`COALESCE(pointer.${sql.identifier(corpusIndexJurisdictionServing.generation.name)}, ${generation})`, copy)}
    )`;

export const servedCaseLawCorpusProjection = (generation: string): SQL =>
  caseLawCorpusCopyExists(generation, "served");

/** As `servedCaseLawCorpusProjection`, but only while no upsert is queued. */
export const currentCaseLawCorpusProjection = (generation: string): SQL =>
  caseLawCorpusCopyExists(generation, "current");

type RoutedCaseLawCopiesOptions = {
  /** The generation of the index the request's route resolved. */
  generation: string;
  ids: readonly SafeId<"caseLawDecision">[];
};

type RoutedCaseLawCopies =
  | {
      type: "copies";
      copies: {
        id: SafeId<"caseLawDecision">;
        revision: CorpusProjectionRevision;
      }[];
    }
  | { type: "route_changed" };

/**
 * The copy each decision is served from, for a question put to the index the
 * request's route resolved. One statement reads the copies and the generation
 * that serves them now: where the pointer has moved since the route was read,
 * these copies are another index's, and asking this one about them would make
 * a decision that answers look like one that does not.
 */
export const readRoutedCaseLawCopies = async (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  { generation, ids }: RoutedCaseLawCopiesOptions,
): Promise<RoutedCaseLawCopies> => {
  const rows = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      revision: caseLawCorpusAppliedRevision(generation),
      served: sql<boolean>`${servedCaseLawCorpusProjection(generation)}`,
      servingGeneration: caseLawCorpusServingGeneration(generation),
    })
    .from(publishedCaseLawDecisions)
    .where(inArray(publishedCaseLawDecisions.id, [...ids]))
    .limit(ids.length);
  return rows.some(({ servingGeneration }) => servingGeneration !== generation)
    ? { type: "route_changed" }
    : {
        type: "copies",
        copies: rows.flatMap(({ id, revision, served }) =>
          served && revision !== null ? [{ id, revision }] : [],
        ),
      };
};

/** Derive each accepted decision's retrieval contract from SQL's effective generation. */
export const caseLawAppliedProjections = (
  rows: Iterable<{
    id: string;
    appliedRevision: CorpusProjectionRevision | null;
    appliedGeneration: string;
  }>,
): ReadonlyMap<string, CorpusAppliedProjection> => {
  const applied = new Map<string, CorpusAppliedProjection>();
  for (const { id, appliedRevision, appliedGeneration } of rows) {
    if (appliedRevision === null) {
      continue;
    }
    applied.set(
      id,
      corpusAppliedProjection(
        requireCorpusIndexManifest(CASE_LAW_FAMILY, appliedGeneration),
        appliedRevision,
      ),
    );
  }
  return applied;
};
