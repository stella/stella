import { panic } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import {
  type CorpusIndexManifest,
  corpusIndexRevisionRetrieval,
  type CorpusRevisionRetrieval,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusProjectionDeleteTaskQuery } from "@/api/lib/legal-search/corpus-index-projection-engine";

type ProjectionRevision = SafeId<"corpusIndexProjectionIntent">;

/**
 * How long a due cleanup of one index may wait for more revisions to join
 * its delete task, by how the generation's readers tell copies apart.
 *
 * - `stored`: hits carry their revision and readers take only the copy
 *   PostgreSQL names as applied, so a queued delete hides nothing. The
 *   revisions of an hour go out together.
 * - `query_only`: readers cannot tell copies apart, so a replacement is
 *   appended only once the copy it replaces has settled, and the entity is
 *   found by no reader in between. The wait is short and counts toward the
 *   declared replacement gap (`corpusProjectionReplacementGapBoundMs`).
 *
 * A full task (`CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS`) goes out at
 * once in either kind, and so does any due revision of an entity whose
 * state desires an erasure.
 */
export const CORPUS_PROJECTION_DELETE_COALESCING = {
  stored: { windowMs: 60 * 60 * 1000 },
  query_only: { windowMs: 5 * 60 * 1000 },
} as const satisfies Record<
  CorpusRevisionRetrieval["type"],
  { windowMs: number }
>;

export const corpusProjectionDeleteCoalesceWindowMs = (
  manifest: CorpusIndexManifest,
): number =>
  CORPUS_PROJECTION_DELETE_COALESCING[
    corpusIndexRevisionRetrieval(manifest).type
  ].windowMs;

/**
 * What the claim reads of one index's due cleanups, each answer one indexed
 * row at most. `fullTaskDue` is read only when nothing else sends the task.
 */
export type CorpusProjectionDueCleanups = {
  /** When the first due revision in queue order became due; null if none. */
  oldestDueAt: Date | null;
  /** Whether a due revision belongs to an entity whose state desires erasure. */
  erasureDue: () => Promise<boolean>;
  /** Whether a whole task's revisions are due. */
  fullTaskDue: () => Promise<boolean>;
};

/**
 * Whether a cleanup turn sends a delete task for its index now.
 *
 * - `erasure`: a due revision is an erasure's, which never waits.
 * - `aged`: the oldest due revision waited the generation's window.
 * - `full`: a whole task's revisions are due.
 * - `coalescing`: none of these; the revisions stay queued until
 *   `dispatchAt` or until a whole task is due.
 */
export type CorpusProjectionDeleteDispatch =
  | { type: "idle" }
  | { type: "dispatch"; reason: "erasure" | "aged" | "full" }
  | { type: "coalescing"; dispatchAt: Date };

export const corpusProjectionDeleteDispatch = async ({
  dueCleanups: { oldestDueAt, erasureDue, fullTaskDue },
  windowMs,
  now,
}: {
  dueCleanups: CorpusProjectionDueCleanups;
  windowMs: number;
  now: Date;
}): Promise<CorpusProjectionDeleteDispatch> => {
  if (oldestDueAt === null) {
    return { type: "idle" };
  }
  if (await erasureDue()) {
    return { type: "dispatch", reason: "erasure" };
  }
  const dispatchAt = new Date(oldestDueAt.getTime() + windowMs);
  if (now.getTime() >= dispatchAt.getTime()) {
    return { type: "dispatch", reason: "aged" };
  }
  return (await fullTaskDue())
    ? { type: "dispatch", reason: "full" }
    : { type: "coalescing", dispatchAt };
};

const deleteRequestBrand: unique symbol = Symbol("corpusProjectionDelete");

type DeleteRequestBody = {
  readonly indexId: string;
  readonly revisions: readonly ProjectionRevision[];
  /** The engine query that names exactly `revisions`. */
  readonly query: string;
  readonly [deleteRequestBrand]: true;
};

/** Revisions a cleanup turn gathered under its generation's coalescing. */
export type CoalescedDeleteBatch = DeleteRequestBody & {
  readonly kind: "coalesced";
};

/** A batch sent at once because it holds an erasure's revision. */
export type ErasureDelete = DeleteRequestBody & { readonly kind: "erasure" };

/**
 * The only input of an engine delete (`CorpusIndexClient.deleteByQuery`).
 * Made only by the cleanup claim, under the dispatch decision above; the
 * constructors are confined to it (`scripts/ownership`).
 */
export type CorpusProjectionDeleteRequest =
  CoalescedDeleteBatch | ErasureDelete;

const deleteRequestBody = (
  indexId: string,
  revisions: readonly ProjectionRevision[],
): DeleteRequestBody => {
  if (new Set(revisions).size !== revisions.length) {
    return panic("A corpus projection delete names a revision twice");
  }
  return {
    indexId,
    revisions,
    query: corpusProjectionDeleteTaskQuery(revisions),
    [deleteRequestBrand]: true,
  };
};

export const coalescedCorpusProjectionDeleteBatch = (
  indexId: string,
  revisions: readonly ProjectionRevision[],
): CoalescedDeleteBatch => ({
  ...deleteRequestBody(indexId, revisions),
  kind: "coalesced",
});

export const erasureCorpusProjectionDelete = (
  indexId: string,
  revisions: readonly ProjectionRevision[],
): ErasureDelete => ({
  ...deleteRequestBody(indexId, revisions),
  kind: "erasure",
});
