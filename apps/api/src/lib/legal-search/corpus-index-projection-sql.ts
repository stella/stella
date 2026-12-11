import { panic } from "better-result";
import { type Column, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import type { CorpusRevisionRetrieval } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS,
  CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES,
  CORPUS_INDEX_APPEND_PRODUCING_INTENT_STATUSES,
  CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES,
  CORPUS_INDEX_DELETING_INTENT_STATUSES,
  CORPUS_INDEX_OUTSTANDING_INDEX_QUIESCENT_STATUSES,
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS,
  CORPUS_INDEX_PROJECTION_LEGACY_SINGLE_APPEND_REQUEST_CAP,
  CORPUS_INDEX_QUIESCENT_INTENT_STATUSES,
  type CorpusIndexAppendHold,
  type CorpusIndexDesiredAction,
  type CorpusIndexIntentStatus,
  corpusIndexIntentStatusesWithCopy,
} from "@/api/lib/legal-search/corpus-index-projection-contract";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

/** The lifecycle vocabularies are snake_case words; nothing else is inlined. */
const LIFECYCLE_LITERAL = /^[a-z][a-z_]*$/u;

const sqlLiteralValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) =>
      LIFECYCLE_LITERAL.test(value)
        ? sql.raw(`'${value}'`)
        : panic(`Not a lifecycle literal: ${JSON.stringify(value)}`),
    ),
    sql.raw(","),
  );

/** A projection lifecycle column, typed by the vocabulary it stores. */
type LifecycleColumn<Value extends string> = Column & {
  readonly _: { readonly data: Value };
};

/** A column's closed vocabulary; a free-text column has none. */
type LifecycleValue<Value extends string> = string extends Value
  ? never
  : NoInfer<Value>;

/*
 * Comparisons of the projection tables' lifecycle columns, with the compared
 * values written into the statement as literals. Partial indexes of these
 * tables are keyed on these columns' values (the revision census, cleanup,
 * settlement, proof and append-epoch indexes; the pending, erasure and
 * census indexes of states). A generic plan can match such an index only
 * when the query's own predicate names the same constants; a bound value
 * stays a parameter there, and the read falls back to an index that holds
 * the whole revision history. The `partial-index-literal` lint routes every
 * comparison of these columns here. The values are code constants of each
 * column's closed vocabulary, never input.
 */

export const lifecycleIs = <Value extends string>(
  column: LifecycleColumn<Value>,
  value: LifecycleValue<Value>,
): SQL => sql`${column} = ${sqlLiteralValues([value])}`;

export const lifecycleIsNot = <Value extends string>(
  column: LifecycleColumn<Value>,
  value: LifecycleValue<Value>,
): SQL => sql`${column} <> ${sqlLiteralValues([value])}`;

export const lifecycleIn = <Value extends string>(
  column: LifecycleColumn<Value>,
  values: readonly LifecycleValue<Value>[],
): SQL =>
  values.length === 0
    ? sql`false`
    : sql`${column} IN (${sqlLiteralValues(values)})`;

/** A raw column reference (a self-joined alias) inside a statement's text. */
export const lifecycleRawIn = (
  column: SQL,
  values: readonly CorpusIndexIntentStatus[],
): SQL =>
  values.length === 0
    ? sql`false`
    : sql`${column} IN (${sqlLiteralValues(values)})`;

/** A counter a partial index is keyed on, compared with a literal count. */
export const lifecycleCountIs = (
  column: Column & { readonly _: { readonly data: number } },
  count: number,
): SQL =>
  Number.isSafeInteger(count) && count >= 0
    ? sql`${column} = ${sql.raw(String(count))}`
    : panic(`Not a lifecycle count: ${String(count)}`);

type CorpusProjectionWorkColumns = {
  workStatus: SQLWrapper;
  appliedAction: SQLWrapper;
  desiredAction: SQLWrapper;
  appliedEpoch: SQLWrapper;
  desiredEpoch: SQLWrapper;
  appliedFingerprint: SQLWrapper;
  desiredFingerprint: SQLWrapper;
  appliedIndexId: SQLWrapper;
  desiredIndexId: SQLWrapper;
};

