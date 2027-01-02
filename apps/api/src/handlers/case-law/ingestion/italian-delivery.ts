import * as v from "valibot";

import { apiDateTimeSchema } from "@stll/api-contract/api-date";

const digest = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
const instant = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const italianRetrievalSchema = v.object({
  retrievedAt: apiDateTimeSchema,
  pronunceSha256: digest,
  massimeSha256: digest,
  // Absent on recordings made before the publisher clocks were retained.
  modifiedAt: v.optional(v.object({ pronunce: instant, massime: instant })),
});

export const italianArchiveModifiedAt = (value: string | null) => {
  if (!value) {
    return undefined;
  }
  const date = new Date(value);
  return date.getTime() >= 0 && date.toUTCString() === value
    ? date.getTime()
    : undefined;
};

const archiveSchema = v.object({
  source: v.object({ retrieval: v.nullish(italianRetrievalSchema) }),
});

// Keep only the validated delivery record. The rest of the archive
// metadata can contain text and must not survive a withdrawal.
export const italianWithdrawalArchive = (archive: unknown) => {
  const parsed = v.safeParse(archiveSchema, archive);
  if (!parsed.success) {
    return undefined;
  }
  const retrieval = parsed.output.source.retrieval;
  return retrieval?.modifiedAt ? { source: { retrieval } } : undefined;
};

// Each ZIP has its own publisher clock. A later fetch, or a later date
// on just one ZIP, cannot establish that the other ZIP is current.
export const compareItalianDelivery = (stored: unknown, incoming: unknown) => {
  if (stored === undefined && incoming === undefined) {
    return "same";
  }
  const current = v.safeParse(archiveSchema, stored);
  const next = v.safeParse(archiveSchema, incoming);
  if (!next.success || (!current.success && stored !== undefined)) {
    return "refuse";
  }
  const before = current.success ? current.output.source.retrieval : undefined;
  const after = next.output.source.retrieval;
  if (!before?.modifiedAt) {
    return after?.modifiedAt ? "advance" : "same";
  }
  if (!after?.modifiedAt) {
    return "refuse";
  }
  let advanced = false;
  for (const archive of ["pronunce", "massime"] as const) {
    const previous = before.modifiedAt[archive];
    const received = after.modifiedAt[archive];
    if (received < previous) {
      return "refuse";
    }
    if (
      received === previous &&
      before[`${archive}Sha256`] !== after[`${archive}Sha256`]
    ) {
      return "refuse";
    }
    if (received > previous) {
      advanced = true;
    }
  }
  return advanced ? "advance" : "same";
};
