import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import type {
  LibraryCitationStatus,
  LibraryEditionReading,
  LibraryParseStatus,
} from "@stll/api-contract/library";

import { libraryRevisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { OCR_TIMEOUT_MS } from "@/api/lib/document-processing-ocr-result";

/**
 * How long a reading holds the edition from the start of its latest part
 * (`startLibraryRevisionPart`): longer than one part may take. After this a
 * reading that never ended no longer holds it. One that still runs is replaced,
 * not mixed: only one can take the active revision.
 */
const READING_HOLDS_EDITION_MS = 2 * OCR_TIMEOUT_MS;

/** Whether a revision's reading is under way, not only recorded as such. */
const isBeingRead = () =>
  and(
    inArray(libraryRevisions.parseStatus, ["queued", "processing"]),
    sql`${libraryRevisions.updatedAt} > now() - make_interval(secs => ${READING_HOLDS_EDITION_MS / 1000})`,
  );

type LibraryRevisionBeingReadOptions = {
  /** An id, or the column of the query this one is part of. */
  editionId: SafeId<"libraryEdition"> | SQLWrapper;
  organizationId: SafeId<"organization">;
};

/**
 * The revisions of an edition that are being read now. Files added meanwhile
 * make a newer revision, so any may be the one read.
 */
export const libraryRevisionBeingRead = ({
  editionId,
  organizationId,
}: LibraryRevisionBeingReadOptions) =>
  and(
    eq(libraryRevisions.organizationId, organizationId),
    eq(libraryRevisions.editionId, editionId),
    isBeingRead(),
  );

export const isLibraryEditionBeingRead = async (
  tx: Transaction,
  edition: {
    editionId: SafeId<"libraryEdition">;
    organizationId: SafeId<"organization">;
  },
): Promise<boolean> =>
  (
    await tx
      .select({ id: libraryRevisions.id })
      .from(libraryRevisions)
      .where(libraryRevisionBeingRead(edition))
      .limit(1)
  ).length > 0;

type ReadingUnderWay = "queued" | "processing";

/**
 * The reading under way in any revision of a row's edition, selected beside
 * its newest revision. A window reads them all before the newest is picked.
 */
export const editionReadingUnderWay = () => {
  const { editionId, parseStatus } = libraryRevisions;
  const anyOf = (condition: SQLWrapper | undefined) =>
    sql`bool_or(${condition}) over (partition by ${editionId})`;
  return sql<ReadingUnderWay | null>`case
    when ${anyOf(and(isBeingRead(), eq(parseStatus, "processing")))} then 'processing'
    when ${anyOf(isBeingRead())} then 'queued'
  end`;
};

type NewestRevision = {
  parseStatus: LibraryParseStatus;
  citationStatus: LibraryCitationStatus;
  /** From `editionReadingUnderWay`. */
  underWay: ReadingUnderWay | null;
};

/** Where an edition's reading stands; `undefined` is one without a revision. */
export const libraryEditionReading = (
  newest: NewestRevision | undefined,
): LibraryEditionReading => {
  if (newest === undefined) {
    return { status: "failed" };
  }
  const { citationStatus, parseStatus, underWay } = newest;
  if (parseStatus === "ready") {
    return { status: "ready", citationStatus };
  }
  if (underWay !== null) {
    return { status: underWay };
  }
  // Recorded as queued or processing, yet nothing reads it any more.
  return { status: parseStatus === "incomplete" ? "incomplete" : "failed" };
};