/** The request cap check: one of the powers of two the contract lists. */
export const corpusIndexProjectionAppendRequestCapIsValid = (
  appendRequestCap: SQLWrapper,
) =>
  sql`${appendRequestCap} IN (${sql.raw(CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS.join(", "))})`;

type CorpusProjectionAppendRequestCapColumns = {
  appendMode: SQLWrapper;
  appendRequestCap: SQLWrapper;
};

/**
 * An entity's effective request cap, the SQL twin of
 * `corpusIndexProjectionAppendRequestCapOf`: a row the retired `single` mode
 * still marks is capped at the legacy single cap.
 */
export const corpusIndexProjectionAppendRequestCap = ({
  appendMode,
  appendRequestCap,
}: CorpusProjectionAppendRequestCapColumns): SQL<number> =>
  sql<number>`CASE WHEN ${appendMode} = 'single'
    THEN LEAST(${appendRequestCap}, ${sql.raw(String(CORPUS_INDEX_PROJECTION_LEGACY_SINGLE_APPEND_REQUEST_CAP))})
    ELSE ${appendRequestCap}
  END`;

/** The entity is not capped below a full request. */
export const corpusIndexProjectionAppendRequestIsFull = (
  columns: CorpusProjectionAppendRequestCapColumns,
): SQL<boolean> =>
  sql<boolean>`${corpusIndexProjectionAppendRequestCap(columns)} = ${sql.raw(String(CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL))}`;

/** One source of truth for the scheduler and its partial queue index. */
export const corpusIndexProjectionNeedsWork = ({
  workStatus,
  appliedAction,
  desiredAction,
  appliedEpoch,
  desiredEpoch,
  appliedFingerprint,
  desiredFingerprint,
  appliedIndexId,
  desiredIndexId,
}: CorpusProjectionWorkColumns) => sql`(
  ${workStatus} = 'repair_scheduled'
  OR (
    ${workStatus} IN ('eligible', 'retry_scheduled')
    AND (
      ${appliedAction} IS NULL
      OR ${appliedAction} IS DISTINCT FROM ${desiredAction}
      OR ${appliedEpoch} IS DISTINCT FROM ${desiredEpoch}
      OR ${appliedFingerprint} IS DISTINCT FROM ${desiredFingerprint}
      OR ${appliedIndexId} IS DISTINCT FROM ${desiredIndexId}
    )
  )
)`;

/**
 * One source of truth for the `query_only` append queue and its partial
 * index: this row names no revision that is still live. Readers of such a
 * generation cannot tell two copies of an entity apart, so a replacement of a
 * named copy stays out until that copy settles, and a claim costs the rows it
 * can take rather than every replacement still waiting its turn. A generation
 * whose hits carry their revision appends a replacement beside the copy its
 * state names (`corpusIndexProjectionAppendGateIsClear`), so its walk does
 * not read this. The queue's append-gate probe
 * (`corpusIndexProjectionIntentHoldsAppend`) remains the authority; this only
 * keeps the walk from reaching what it would refuse.
 */
export const corpusIndexProjectionAppendIsUnblocked = ({
  appliedRevision,
  appliedRevisionSettled,
}: {
  appliedRevision: SQLWrapper;
  appliedRevisionSettled: SQLWrapper;
}) => sql`(${appliedRevision} IS NULL OR ${appliedRevisionSettled})`;

/**
 * One source of truth for the stored-revision append walk: this row names no
 * live revision, or names one whose replacement is at a newer epoch, which is
 * appended beside it. A row that names a live revision at its own desired
 * epoch (a repair of the served revision itself) cannot be appended: that
 * epoch's append row is the named revision, so a reservation would find its
 * place taken. The walk never offers such a row, so it never holds the queue
 * head while takeable rows wait behind it.
 */
