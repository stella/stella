import { panic } from "better-result";

export const CORPUS_INDEX_DESIRED_ACTIONS = ["upsert", "erase"] as const;
export type CorpusIndexDesiredAction =
  (typeof CORPUS_INDEX_DESIRED_ACTIONS)[number];

export const CORPUS_INDEX_INTENT_STATUSES = [
  "reserved",
  "append_started",
  // Accepted by the engine; publication is proven separately, and only an
  // exact presence proof moves the revision to `applied`.
  "append_committed",
  "applied",
  "cleanup_pending",
  "cleanup_started",
  "cleanup_committed",
  "cleanup_stalled",
  "settled",
  "cancelled",
  // Nothing of the revision reached the index, so no delete is owed: an
  // offline revision an exact census found empty once its indexer had
  // certainly ended, or an ingest revision that was never accepted and either
  // refused before the engine persisted it or found empty by an exact census
  // after its proof deadline.
  "withdrawn",
] as const;
export type CorpusIndexIntentStatus =
  (typeof CORPUS_INDEX_INTENT_STATUSES)[number];

/**
 * How a started revision travels to the engine, recorded at its start.
 *
 * - `ingest_api`: one REST ingest request. Its outcome is unknown until the
 *   request answers, so an expired start goes to cleanup, where an exact
 *   census after its proof deadline withdraws it if nothing of it appeared.
 *   A refusal the engine answered before persisting anything withdraws it at
 *   once.
 * - `offline_indexer`: a local indexer run over a file, killed no later than
 *   `corpusProjectionOfflineIndexerKillDeadline` after the start. Its document
 *   count is stored at the start, so once that deadline has passed one exact
 *   census decides the revision: exact applies it, zero withdraws it, anything
 *   else goes to cleanup.
 */
export const CORPUS_INDEX_APPEND_DELIVERIES = [
  "ingest_api",
  "offline_indexer",
] as const;

/**
 * What a failure of a committed offline revision can be charged to, recorded
 * with the commit and read by every prover, so the outcome never depends on
 * which process decides the revision.
 *
 * - `documents`: the indexer ran to its own verdict on the file (it ingested,
 *   or failed on what the file held). The usual rules apply: a revision
 *   alone in its request is charged, and one withdrawn from a request of
 *   several halves its next request.
 * - `killed`: a request of several revisions killed at its deadline. Too
 *   large for the rate or held up by one revision, nobody can tell: a
 *   withdrawal halves the next request and charges nobody, and a retirement
 *   leaves the entity batched.
 * - `none`: nothing about the documents is known (refused, never delivered,
 *   a failure outside the indexer, or a start that expired unrecorded).
 *   Nobody is charged and no request is halved.
 *
 * An ingest revision carries none: its request's own outcome decides.
 */
export const CORPUS_INDEX_APPEND_FAULTS = [
  "documents",
  "killed",
  "none",
] as const;

export type CorpusIndexAppendFault =
  (typeof CORPUS_INDEX_APPEND_FAULTS)[number];

/**
 * The most revisions one offline request, one indexer file, may hold. A run
 * pays a process start, a commit and the merges at its exit whatever it
 * carries, so a request should be as large as its bytes allow (the batch
 * sizes by bytes below this); a request of one ingest-sized batch (512) would
 * multiply runs and splits per corpus by sixteen. Sixteen start transactions
 * of at most 512 rows each (`CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE`, the
 * bound on one transaction's row locks, parameters and guard work) cover it
 * inside the offline start window, and a revision that keeps its run from
 * publishing is alone after at most log2(8192) = 13 halvings.
 */
export const CORPUS_INDEX_OFFLINE_REQUEST_MAX_REVISIONS = 8192;

/**
 * What a generation-level launch probe must do with each intent state.
 * `applied` still needs the engine census because it may not be the revision
 * referenced by authoritative projection state.
 */
export const CORPUS_INDEX_INTENT_LAUNCH_DISPOSITION = {
  reserved: "blocking",
  append_started: "blocking",
  append_committed: "blocking",
  applied: "census_required",
  cleanup_pending: "blocking",
  cleanup_started: "blocking",
  cleanup_committed: "blocking",
  cleanup_stalled: "blocking",
  settled: "terminal",
  cancelled: "terminal",
  withdrawn: "terminal",
} as const satisfies Record<
  CorpusIndexIntentStatus,
  "blocking" | "census_required" | "terminal"
