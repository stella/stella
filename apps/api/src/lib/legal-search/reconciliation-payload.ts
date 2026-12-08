import { panic, Result, TaggedError } from "better-result";

import type { SourceReconciliation } from "@stll/case-law-ingestion-core/ingestion-types";
import { createSha256 } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";

import { toJsonValue } from "@/api/lib/json-value";

class ReconciliationPayloadSerializationError extends TaggedError(
  "ReconciliationPayloadSerializationError",
)<{
  message: string;
  cause: unknown;
}> {}

/** Fingerprint the JSON the driver persists, including omitted object keys and null array slots. */
export const fingerprintReconciliationPayload = (payload: unknown): string => {
  const normalized = Result.try({
    try: () => {
      const serialized =
        JSON.stringify(payload) ||
        panic("Reconciliation payload must have a JSON representation");
      const decoded: unknown = JSON.parse(serialized);
      return toJsonValue(decoded);
    },
    catch: (cause) =>
      new ReconciliationPayloadSerializationError({
        message: "Reconciliation payload cannot be serialized",
        cause,
      }),
  }).unwrap("Reconciliation payload must be JSON serializable.");
  const hasher = createSha256();
  hasher.update(stableStringify(normalized));
  return hasher.digest("hex");
};

type RevisionPolicy = Pick<
  SourceReconciliation,
  "revisionOf" | "revisionCompatibility"
>;
type PreviousRevision = { payloadHash: string | null; payload: unknown };

// A prefix distinguishes the new projection even when the stored JSON
// happens to have the historical shape. Base64url keeps all SHA-256 bits
// within the existing column width.
export const RECONCILIATION_REVISION_PREFIX = "v2:";

export const reconciliationRevisionFingerprint = (
  { revisionOf, revisionCompatibility }: RevisionPolicy,
  payload: unknown,
): string => {
  const fingerprint = fingerprintReconciliationPayload(revisionOf(payload));
  return revisionCompatibility === undefined
    ? fingerprint
    : `${RECONCILIATION_REVISION_PREFIX}${Buffer.from(fingerprint, "hex").toString("base64url")}`;
};

/** Older fingerprints may describe the same publisher revision in a different shape. */
export const matchesReconciliationRevision = (
  { revisionOf, revisionCompatibility }: RevisionPolicy,
  stored: PreviousRevision,
  incoming: { payload: unknown; hash: string },
): boolean => {
  const priorHash =
    stored.payloadHash ??
    fingerprintReconciliationPayload(revisionOf(stored.payload));
  if (priorHash === incoming.hash) {
    return true;
  }
  if (
    revisionCompatibility === undefined ||
    stored.payloadHash?.startsWith(RECONCILIATION_REVISION_PREFIX) === true ||
    (stored.payloadHash !== null &&
      stored.payloadHash !==
        fingerprintReconciliationPayload(
          revisionCompatibility.previousRevisionOf(stored.payload),
        ))
  ) {
    return false;
  }
  const comparable = revisionCompatibility.comparableRevisionOf ?? revisionOf;
  return (
    fingerprintReconciliationPayload(
      comparable(stored.payload, stored.payload),
    ) ===
    fingerprintReconciliationPayload(
      comparable(incoming.payload, stored.payload),
    )
  );
};
