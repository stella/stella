import { panic } from "better-result";
import { type SQL, sql, type SQLWrapper } from "drizzle-orm";

import {
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import type { CorpusProjectionRevision } from "@/api/lib/legal-search/corpus-index-revision-clause";

/**
 * Which copy of a row a corpus search answers with, for every family. Each
 * family states how its rows name their generation and their index; what makes
 * a copy answer is decided here alone.
 */

type CorpusCopyEntity = {
  family: CorpusFamily;
  /** The generation resolved for the row, never one a reader assumed. */
  generation: SQLWrapper | string;
  /** The row's id, qualified by its table. */
  entityId: SQLWrapper;
};

const appliedRevisionOf = ({
  family,
  generation,
  entityId,
}: CorpusCopyEntity): SQL => sql`(
    SELECT projection_state.applied_revision
    FROM ${corpusIndexProjectionStates} projection_state
    WHERE projection_state.family = ${family}
      AND projection_state.generation = ${generation}
      AND projection_state.entity_id = ${entityId}
  )`;

/**
 * The revision the generation recorded as applied for the row, by the states
 * table's primary key. Read beside `corpusCopyStateAnswers`, it names the copy
 * a passage read may return.
 */
export const corpusAppliedRevision = (entity: CorpusCopyEntity) =>
  sql<CorpusProjectionRevision | null>`${appliedRevisionOf(entity)}`;

/** Only an applied revision with exactly one physical passage proves a singleton. */
export const corpusAppliedCopyCanRecur = (entity: CorpusCopyEntity) =>
  sql<boolean>`coalesce((
    SELECT intent.expected_document_count
    FROM ${corpusIndexProjectionIntents} intent
    WHERE intent.id = ${appliedRevisionOf(entity)}
  ), 0) <> 1`;

/**
 * Which applied copy a read may stand on.
 *
 * `served`: any applied copy. A search hit or a provider row shows the copy's
 * snippet and nothing it must agree with, so a queued upsert keeps it served.
 *
 * `current`: only a copy equal to what the generation wants (epoch,
 * fingerprint and index). A read that pairs the copy's text with the row's
 * current AST, as research does with court paragraph numbers, must not pair an
 * old excerpt with new numbering; it falls back to the AST while an upsert is
 * queued.
 */
export type CorpusCopy = "served" | "current";

const copyIsCurrent = (copy: CorpusCopy): SQL => {
  switch (copy) {
    case "served":
      return sql``;
    case "current":
      return sql`
        AND ${corpusIndexProjectionStates.appliedEpoch} = ${corpusIndexProjectionStates.desiredEpoch}
        AND ${corpusIndexProjectionStates.appliedFingerprint} = ${corpusIndexProjectionStates.desiredFingerprint}
        AND ${corpusIndexProjectionStates.appliedIndexId} = ${corpusIndexProjectionStates.desiredIndexId}`;
    default:
      copy satisfies never;
      return panic(`Unhandled corpus copy: ${String(copy)}`);
  }
};

type CorpusCopyStateOptions = CorpusCopyEntity & {
  /** The index the generation routes the row's current jurisdiction to. */
  routedIndexId: SQLWrapper;
  copy: CorpusCopy;
};

/**
 * The projection state, read from `corpus_index_projection_states`, whose copy
 * answers for the row: an applied upsert whose revision sits in the index the
 * generation routes the row's current jurisdiction to, with no erasure queued.
 *
 * A queued upsert keeps the applied copy served until the new one lands:
 * passage reads name `applied_revision`, so a hit always comes from the copy
 * recorded here, and PostgreSQL has already decided from the stored row
 * whether it may be shown and which filters it meets. Index lag can make a
 * snippet one parse old, never hide a row that was found before. A generation
 * whose hits do not carry their revision holds one copy at a time, so the
 * named copy is the only one a hit can come from there too.
 *
 * An applied upsert always names its revision (the states table's
 * `applied_shape` check), so the predicate does not repeat that: restating it
 * would match the partial census index and steer the planner off the primary
 * key this lookup is registered on.
 */
export const corpusCopyStateAnswers = ({
  family,
  generation,
  entityId,
  routedIndexId,
  copy,
}: CorpusCopyStateOptions): SQL => sql`
        ${corpusIndexProjectionStates.family} = ${family}
        AND ${corpusIndexProjectionStates.generation} = ${generation}
        AND ${corpusIndexProjectionStates.entityId} = ${entityId}
        AND ${corpusIndexProjectionStates.desiredAction} = 'upsert'
        AND ${corpusIndexProjectionStates.appliedAction} = 'upsert'
        AND ${corpusIndexProjectionStates.appliedIndexId} = (${routedIndexId})${copyIsCurrent(copy)}`;