>;

export const CORPUS_INDEX_LAUNCH_BLOCKING_INTENT_STATUSES =
  CORPUS_INDEX_INTENT_STATUSES.filter(
    (status) => CORPUS_INDEX_INTENT_LAUNCH_DISPOSITION[status] === "blocking",
  );

/**
 * What another revision of an entity in each status does to a new append of
 * that entity.
 *
 * - `holds`: it can still create or expose an append (reserved through
 *   applied), or it waits for an operator (`cleanup_stalled`). The new
 *   append waits. One exception, in a generation whose hits carry their
 *   revision: the `applied` revision the entity's state names is the copy
 *   readers are given, and a replacement is appended beside it; the
 *   replacement's proof sends it to cleanup, so it counts toward the
 *   revisions being deleted instead (`corpusIndexProjectionAppendGateIsClear`).
 * - `deleting`: an exact delete of that revision is queued or may be in
 *   flight (`cleanup_pending`, `cleanup_started`), so the engine may not hold
 *   it yet; at most `CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS` of them,
 *   with the named copy, at once.
 * - `delete_committed`: the engine committed an exact delete of that
 *   revision (`cleanup_committed`, its opstamp recorded) and it waits only
 *   for the engine to apply it to every split, which can take the
 *   generation's split maturation period and more. It counts toward
 *   `CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES` only.
 *
 *   Every delete names its revision (`corpusProjectionRevisionsQuery`), so
 *   it never reaches another one. A generation whose hits carry their
 *   revision (`corpusIndexRevisionRetrieval` is `stored`) shows readers only
 *   the copy PostgreSQL names as applied, so a new revision may be appended
 *   beside the ones being deleted. A `query_only` generation cannot tell the
 *   copies apart and waits for every delete to settle; the erasure turn
 *   retires a named copy whose state desires a newer epoch, so that wait
 *   ends (`retireReplacedQueryOnlyCopiesTx`).
 * - `quiescent`: nothing of that revision remains to act on.
 *
 * Erasure never reads this: it applies only once every revision is
 * quiescent (`advanceCorpusProjectionErasuresTx`).
 */
export const CORPUS_INDEX_INTENT_APPEND_GATE = {
  reserved: "holds",
  append_started: "holds",
  append_committed: "holds",
  applied: "holds",
  cleanup_pending: "deleting",
  cleanup_started: "deleting",
  cleanup_committed: "delete_committed",
  cleanup_stalled: "holds",
  settled: "quiescent",
  cancelled: "quiescent",
  withdrawn: "quiescent",
} as const satisfies Record<
  CorpusIndexIntentStatus,
  "holds" | "deleting" | "delete_committed" | "quiescent"
>;

/**
 * How many older copies a stored-revision append may run beside that the
 * engine may still hold whole: the named copy and the revisions whose delete
 * is not committed yet (`deleting`). One, so at most one older copy that a
 * delete has not reached yet sits beside the one readers are given.
 */
export const CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS = 1;

/**
 * The most copies of one entity a stored-revision generation's index may
 * hold once an append starts, the new revision's included: the older copies
 * `CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS` bounds plus the ones under a
 * committed delete (`delete_committed`). A committed delete settles only once
 * the engine has applied it to every split, which a merge can postpone past
 * the maturation period, so it does not hold a new revision back on its own;
 * this bounds what an entity whose appends keep failing can leave in the
 * index. A copy is made only by an append, so an entity whose older copies
 * reached this many waits for a delete to settle
 * (`held_by_unsettled_deletes`).
 */
export const CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES = 4;

/** Revisions whose exact delete is queued or may be in flight. */
export const CORPUS_INDEX_DELETING_INTENT_STATUSES =
  CORPUS_INDEX_INTENT_STATUSES.filter(
    (status) => CORPUS_INDEX_INTENT_APPEND_GATE[status] === "deleting",
  );

/** Revisions whose exact delete the engine has committed, not yet settled. */
export const CORPUS_INDEX_DELETE_COMMITTED_INTENT_STATUSES =
  CORPUS_INDEX_INTENT_STATUSES.filter(
    (status) => CORPUS_INDEX_INTENT_APPEND_GATE[status] === "delete_committed",
  );

