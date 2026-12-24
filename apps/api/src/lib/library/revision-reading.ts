import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { libraryRevisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { OCR_TIMEOUT_MS } from "@/api/lib/document-processing-ocr-result";

/**
 * After this a reading that never ended no longer holds the edition. One that
 * still runs is replaced, not mixed: only one can take the active revision.
 */
const READING_HOLDS_EDITION_MS = 2 * OCR_TIMEOUT_MS;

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
    inArray(libraryRevisions.parseStatus, ["queued", "processing"]),
    sql`${libraryRevisions.updatedAt} > now() - make_interval(secs => ${READING_HOLDS_EDITION_MS / 1000})`,
  );
