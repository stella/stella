import type { SafeId } from "@/api/lib/branded-types";

/** When a held projection was applied: fixed, since no read compares it. */
const APPLIED_AT = new Date("2026-01-01T00:00:00.000Z");

/** The fingerprint a held projection was applied and is desired with. */
export const APPLIED_FINGERPRINT = "a".repeat(64);

type HeldProjectionOptions = {
  entityId: string;
  generation: string;
  indexId: string;
  intentId: SafeId<"corpusIndexProjectionIntent">;
};

/**
 * One decision a generation holds: applied equals desired on every field the
 * read compares, in the index the generation routes the decision's country to.
 */
export const heldProjection = ({
  entityId,
  generation,
  indexId,
  intentId,
}: HeldProjectionOptions) => ({
  intent: {
    id: intentId,
    family: "case_law" as const,
    generation,
    entityId,
    epoch: 1n,
    fingerprint: APPLIED_FINGERPRINT,
    indexId,
    status: "applied" as const,
    appendStartedAt: APPLIED_AT,
    appendCommittedAt: APPLIED_AT,
    expectedDocumentCount: 1,
    appliedAt: APPLIED_AT,
  },
  state: {
    family: "case_law" as const,
    generation,
    entityId,
    desiredAction: "upsert" as const,
    desiredEpoch: 1n,
    desiredFingerprint: APPLIED_FINGERPRINT,
    desiredIndexId: indexId,
    appliedAction: "upsert" as const,
    appliedEpoch: 1n,
    appliedRevision: intentId,
    appliedFingerprint: APPLIED_FINGERPRINT,
    appliedIndexId: indexId,
    appliedAt: APPLIED_AT,
  },
});