export const corpusIndexProjectionAppendIsReachableBesideNamedCopy = ({
  appliedRevision,
  appliedRevisionSettled,
  appliedEpoch,
  desiredEpoch,
}: {
  appliedRevision: SQLWrapper;
  appliedRevisionSettled: SQLWrapper;
  appliedEpoch: SQLWrapper;
  desiredEpoch: SQLWrapper;
}) =>
  sql`(${appliedRevision} IS NULL OR ${appliedRevisionSettled} OR ${desiredEpoch} > ${appliedEpoch})`;

export const corpusIndexProjectionIsBlocked = (workStatus: SQLWrapper) =>
  sql`${workStatus} = 'blocked'`;

type CorpusProjectionServedColumns = {
  revisionId: SQLWrapper;
  appliedRevision: SQLWrapper;
  desiredAction: SQLWrapper;
  appliedAction: SQLWrapper;
};

/** Readers are served this revision: an upsert state names it as applied. */
export const corpusIndexProjectionStateServesRevision = ({
  revisionId,
  appliedRevision,
  desiredAction,
  appliedAction,
}: CorpusProjectionServedColumns) => sql`(
  ${appliedRevision} = ${revisionId}
  AND ${desiredAction} = 'upsert'
  AND ${appliedAction} = 'upsert'
)`;

type CorpusProjectionUntouchedColumns = CorpusProjectionServedColumns & {
  revisionEpoch: SQLWrapper;
  cleanupAttempts: SQLWrapper;
  revisionAppliedAt: SQLWrapper;
  lastError: SQLWrapper;
  appliedEpoch: SQLWrapper;
  desiredEpoch: SQLWrapper;
};

type CorpusProjectionRestoreColumns = CorpusProjectionUntouchedColumns & {
  revisionFingerprint: SQLWrapper;
  revisionIndexId: SQLWrapper;
  desiredFingerprint: SQLWrapper;
  desiredIndexId: SQLWrapper;
};

type CorpusProjectionKeptColumns = CorpusProjectionUntouchedColumns & {
  revisionIndexId: SQLWrapper;
  desiredIndexId: SQLWrapper;
  /** `corpusProjectionErasureIsExcluded` since the revision's reservation. */
  erasureExcluded: SQLWrapper;
};

/**
 * A queued copy that is whole and served: its state still names it as an
 * upsert copy at the revision's own epoch, and no delete can have reached it.
 *
 * - `cleanup_attempts = 0`: no claim ever took it, and only a claim leads to
 *   an engine delete (the claim counts the attempt before the delete is sent,
 *   and the count never decreases).
 * - `last_error IS NULL` and `applied_at IS NOT NULL`: replacement
 *   preparation queued it from `applied`. Any recorded reason (an erasure, an
 *   undone erasure, drift repair, a failed append) means the copy is never
 *   restored.
 */
const revisionIsUntouchedServedCopy = ({
  revisionEpoch,
  cleanupAttempts,
  revisionAppliedAt,
  lastError,
  appliedEpoch,
  desiredEpoch,
  ...served
}: CorpusProjectionUntouchedColumns) => sql`(
  ${corpusIndexProjectionStateServesRevision(served)}
  AND ${cleanupAttempts} = 0
  AND ${revisionAppliedAt} IS NOT NULL
  AND ${lastError} IS NULL
  AND ${appliedEpoch} = ${revisionEpoch}
  AND ${desiredEpoch} > ${revisionEpoch}
)`;

/**
 * A `cleanup_pending` revision that may return to `applied` on the projection
 * rows alone: its state still serves it untouched, and the copy is provably
 * the one readers are to be served, by either of:
 *
 * - `desired_epoch = epoch + 1`: exactly one desired change separates the
 *   revision from the desired state. The state guard admits a change of the
 *   desired action, fingerprint or index only at a strictly newer epoch, so
 *   an erasure and its undo take two epochs, and preparation queued the
 *   revision only once the desired epoch had passed it, so no change came
 *   after the queueing;
 * - the desired fingerprint and index equal the revision's: the copy holds
 *   exactly what the state desires, whatever came in between.
 *
 * A canonical change moves the desired epoch, so a queued copy can lose the
 * first proof while it waits. What becomes of it then is the cleanup claim's
 * decision (`corpusIndexProjectionRevisionKeepsServing`). The database guard on
 * `cleanup_pending -> applied` repeats both predicates.
 */