/**
 * Why the append gate (`corpusIndexProjectionAppendGateIsClear`) holds a new
 * revision of an entity back, read by the operator surfaces that name a hold
 * (`corpusIndexProjectionAppendHold`):
 *
 * - `clear`: nothing holds it.
 * - `held_by_revision`: another revision can still create or expose a copy,
 *   or a stall waits for an operator; under `query_only` retrieval, any
 *   outstanding revision.
 * - `held_by_deleting_revisions`: more than
 *   `CORPUS_INDEX_APPEND_MAX_DELETING_REVISIONS` older copies a delete has
 *   not been committed for.
 * - `held_by_unsettled_deletes`: the older copies alone reach
 *   `CORPUS_INDEX_APPEND_MAX_ENTITY_COPIES`, those past the first under
 *   committed deletes the engine has yet to apply.
 */
export const CORPUS_INDEX_APPEND_HOLDS = [
  "clear",
  "held_by_revision",
  "held_by_deleting_revisions",
  "held_by_unsettled_deletes",
] as const;
export type CorpusIndexAppendHold = (typeof CORPUS_INDEX_APPEND_HOLDS)[number];

/**
 * Why a reserved revision was cancelled instead of starting its append. The
 * start predicate rejects on the lease deadline or on the desired state, and
 * the two mean opposite things: a run of expiries says a cycle is slower than
 * the lease it takes, a run of desired-state cancellations says the entity
 * changed underneath it. Recording one reason for both hides which happened,
 * so the reason is chosen from the row rather than from the call site.
 */
export const CORPUS_INDEX_APPEND_CANCEL_REASON = {
  leaseExpired: "projection reservation lease expired before append",
  desiredStateChanged: "projection desired state changed before append",
  groupNotAttested: "projection index group was not attested at append start",
} as const;

/**
 * What the index still holds of a revision a projection state names, by the
 * revision's status. Readers address the named revision whatever its status,
 * so this decides whether the entity is served.
 *
 * `intact_until_claimed` is `cleanup_pending`, which holds two cases: a
 * revision preparation or an erasure queued is whole, while one sent back
 * after a cleanup claim (a lost lease, a reissue, a reopened settlement) may
 * already be deleted. Only the cleanup claim increments `cleanup_attempts`,
 * before it can issue a delete, and nothing resets it, so the counter tells
 * the two apart. `never_named`: a state names only an applied revision, and
 * these statuses come before it or instead of it. `withdrawn` is reached only
 * from `append_started`, `append_committed` and a never-accepted
 * `cleanup_pending`, none of which a state names, and the state guard admits
 * naming only an applied revision's history, so it is never named either.
 */
const CORPUS_INDEX_NAMED_REVISION_COPY = {
  reserved: "never_named",
  append_started: "never_named",
  append_committed: "never_named",
  applied: "intact",
  cleanup_pending: "intact_until_claimed",
  cleanup_started: "delete_unproven",
  cleanup_committed: "delete_unproven",
  cleanup_stalled: "delete_unproven",
  settled: "deleted",
  cancelled: "never_named",
  withdrawn: "never_named",
} as const satisfies Record<
  CorpusIndexIntentStatus,
  | "never_named"
  | "intact"
  | "intact_until_claimed"
  | "delete_unproven"
  | "deleted"
>;

type CorpusIndexNamedRevisionCopy =
  (typeof CORPUS_INDEX_NAMED_REVISION_COPY)[CorpusIndexIntentStatus];

export const corpusIndexIntentStatusesWithCopy = (
  copy: CorpusIndexNamedRevisionCopy,
): CorpusIndexIntentStatus[] =>
  CORPUS_INDEX_INTENT_STATUSES.filter(
    (status) => CORPUS_INDEX_NAMED_REVISION_COPY[status] === copy,
  );

/** Phases that can create or expose one exact append revision. */
export const CORPUS_INDEX_APPEND_PRODUCING_INTENT_STATUSES = [
  "reserved",
  "append_started",
  "append_committed",
  "applied",
] as const satisfies readonly CorpusIndexIntentStatus[];

/** Append phases whose published document count must already be known. */
export const CORPUS_INDEX_DOCUMENT_COUNT_REQUIRED_INTENT_STATUSES = [
  "append_committed",
  "applied",
] as const satisfies readonly CorpusIndexIntentStatus[];

