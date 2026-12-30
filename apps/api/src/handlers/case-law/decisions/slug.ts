import {
  createCaseLawDecisionSlug,
  fitCaseLawDecisionSlug,
  legacyCaseLawSlug,
} from "@stll/api-contract/case-law-decision-route";
// parser-output-unchanged: SHA-256 ownership changes preserve input bytes, serialization and update order, so stored hashes and parser output remain identical.
import { createSha256 } from "@stll/sha256/bun";

import type { decisionFallbackState } from "@/api/lib/case-law/fallback-decision-identity";

const CASE_LAW_DECISION_SLUG_HASH_LENGTH = 16;
const SLUG_COLLISION_SUFFIX = /-[0-9a-f]{16}$/u;
export const CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS = [
  0, 1, 2, 3, 4,
] as const;
export type CaseLawDecisionSlugAllocationAttempt =
  (typeof CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS)[number];

type CaseLawDecisionSlugCandidateOptions = {
  baseSlug: string;
  /** Stable allocation identity: publisher identity or a persisted row id. */
  identity: string;
  attempt: CaseLawDecisionSlugAllocationAttempt;
};

/**
 * Candidate zero preserves the existing public URL shape. On a collision, a
 * deterministic identity digest makes overlapping ingestion and a replay pick
 * the same next candidate without reading the global slug namespace.
 */
export const createCaseLawDecisionSlugCandidate = ({
  baseSlug,
  identity,
  attempt,
}: CaseLawDecisionSlugCandidateOptions): string => {
  if (attempt === 0) {
    return fitCaseLawDecisionSlug({ baseSlug });
  }

  const digest = createSha256()
    .update(`${identity}\u0000${attempt}`)
    .digest("hex")
    .slice(0, CASE_LAW_DECISION_SLUG_HASH_LENGTH);
  return fitCaseLawDecisionSlug({ baseSlug, suffix: `-${digest}` });
};

/** A published slug is current if its docket is current. The historical
 * fold and collision suffixes may predate the row's current storage key. */
export const caseLawDecisionSlugNeedsRefresh = ({
  caseNumber,
  slug,
}: {
  caseNumber: string;
  slug: string | null;
}): boolean => {
  if (slug === null) {
    return false;
  }
  const suffix = SLUG_COLLISION_SUFFIX.exec(slug)?.[0];
  const matches = (baseSlug: string) =>
    slug === baseSlug ||
    (suffix !== undefined &&
      slug === fitCaseLawDecisionSlug({ baseSlug, suffix }));
  return (
    !matches(createCaseLawDecisionSlug(caseNumber)) &&
    !matches(legacyCaseLawSlug(caseNumber))
  );
};

/**
 * What keys a new decision's slug candidates: the publisher's document, or
 * with none the fallback columns `decisionFallbackState` gives it.
 */
type CaseLawDecisionSlugIdentity =
  | { type: "document"; sourceDocumentId: string }
  | {
      type: "fallback";
      columns: ReturnType<typeof decisionFallbackState>["columns"];
    };

/**
 * A new decision's slug for each allocation attempt: its case number's slug
 * first, then candidates keyed by its storage identity. The one ladder every
 * insert of a new decision allocates from.
 */
export const caseLawDecisionSlugLadder = ({
  sourceId,
  caseNumber,
  identity: storage,
}: {
  sourceId: string;
  caseNumber: string;
  identity: CaseLawDecisionSlugIdentity;
}): ((attempt: CaseLawDecisionSlugAllocationAttempt) => string) => {
  const baseSlug = createCaseLawDecisionSlug(caseNumber);
  const identity =
    storage.type === "document"
      ? `${sourceId}\u0000document\u0000${storage.sourceDocumentId}`
      : `${sourceId}\u0000case\u0000${JSON.stringify(storage.columns)}`;
  return (attempt) =>
    attempt === 0
      ? baseSlug
      : createCaseLawDecisionSlugCandidate({ baseSlug, identity, attempt });
};