export const corpusIndexProjectionRevisionIsRestorable = ({
  revisionFingerprint,
  revisionIndexId,
  desiredFingerprint,
  desiredIndexId,
  ...untouched
}: CorpusProjectionRestoreColumns) => sql`(
  ${revisionIsUntouchedServedCopy(untouched)}
  AND (
    ${untouched.desiredEpoch} = ${untouched.revisionEpoch} + 1
    OR (
      ${desiredFingerprint} = ${revisionFingerprint}
      AND ${desiredIndexId} = ${revisionIndexId}
    )
  )
)`;

/**
 * A `cleanup_pending` revision more than one desired change behind, with other
 * content than the state desires, that still returns to `applied`: its state
 * serves it untouched from the index the state desires, and no erasure is
 * recorded since it was reserved (`corpusProjectionErasureIsExcluded`, passed
 * as `erasureExcluded`), so it keeps serving like every other superseded copy.
 *
 * A copy in another index than the desired one is left out: the append to the
 * desired index takes its place.
 */
export const corpusIndexProjectionRevisionKeepsServing = ({
  erasureExcluded,
  revisionIndexId,
  desiredIndexId,
  ...untouched
}: CorpusProjectionKeptColumns) => sql`(
  ${revisionIsUntouchedServedCopy(untouched)}
  AND ${desiredIndexId} = ${revisionIndexId}
  AND ${erasureExcluded}
)`;

type CorpusProjectionNamedCopyColumns = {
  desiredAction: SQLWrapper;
  appliedAction: SQLWrapper;
  appliedRevision: SQLWrapper;
  appliedEpoch: SQLWrapper;
  desiredEpoch: SQLWrapper;
  appliedFingerprint: SQLWrapper;
  desiredFingerprint: SQLWrapper;
  appliedIndexId: SQLWrapper;
  desiredIndexId: SQLWrapper;
};

/**
 * An upsert state names an upsert copy that two or more desired changes
 * separate from the desired state, and the copy holds other content than the
 * state desires: a superseded copy that is not provably current, since an
 * erasure and its undo also take two changes.
 *
 * An upsert write by the desired writer leaves `desired_at` unchanged once a
 * state is in this shape, so from then on it records when the copy fell this
 * far behind and no later upsert write (an epoch-only reconciliation, a
 * ranking-signal re-projection, another content change) moves it past the
 * one-off pass's cutover. The pass (`retireLegacyUnprovenServedCopiesTx`)
 * considers such a copy only when that instant precedes the cutover, and
 * retires it only with a recorded erasure. Both go together once the pass has
 * run.
 */
export const corpusIndexProjectionNamedCopyTrailsTwoChanges = ({
  desiredAction,
  appliedAction,
  appliedRevision,
  appliedEpoch,
  desiredEpoch,
  appliedFingerprint,
  desiredFingerprint,
  appliedIndexId,
  desiredIndexId,
}: CorpusProjectionNamedCopyColumns) => sql`(
  ${desiredAction} = 'upsert'
  AND ${appliedAction} = 'upsert'
  AND ${appliedRevision} IS NOT NULL
  AND ${desiredEpoch} >= ${appliedEpoch} + 2
  AND (${desiredFingerprint}, ${desiredIndexId})
    IS DISTINCT FROM (${appliedFingerprint}, ${appliedIndexId})
)`;

/**
 * One source of truth for "a queued cleanup may be claimed now": its fence has
 * passed and no lease holds it. Shared by the claim's unlocked page and the row
 * lock that follows it, because a row can leave the queue and return with a
 * later fence in between, and the lock must not claim it early.
 */
