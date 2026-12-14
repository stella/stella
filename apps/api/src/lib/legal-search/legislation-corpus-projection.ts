import { inArray, type SQL, sql } from "drizzle-orm";

import {
  corpusIndexProjectionStates,
  legislationDocuments,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { requireCorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusIndexIdSqlFromManifest } from "@/api/lib/legal-search/corpus-index-route-sql";
import {
  corpusAppliedCopyCanRecur,
  corpusAppliedRevision,
  corpusCopyStateAnswers,
} from "@/api/lib/legal-search/corpus-index-served-copy";

const LEGISLATION_FAMILY = "legislation" as const satisfies CorpusFamily;

/** The version as `generation` projects it, for a read beside its row. */
const legislationCopyOf = (generation: string) => ({
  family: LEGISLATION_FAMILY,
  generation,
  entityId: sql`${legislationDocuments}.${sql.identifier(legislationDocuments.id.name)}`,
});

/**
 * A Work can recur through another passage or another stored version. The
 * versions are asked first: their index is dense and near the candidate's own,
 * while the copy's passage count is a separate row per candidate.
 */
export const legislationCorpusWorkCanRecur = (generation: string) =>
  sql<boolean>`CASE WHEN EXISTS (
    SELECT 1 FROM ${legislationDocuments} sibling
    WHERE sibling.source_id = ${legislationDocuments}.${sql.identifier(legislationDocuments.sourceId.name)}
      AND sibling.eli = ${legislationDocuments}.${sql.identifier(legislationDocuments.eli.name)}
      AND sibling.language = ${legislationDocuments}.${sql.identifier(legislationDocuments.language.name)}
      AND sibling.id <> ${legislationDocuments}.${sql.identifier(legislationDocuments.id.name)}
  ) THEN true ELSE ${corpusAppliedCopyCanRecur(legislationCopyOf(generation))} END`;

/** The copy of the version a passage read may return (`corpusAppliedRevision`). */
export const legislationCorpusAppliedRevision = (generation: string) =>
  corpusAppliedRevision(legislationCopyOf(generation));

/**
 * Accept a physical hit only when this generation's applied copy answers for
 * the version (`corpusCopyStateAnswers`): a version whose text, window or
 * status changed keeps answering through that copy until its replacement is
 * applied. Status, dates and every filter are read from the stored row beside
 * this predicate, never from the copy.
 *
 * What lag can still hide: a version this generation has never applied, and a
 * date only the stored row's longer window covers, since the copy's shorter
 * one leaves it out of the engine's answer. Both last as long as the oldest
 * unapplied state (`caseLawFreshnessPendingStatesQuery`).
 *
 * The lookup is the states table's primary key, `(family, generation,
 * entity_id)`, once per candidate row. The candidate ids are stated on the
 * states side as well: the generation is a constant, so the planner may run
 * the lookup as a semi-join driven from the states table, and without the
 * ids that walks every state of the generation and probes the document for
 * each. With them either join order reads only the candidates' keys. The
 * caller's rows must be limited to the same ids, which keeps the predicate
 * equal to the per-row probe.
 */
export const servedLegislationCorpusProjection = (
  generation: string,
  candidateIds: readonly SafeId<"legislationDocument">[],
): SQL =>
  sql`EXISTS (
      SELECT 1
      FROM ${corpusIndexProjectionStates}
      WHERE ${inArray(corpusIndexProjectionStates.entityId, [...candidateIds])}
        AND ${corpusCopyStateAnswers({
          family: LEGISLATION_FAMILY,
          generation,
          entityId: legislationDocuments.id,
          routedIndexId: corpusIndexIdSqlFromManifest(
            requireCorpusIndexManifest(LEGISLATION_FAMILY, generation),
            legislationDocuments.country,
          ),
          copy: "served",
        })}
    )`;