export const CORPUS_INDEX_PROJECTION_WORK_STATUSES = [
  "eligible",
  "retry_scheduled",
  "repair_scheduled",
  "blocked",
] as const;

/**
 * Values of the retired `append_mode` column. The request cap below replaced
 * it; a row still marked `single` reads as the legacy single cap
 * (`corpusIndexProjectionAppendRequestCapOf`) until its next state write
 * clears the mark, and the column goes once no row carries it.
 */
export const CORPUS_INDEX_PROJECTION_APPEND_MODES = [
  "batchable",
  "single",
] as const;
type CorpusIndexProjectionAppendMode =
  (typeof CORPUS_INDEX_PROJECTION_APPEND_MODES)[number];

/**
 * The most revisions an entity's next append may share one request with,
 * itself included. A request whose outcome says nothing about which of its
 * revisions failed (unknown, or a document fault in a shared request) halves
 * the cap of every revision in it (`corpusIndexProjectionHalvedAppendRequestCap`),
 * so a failing batch of N is retried as batches of N/2 and only a revision
 * that keeps failing reaches a request of its own, where it is charged.
 * Powers of two, so the executor groups a reservation into at most ten
 * request classes.
 */
export const CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS = [
  1, 2, 4, 8, 16, 32, 64, 128, 256, 512,
] as const;
export type CorpusIndexProjectionAppendRequestCap =
  (typeof CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS)[number];

/** An entity no failure has isolated: any request may carry it. */
export const CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL =
  512 satisfies CorpusIndexProjectionAppendRequestCap;

/**
 * Where an entity the retired `single` mode isolated restarts: small shared
 * requests that halve again on failure, instead of one request each, so a
 * backlog of them drains in about one commit round.
 */
export const CORPUS_INDEX_PROJECTION_LEGACY_SINGLE_APPEND_REQUEST_CAP =
  32 satisfies CorpusIndexProjectionAppendRequestCap;

const APPEND_REQUEST_CAP_SET: ReadonlySet<number> = new Set(
  CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS,
);

/** The smaller of two caps, still a cap. */
const smallerCorpusIndexProjectionAppendRequestCap = (
  left: CorpusIndexProjectionAppendRequestCap,
  right: CorpusIndexProjectionAppendRequestCap,
): CorpusIndexProjectionAppendRequestCap => (left <= right ? left : right);

const isCorpusIndexProjectionAppendRequestCap = (
  value: number,
): value is CorpusIndexProjectionAppendRequestCap =>
  APPEND_REQUEST_CAP_SET.has(value);

/** A request cap read back from PostgreSQL, checked against the value set. */
export const requireCorpusIndexProjectionAppendRequestCap = (
  value: number,
): CorpusIndexProjectionAppendRequestCap =>
  isCorpusIndexProjectionAppendRequestCap(value)
    ? value
    : panic(`Corpus projection append request cap is invalid: ${value}`);

/**
 * The cap of a revision that failed in a request of `sharedWith` revisions
 * without saying which one failed: the largest cap no greater than half the
 * request, and never above the cap it already had.
 */
export const corpusIndexProjectionHalvedAppendRequestCap = ({
  sharedWith,
  current,
}: {
  sharedWith: number;
  current: CorpusIndexProjectionAppendRequestCap;
}): CorpusIndexProjectionAppendRequestCap => {
  if (!Number.isSafeInteger(sharedWith) || sharedWith < 2) {
    return panic(
      `Only a request of several revisions halves its caps: ${sharedWith}`,
    );
  }
  const half = Math.floor(sharedWith / 2);
  const halved = CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAPS.findLast(
    (cap) => cap <= half,
  );
  return smallerCorpusIndexProjectionAppendRequestCap(
    halved ?? panic("A request of several revisions has no halved cap"),
    current,
  );
};

/**
 * An entity's effective request cap from its state row: the retired `single`
 * mark caps it at the legacy single cap. Its SQL twin, the only other reader
 * of the mark, is `corpusIndexProjectionAppendRequestCap`
 * (`corpus-index-projection-sql`).
 */