export const corpusIndexProjectionCleanupIsDue = ({
  cleanupNotBefore,
  leaseExpiresAt,
}: {
  cleanupNotBefore: SQLWrapper;
  leaseExpiresAt: SQLWrapper;
}) => sql`(
  ${cleanupNotBefore} <= clock_timestamp()
  AND (${leaseExpiresAt} IS NULL OR ${leaseExpiresAt} <= clock_timestamp())
)`;

/** One source of truth for the partial append-epoch uniqueness boundary. */
export const corpusIndexProjectionProducesAppend = (status: SQLWrapper) =>
  sql`${status} IN (${sqlLiteralValues(CORPUS_INDEX_APPEND_PRODUCING_INTENT_STATUSES)})`;

/**
 * One source of truth for "this entity still owes the index an exact action",
 * shared by the erasure anti-join and, under `query_only` retrieval, the
 * append one (`corpusIndexProjectionIntentHoldsAppend`). The partial index that answers
 * them leaves out a subset of these statuses
 * (`corpusIndexProjectionOutstandingIndexPredicate`), so PostgreSQL proves
 * this predicate implies the index's and the probe never walks an entity's
 * settled or cancelled history, however long it grows.
 */
export const corpusIndexProjectionIntentIsOutstanding = (status: SQLWrapper) =>
  sql`${status} NOT IN (${sqlLiteralValues(CORPUS_INDEX_QUIESCENT_INTENT_STATUSES)})`;

/**
 * One source of truth for "this other revision holds back a new append of its
 * entity" (`CORPUS_INDEX_INTENT_APPEND_GATE`), read through
 * `corpusIndexProjectionAppendGateIsClear`. Under `query_only` retrieval it is the outstanding
 * predicate itself. Under `stored` retrieval a revision being deleted, its
 * delete committed or not, is left out as well; the list it excludes still
 * contains every status the outstanding partial index leaves out, so the
 * index keeps answering the probe.
 */
const corpusIndexProjectionIntentHoldsAppend = (
  status: SQLWrapper,
  retrieval: CorpusRevisionRetrieval,
) => {
  switch (retrieval.type) {
    case "query_only":
      return corpusIndexProjectionIntentIsOutstanding(status);
    case "stored":
      return sql`${status} NOT IN (${sqlLiteralValues([
        ...CORPUS_INDEX_QUIESCENT_INTENT_STATUSES,
        ...CORPUS_INDEX_DELETING_INTENT_STATUSES,
        ...CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES,
      ])})`;
    default:
      retrieval satisfies never;
      return panic(`Unhandled revision retrieval: ${String(retrieval)}`);
  }
};

/** A revision whose exact delete is queued or may be in flight. */
const corpusIndexProjectionIntentIsDeleting = (status: SQLWrapper) =>
  sql`${status} IN (${sqlLiteralValues(CORPUS_INDEX_DELETING_INTENT_STATUSES)})`;

/** A revision being deleted, its delete committed or not. */
const corpusIndexProjectionIntentIsDeletingOrCommitted = (status: SQLWrapper) =>
  sql`${status} IN (${sqlLiteralValues([
    ...CORPUS_INDEX_DELETING_INTENT_STATUSES,
    ...CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES,
  ])})`;

/** Another revision of the entity, as the append gate reads it. */
type CorpusProjectionGateRevision = {
  status: SQLWrapper;
  id: SQLWrapper;
};

/** The revision the state names as applied: the copy readers are given. */
const corpusIndexProjectionIntentIsNamedApplied = (
  { status, id }: CorpusProjectionGateRevision,
  namedRevision: SQLWrapper,
) =>
  sql`(${status} = 'applied' AND ${id} IS NOT DISTINCT FROM ${namedRevision})`;

export type CorpusProjectionAppendGateOptions = {
  /**
   * A subquery selecting the entity's other revisions that meet `condition`,
   * correlated by the caller.
   */
  others: (condition: (revision: CorpusProjectionGateRevision) => SQL) => SQL;
  /** The revision the entity's state names as applied. */
  namedRevision: SQLWrapper;
  retrieval: CorpusRevisionRetrieval;
};

