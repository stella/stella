/**
 * The event every quarantined projection state logs. It lives apart from the
 * quarantine rules so that the rules, which the aggregate lockers and through
 * them the migration runner import, stay free of the application logger.
 */
import {
  type CorpusProjectionCanonicalInvalidReason,
  CURRENT_CORPUS_PROJECTION_DERIVATION,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { logger } from "@/api/lib/observability/logger";

/** The event every quarantined state logs, whichever path quarantined it. */
export const logCorpusProjectionQuarantined = ({
  generation,
  indexId,
  entityId,
  reason,
}: {
  generation: string;
  indexId: string | null;
  entityId: string;
  reason: CorpusProjectionCanonicalInvalidReason;
}): void => {
  logger.warn("corpus_projection.quarantined", {
    generation,
    indexId,
    entityId,
    reason,
    ...CURRENT_CORPUS_PROJECTION_DERIVATION,
  });
};

/**
 * A state a writer would have quarantined but could not write: it names a
 * copy whose cleanup stalled, which the database guard keeps from every
 * write until an operator requeues the cleanup. The writer's other rows
 * commit; the next writer of the row quarantines it once the stall clears.
 */
export const logCorpusProjectionQuarantineHeld = ({
  generation,
  entityId,
  reason,
}: {
  generation: string;
  entityId: string;
  reason: CorpusProjectionCanonicalInvalidReason;
}): void => {
  logger.warn("corpus_projection.quarantine_held", {
    generation,
    entityId,
    reason,
    hold: "stalled_cleanup",
    ...CURRENT_CORPUS_PROJECTION_DERIVATION,
  });
};

/**
 * A canonical desired state a writer could not write: the state names a copy
 * whose cleanup stalled, which the database guard keeps from every write
 * until an operator requeues the cleanup. The writer's other rows commit, and
 * the requeue re-derives this one (`requeueStalledCorpusProjectionCleanups`).
 */
export const logCorpusProjectionStalledCleanupHeld = ({
  family,
  generation,
  entityId,
}: {
  family: string;
  generation: string;
  entityId: string;
}): void => {
  logger.warn("corpus_projection.desired_state_held", {
    family,
    generation,
    entityId,
    hold: "stalled_cleanup",
  });
};

/**
 * A canonical erasure written over a state that named a copy whose cleanup
 * stalled: the state stops naming the copy, so no reader serves it, and the
 * erasure applies once an operator requeues the cleanup and it settles.
 */
export const logCorpusProjectionStalledCopyErased = ({
  family,
  generation,
  entityId,
}: {
  family: string;
  generation: string;
  entityId: string;
}): void => {
  logger.warn("corpus_projection.stalled_copy_erased", {
    family,
    generation,
    entityId,
    awaits: "stalled_cleanup_requeue",
  });
};