export const corpusIndexProjectionAppendRequestCapOf = ({
  appendMode,
  appendRequestCap,
}: {
  appendMode: CorpusIndexProjectionAppendMode;
  appendRequestCap: number;
}): CorpusIndexProjectionAppendRequestCap => {
  const cap = requireCorpusIndexProjectionAppendRequestCap(appendRequestCap);
  return appendMode === "single"
    ? smallerCorpusIndexProjectionAppendRequestCap(
        cap,
        CORPUS_INDEX_PROJECTION_LEGACY_SINGLE_APPEND_REQUEST_CAP,
      )
    : cap;
};

export const CORPUS_INDEX_PROJECTION_FAILURE_KINDS = [
  "payload_unavailable",
  "revision_too_large",
  "document_language_undeclared",
  // A desired state its canonical row no longer derives, and re-deriving it
  // did not move it (`settleRejectedCorpusProjectionMaterials`).
  "canonical_input_mismatch",
  // A canonical row that cannot become projection input at all; blocked at
  // once, and queued again when the derivation's revision moves
  // (`requeueQuarantinedCorpusProjectionStatesTx`).
  "canonical_invalid",
  "append_unknown",
  "append_rejected",
  "append_transient",
  // A reservation the run took but did not start, handed back
  // (`settleCorpusProjectionReservationsTx`): the work made no progress, so
  // it waits a doubling backoff, but it never counts toward a quarantine.
  "handed_back",
] as const;
export type CorpusIndexProjectionFailureKind =
  (typeof CORPUS_INDEX_PROJECTION_FAILURE_KINDS)[number];

/** Outcomes that can schedule a retry without charging a revision. */
export const CORPUS_INDEX_PROJECTION_UNCHARGED_RETRY_FAILURE_KINDS = [
  "append_unknown",
  "append_rejected",
  "append_transient",
  "handed_back",
] as const satisfies readonly CorpusIndexProjectionFailureKind[];

export const CORPUS_INDEX_QUIESCENT_INTENT_STATUSES = [
  "settled",
  "cancelled",
  "withdrawn",
] as const satisfies readonly CorpusIndexIntentStatus[];

/**
 * The quiescent statuses the outstanding-intent partial index was built to
 * leave out, frozen at that build. A status that became quiescent later
 * (`withdrawn`) stays in the index: the query predicate excludes it, and
 * because every value left out here is also left out there, PostgreSQL still
 * proves the query predicate implies the index's. Rebuilding the index to
 * match would leave a release that asks the older question without its index
 * for the length of the build.
 */
export const CORPUS_INDEX_OUTSTANDING_INDEX_QUIESCENT_STATUSES = [
  "settled",
  "cancelled",
] as const satisfies readonly (typeof CORPUS_INDEX_QUIESCENT_INTENT_STATUSES)[number][];

/**
 * Legal intent transitions. A response lost after an append never returns to
 * `reserved`: its revision may be written, so it goes to cleanup, and leaves
 * it without a delete only when an exact census after its proof deadline
 * finds it empty (`withdrawn`). A refusal the engine answered before
 * persisting anything is withdrawn at once. Every withdrawn revision stays in
 * the absent census, which reopens its cleanup if its documents ever appear.
 * The same desired epoch is attempted again only as a new revision:
 * after that cleanup settles, or, where hits carry their revision, beside it
 * (`CORPUS_INDEX_INTENT_APPEND_GATE`).
 */
export const CORPUS_INDEX_INTENT_TRANSITIONS = {
  reserved: ["append_started", "cancelled"],
  // `withdrawn`: an ingest request the engine refused before persisting it.
  append_started: ["append_committed", "cleanup_pending", "withdrawn"],
  // `withdrawn`: offline delivery only (the status shape requires it), after
  // a census taken once the indexer had certainly ended counted nothing.
  append_committed: ["applied", "cleanup_pending", "withdrawn"],
  applied: ["cleanup_pending"],
  // `applied` is the cleanup claim's restore of a revision queued while its
  // state still served it and before any delete reached it
  // (`corpusIndexProjectionRevisionIsRestorable`).
  //
  // `withdrawn`: an ingest revision whose request never answered, that no
  // cleanup claim has touched, and that an exact census found empty after
  // its proof deadline. The guard admits nothing else.
  cleanup_pending: ["cleanup_started", "applied", "withdrawn"],
  cleanup_started: ["cleanup_pending", "cleanup_committed"],
  // A delete settles unless revisions it targeted were written after it, which
  // no delete can reach: those go back to cleanup for a new delete, a bounded
  // number of times, and then stall for an operator instead of looping.
  cleanup_committed: ["settled", "cleanup_pending", "cleanup_stalled"],
  // Operator-only exit: no worker transition leaves a stall.
  cleanup_stalled: ["cleanup_pending"],
  // A zero-hit census may later disprove settlement if an append was still in
  // an ingester tail. Reopening exact-revision cleanup is safe and makes that
  // engine edge self-healing.
  settled: ["cleanup_pending"],
  cancelled: [],
  // A later census that finds documents of a withdrawn revision disproves the
  // withdrawal the way it disproves a settlement, and reopens it the same way.
  withdrawn: ["cleanup_pending"],
} as const satisfies Record<
  CorpusIndexIntentStatus,
  readonly CorpusIndexIntentStatus[]