/** At most `max` of the entity's other revisions meet `condition`. */
const atMostOthers = (
  others: CorpusProjectionAppendGateOptions["others"],
  condition: (revision: CorpusProjectionGateRevision) => SQL,
  max: number,
) =>
  sql`(SELECT count(*) FROM (${others(condition)} LIMIT ${sql.raw(String(max + 1))}) AS counted) <= ${sql.raw(String(max))}`;

/**
 * The gate's terms in the order a hold is named, each the condition that
 * clears it. `corpusIndexProjectionAppendGateIsClear` is their conjunction,
 * evaluated in this order, and `corpusIndexProjectionAppendHold` names the
 * first one that fails, so the two cannot disagree.
 */
const appendGateTerms = ({
  others,
  namedRevision,
  retrieval,
}: CorpusProjectionAppendGateOptions): readonly (readonly [
  Exclude<CorpusIndexAppendHold, "clear">,
  SQL,
])[] => {
  switch (retrieval.type) {
    case "query_only":
      return [
        [
          "held_by_revision",
          sql`NOT EXISTS (${others(({ status }) => corpusIndexProjectionIntentIsOutstanding(status))})`,
        ],
      ];
    case "stored": {
      const isNamed = (revision: CorpusProjectionGateRevision) =>
        corpusIndexProjectionIntentIsNamedApplied(revision, namedRevision);
      return [
        [
          "held_by_revision",
          sql`NOT EXISTS (${others(
            (
              revision,
            ) => sql`${corpusIndexProjectionIntentHoldsAppend(revision.status, retrieval)}
            AND NOT ${isNamed(revision)}`,
          )})`,
        ],
        [
          "held_by_deleting_revisions",
          atMostOthers(
            others,
            (revision) =>
              sql`(${corpusIndexProjectionIntentIsDeleting(revision.status)} OR ${isNamed(revision)})`,
            CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS,
          ),
        ],
        [
          "held_by_unsettled_deletes",
          atMostOthers(
            others,
            (revision) =>
              sql`(${corpusIndexProjectionIntentIsDeletingOrCommitted(revision.status)} OR ${isNamed(revision)})`,
            CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES - 1,
          ),
        ],
      ];
    }
    default:
      retrieval satisfies never;
      return panic(`Unhandled revision retrieval: ${String(retrieval)}`);
  }
};

/**
 * One source of truth for "nothing holds back a new append of this entity",
 * shared by the append queue, the operator's unpark and the deferred-state
 * wake. `others(condition)` is a subquery selecting the entity's other
 * revisions that meet `condition`, correlated by the caller, and
 * `namedRevision` is the revision its state names as applied.
 *
 * - `query_only`: no other revision is outstanding, the named one included:
 *   readers cannot tell two copies apart, so a replacement waits for the
 *   named copy to settle.
 * - `stored`: readers are given only the named copy, so a replacement is
 *   appended beside it, and its proof retires the named copy in the same
 *   transaction that names the replacement. No other revision holds the
 *   append (`corpusIndexProjectionIntentHoldsAppend`; the named copy does
 *   not); the older copies no delete has been committed for, the named copy
 *   that proof will retire counted with them, are at most
 *   `CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS`; and the older copies in
 *   all, those under a committed delete included, leave room for the new one
 *   within `CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES`.
 */
export const corpusIndexProjectionAppendGateIsClear = (
  options: CorpusProjectionAppendGateOptions,
): SQL => {
  const terms = appendGateTerms(options).map(([, clears]) => clears);
  const last = terms.at(-1) ?? panic("The append gate has no terms");
  // A CASE, not AND: PostgreSQL may evaluate AND's operands in any order,
  // and the counts must not run for an entity a revision in flight already
  // holds, the prefix every reservation walks again.
  return sql`(${sqlCaseFragment({
    branches: terms
      .slice(0, -1)
      .map((clears) => sql`WHEN NOT ${clears} THEN false`),
    fallback: last,
  })})`;
};

const APPEND_GATE_CLEAR = "clear" satisfies CorpusIndexAppendHold;

