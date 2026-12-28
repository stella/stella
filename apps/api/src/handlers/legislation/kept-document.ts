import { sha256Hex } from "@stll/sha256/bun";

import type { LegislationRevision } from "@/api/handlers/legislation/revision";
import { withoutSuccessorClose } from "@/api/handlers/legislation/work-windows";
import { isRecord } from "@/api/lib/type-guards";

/**
 * An observation that carries no document never clears a row that holds one.
 *
 * What was read with the document stays with it: text, sections, AST, their
 * storage addresses, the original they were read from, title, links and
 * metadata. What the publisher lists about the version is taken over: its
 * window, status and classification. The visit itself is noted in the row's
 * metadata, so that a source can be asked again.
 *
 * A document leaves its row in two ways only: the version is withdrawn
 * (`./withdrawal`), or a writer says `documentAbsence.storedDocument: "clear"`.
 */

/** Where a row notes the last visit that brought no document. */
const EMPTY_VISIT = "emptyVisit";

/** The original the visit did bring, beside the one the document came from. */
type VisitSourceRaw = {
  sourceRawS3Key: string | null;
  sourceRawContentType: string | null;
};

/** A visit without an original, or one whose row names it as its own. */
export const NO_VISIT_SOURCE_RAW: VisitSourceRaw = {
  sourceRawS3Key: null,
  sourceRawContentType: null,
};

type EmptyVisit = VisitSourceRaw & {
  /** When this answer was first met (ISO instant). */
  observedAt: string;
  /** As the writer states it, or null where it states none. */
  reason: string | null;
  /** The observation's own source hash: the same answer again is no change. */
  observation: string;
};

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** The noted visit; anything else under the key is none, and is replaced. */
export const readEmptyVisit = (
  metadata: Record<string, unknown> | null,
): EmptyVisit | null => {
  const note = metadata?.[EMPTY_VISIT];
  if (
    !isRecord(note) ||
    typeof note["observedAt"] !== "string" ||
    typeof note["observation"] !== "string"
  ) {
    return null;
  }
  return {
    observedAt: note["observedAt"],
    observation: note["observation"],
    reason: textOrNull(note["reason"]),
    sourceRawS3Key: textOrNull(note["sourceRawS3Key"]),
    sourceRawContentType: textOrNull(note["sourceRawContentType"]),
  };
};

/** A row's metadata with the visit noted, for its window stated anew. */
export const withEmptyVisit = (
  metadata: Record<string, unknown> | null,
  visit: EmptyVisit,
): Record<string, unknown> => ({
  ...withoutSuccessorClose(metadata ?? {}),
  [EMPTY_VISIT]: visit,
});

/** Whether the row's document outlives an observation. */
export const keepsStoredDocument = (
  row: { holdsDocument: boolean } | undefined,
  revision: LegislationRevision,
): boolean =>
  row?.holdsDocument === true &&
  !revision.carriesDocument &&
  revision.documentAbsence?.storedDocument !== "clear";

/**
 * The source hash of a row that keeps its document: of neither observation
 * alone, so the next complete one is written even where it is the very one the
 * document came from.
 */
export const keptSourceHash = (
  stored: string | null,
  observation: string,
): string => sha256Hex(JSON.stringify(["kept-document", stored, observation]));