>;

/**
 * Transitions the intent guard admits only for an ingest revision the engine
 * never accepted (`append_committed_at` null) and no cleanup claim touched.
 * A revision a state has named was accepted, so these never leave its
 * history.
 */
export const CORPUS_INDEX_NEVER_ACCEPTED_TRANSITIONS = {
  reserved: [],
  // A refused start was never accepted either, but a start is never in an
  // applied revision's history, so only cleanup needs saying.
  append_started: [],
  append_committed: [],
  applied: [],
  cleanup_pending: ["withdrawn"],
  cleanup_started: [],
  cleanup_committed: [],
  cleanup_stalled: [],
  settled: [],
  cancelled: [],
  withdrawn: [],
} as const satisfies Record<
  CorpusIndexIntentStatus,
  readonly CorpusIndexIntentStatus[]
>;

export const canTransitionCorpusIndexIntent = (
  from: CorpusIndexIntentStatus,
  to: CorpusIndexIntentStatus,
): boolean =>
  CORPUS_INDEX_INTENT_TRANSITIONS[from].some((candidate) => candidate === to);

export const corpusIndexIntentStatusAfterUnknownAppend = (
  status: CorpusIndexIntentStatus,
): CorpusIndexIntentStatus =>
  status === "append_started" || status === "append_committed"
    ? "cleanup_pending"
    : status;

type CorpusIndexIntentOutstandingInput = {
  status: CorpusIndexIntentStatus;
  revision: string;
  appliedRevision: string | null;
};

/**
 * `applied` is quiet only while PostgreSQL names that exact revision as
 * authoritative. A crash before the state CAS, or a replaced revision not yet
 * queued for cleanup, remains visible work for the reconciler.
 */
export const isCorpusIndexIntentOutstanding = ({
  status,
  revision,
  appliedRevision,
}: CorpusIndexIntentOutstandingInput): boolean => {
  if (
    CORPUS_INDEX_QUIESCENT_INTENT_STATUSES.some((value) => value === status)
  ) {
    return false;
  }
  return status !== "applied" || revision !== appliedRevision;
};

export type CorpusIndexDesiredProjection =
  | {
      action: "upsert";
      epoch: bigint;
      fingerprint: string;
      indexId: string;
    }
  | { action: "erase"; epoch: bigint };

type CorpusIndexAppliedProjection =
  | { action: "missing" }
  | {
      action: "upsert";
      epoch: bigint;
      fingerprint: string;
      indexId: string;
      revision: string;
    }
  | { action: "erase"; epoch: bigint };

type CorpusIndexConvergenceInput = {
  desired: CorpusIndexDesiredProjection;
  applied: CorpusIndexAppliedProjection;
  /**
   * Every nonterminal intent except the exact revision currently referenced by
   * `applied`. An unreferenced `applied` intent is outstanding cleanup work.
   */
  outstandingIntentCount: number;
};

/**
 * A generation is current for one entity only when PostgreSQL desired and
 * applied state agree and no append or cleanup can still change Quickwit.
 */
export const isCorpusIndexProjectionConverged = ({
  desired,
  applied,
  outstandingIntentCount,
}: CorpusIndexConvergenceInput): boolean => {
  if (outstandingIntentCount !== 0 || applied.action !== desired.action) {
    return false;
  }
  if (desired.action === "erase") {
    return applied.action === "erase" && applied.epoch === desired.epoch;
  }
  return (
    applied.action === "upsert" &&
    applied.epoch === desired.epoch &&
    applied.fingerprint === desired.fingerprint &&
    applied.indexId === desired.indexId
  );
};