/**
 * Which hold the append gate puts on the entity (`CORPUS_INDEX_APPEND_HOLDS`),
 * for the operator surfaces that name it; the queue reads the gate itself.
 */
export const corpusIndexProjectionAppendHold = (
  options: CorpusProjectionAppendGateOptions,
): SQL<CorpusIndexAppendHold> =>
  sql<CorpusIndexAppendHold>`(${sqlCaseFragment({
    branches: appendGateTerms(options).map(
      ([hold, clears]) => sql`WHEN NOT ${clears} THEN ${sql.raw(`'${hold}'`)}`,
    ),
    fallback: sql.raw(`'${APPEND_GATE_CLEAR}'`),
  })})`;

/** The outstanding-intent partial index's own predicate, as it was built. */
export const corpusIndexProjectionOutstandingIndexPredicate = (
  status: SQLWrapper,
) =>
  sql`${status} NOT IN (${sqlLiteralValues(CORPUS_INDEX_OUTSTANDING_INDEX_QUIESCENT_STATUSES)})`;

const ERASE_ACTION: CorpusIndexDesiredAction = "erase";
const ERASE_ACTION_LITERAL = sql.raw(`'${ERASE_ACTION}'`);
const UPSERT_ACTION: CorpusIndexDesiredAction = "upsert";
const UPSERT_ACTION_LITERAL = sql.raw(`'${UPSERT_ACTION}'`);

type CorpusProjectionRevisionCopyColumns = {
  status: SQLWrapper;
  cleanupAttempts: SQLWrapper;
};

const statusHasCopy = (
  status: SQLWrapper,
  copy: Parameters<typeof corpusIndexIntentStatusesWithCopy>[0],
) =>
  sql`${status} IN (${sqlLiteralValues(corpusIndexIntentStatusesWithCopy(copy))})`;

/**
 * A delete of this revision may have been issued and is not proven yet: it is
 * at or past the cleanup claim (`CORPUS_INDEX_NAMED_REVISION_COPY`), short of
 * settlement. One source of truth for the at-risk branch and the partial
 * intent index that answers it.
 */
export const corpusIndexProjectionRevisionDeleteIsUnproven = ({
  status,
  cleanupAttempts,
}: CorpusProjectionRevisionCopyColumns) => sql`(
  ${statusHasCopy(status, "delete_unproven")}
  OR (${statusHasCopy(status, "intact_until_claimed")} AND ${cleanupAttempts} > 0)
)`;

/**
 * The copy of a named revision is whole: applied, or queued for cleanup with
 * no delete issued. Once a delete may have been issued the revision is never
 * restored, so nothing a writer of desired state does brings its copy back.
 */
export const corpusIndexProjectionRevisionCopyIsIntact = ({
  status,
  cleanupAttempts,
}: CorpusProjectionRevisionCopyColumns) => sql`(
  ${statusHasCopy(status, "intact")}
  OR (${statusHasCopy(status, "intact_until_claimed")} AND ${cleanupAttempts} = 0)
)`;

type CorpusProjectionServingStateColumns = {
  desiredAction: SQLWrapper;
  appliedAction: SQLWrapper;
  appliedRevision: SQLWrapper;
  appliedRevisionSettled: SQLWrapper;
};

type CorpusProjectionServingColumns = {
  state: CorpusProjectionServingStateColumns;
  /** The revision `applied_revision` names, joined by its primary key. */
  revision: CorpusProjectionRevisionCopyColumns;
};

const wantsUpsert = (desiredAction: SQLWrapper) =>
  sql`${desiredAction} = ${UPSERT_ACTION_LITERAL}`;

/**
 * A named revision means an applied upsert (the states table's `applied_shape`
 * check), so the predicate does not restate the action: restating it would
 * match the partial census index and steer a lookup off the primary key.
 */
const namesLiveRevision = ({
  appliedRevision,
  appliedRevisionSettled,
}: CorpusProjectionServingStateColumns) =>
  sql`${appliedRevision} IS NOT NULL AND NOT ${appliedRevisionSettled}`;

