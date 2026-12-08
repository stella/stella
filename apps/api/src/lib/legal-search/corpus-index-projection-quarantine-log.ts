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
