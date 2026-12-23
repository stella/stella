/**
 * Whether a file's text is still being read: a native extraction or OCR run
 * for the same source bytes is queued, running or due to retry. A layer built
 * from the text before that run settles describes text the file is about to
 * gain, and a later reading of the same bytes keeps the layers it finds, so
 * nothing would build that layer again.
 */
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { documentProcessingRuns } from "@/api/db/schema";
import type { DocumentProcessingKind } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { DOCUMENT_SOURCE_FAILURE_CODE } from "@/api/lib/document-processing-contract";

const runs = documentProcessingRuns;

export const TEXT_READING_KINDS = [
  "native-extraction",
  "ocr",
] as const satisfies readonly DocumentProcessingKind[];

export const isTextReadingKind = (kind: DocumentProcessingKind): boolean =>
  TEXT_READING_KINDS.some((reading) => reading === kind);

type RunRow = typeof documentProcessingRuns.$inferSelect;

/** One source, as values or as the columns of an outer query. */
type TextReadingSource = {
  [
    Key in
      | "entityVersionId"
      | "fieldId"
      | "organizationId"
      | "sourceFileId"
      | "sourceSha256Hex"
  ]: RunRow[Key] | SQLWrapper;
};

const textReadingRuns = (source: TextReadingSource): SQL | undefined =>
  and(
    eq(runs.organizationId, source.organizationId),
    inArray(runs.kind, TEXT_READING_KINDS),
    eq(runs.entityVersionId, source.entityVersionId),
    eq(runs.fieldId, source.fieldId),
    eq(runs.sourceFileId, source.sourceFileId),
    eq(runs.sourceSha256Hex, source.sourceSha256Hex),
  );

/** The runs still reading the text of `source`. */
export const unfinishedTextReadingRuns = (
  source: TextReadingSource,
): SQL | undefined =>
  and(
    textReadingRuns(source),
    or(
      inArray(runs.status, ["queued", "running"]),
      and(eq(runs.status, "failed"), isNotNull(runs.nextAttemptAt)),
    ),
  );

export const isTextReadingUnfinished = async (
  database: Pick<RootDatabase, "select">,
  source: Pick<RunRow, keyof TextReadingSource>,
): Promise<boolean> =>
  (
    await database
      .select({ id: runs.id })
      .from(runs)
      .where(unfinishedTextReadingRuns(source))
      .limit(1)
  ).length > 0;

/**
 * Whether the parser already refused these bytes for good. Reading them again
 * would end the same way.
 */
export const isSourceUnparseable = async (
  database: Pick<RootDatabase, "select">,
  source: Pick<RunRow, keyof TextReadingSource>,
): Promise<boolean> =>
  (
    await database
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          textReadingRuns(source),
          eq(runs.status, "failed"),
          isNull(runs.nextAttemptAt),
          eq(runs.errorCode, DOCUMENT_SOURCE_FAILURE_CODE.parserFailed),
        ),
      )
      .limit(1)
  ).length > 0;