/** The absent branch on the state row alone, shared with its partial index. */
export const corpusIndexProjectionIsAbsent = ({
  desiredAction,
  appliedAction,
  appliedRevisionSettled,
}: Omit<CorpusProjectionServingStateColumns, "appliedRevision">) => sql`(
  ${wantsUpsert(desiredAction)}
  AND (${appliedAction} = ${ERASE_ACTION_LITERAL} OR ${appliedRevisionSettled})
)`;

/**
 * Whether readers can reach a copy of the entity. Readers address the revision
 * `applied_revision` names, whatever its status, so the entity is served
 * exactly while that revision's copy is whole.
 *
 * - `served`: an upsert is wanted and the named copy is whole: applied, or
 *   queued for cleanup with no delete issued. A newer upsert may be queued;
 *   the old copy answers.
 * - `at_risk`: an upsert is wanted and a delete of the named copy may have
 *   been issued, not yet proven. The copy vanishes once the engine applies
 *   the delete.
 * - `absent`: an upsert is wanted and nothing answers: the named revision's
 *   delete settled, or an erasure applied before the upsert came back.
 * - `never_applied`: an upsert is wanted and nothing was ever applied: a new
 *   entity on its first append. Expected lag, not a defect.
 * - `erased`: an erasure is wanted, so nothing should be served.
 *
 * The branches are disjoint and together total over the states table's
 * checks, so each stands alone. `absent` reads the state row alone
 * (`applied_revision_settled` is trigger-kept equal to the named revision
 * having settled), so a partial index can carry it; `at_risk` needs the named
 * revision, whose own partial index carries it. Actions are literals for the
 * reason `corpusIndexProjectionErasureIsPending` gives.
 */
export const CORPUS_INDEX_PROJECTION_SERVING = {
  served: ({ state, revision }: CorpusProjectionServingColumns) => sql`(
    ${wantsUpsert(state.desiredAction)}
    AND ${namesLiveRevision(state)}
    AND ${corpusIndexProjectionRevisionCopyIsIntact(revision)}
  )`,
  at_risk: ({ state, revision }: CorpusProjectionServingColumns) => sql`(
    ${wantsUpsert(state.desiredAction)}
    AND ${namesLiveRevision(state)}
    AND ${corpusIndexProjectionRevisionDeleteIsUnproven(revision)}
  )`,
  absent: ({ state }: CorpusProjectionServingColumns) =>
    corpusIndexProjectionIsAbsent(state),
  never_applied: ({ state }: CorpusProjectionServingColumns) => sql`(
    ${wantsUpsert(state.desiredAction)}
    AND ${state.appliedAction} IS NULL
  )`,
  erased: ({ state }: CorpusProjectionServingColumns) =>
    sql`(${state.desiredAction} = ${ERASE_ACTION_LITERAL})`,
} as const;

export type CorpusIndexProjectionServing =
  keyof typeof CORPUS_INDEX_PROJECTION_SERVING;

type CorpusProjectionErasureColumns = {
  appliedAction: SQLWrapper;
  appliedEpoch: SQLWrapper;
  desiredAction: SQLWrapper;
  desiredEpoch: SQLWrapper;
};

/**
 * One source of truth for "this entity still owes the index an erasure",
 * shared by the erasure claim and by the partial index that serves it. The
 * action is written as a literal rather than bound: PostgreSQL uses a partial
 * index only where it can prove the index predicate from the query's, and a
 * generic plan over `desired_action = $n` proves nothing, so the claim would
 * read the whole table however few erasures are pending.
 */
export const corpusIndexProjectionErasureIsPending = ({
  appliedAction,
  appliedEpoch,
  desiredAction,
  desiredEpoch,
}: CorpusProjectionErasureColumns) => sql`(
  ${desiredAction} = ${ERASE_ACTION_LITERAL}
  AND (
    ${appliedAction} IS DISTINCT FROM ${ERASE_ACTION_LITERAL}
    OR ${appliedEpoch} IS DISTINCT FROM ${desiredEpoch}
  )
)`;
