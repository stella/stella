import { sql } from "drizzle-orm";

import { legislationDocuments } from "@/api/db/schema";
import { corpusStorageMode } from "@/api/env-base";
import type { CorpusStorageMode } from "@/api/lib/corpus-storage-mode";

/**
 * The columns `readVersionAst` reads, for a caller's own select. The `CASE`
 * is `canonicalLegislationAstSource` in SQL; the page-read test holds the two
 * to the same answer for every mode and key state.
 *
 * `document_ast` holds a whole consolidated statute, so it is projected only
 * for the rows that will be parsed out of it. For a row object storage serves,
 * the `CASE` never evaluates the column, so Postgres neither detoasts the
 * JSONB nor puts it on the wire.
 */
export const versionAstColumnsFor = (mode: CorpusStorageMode) => ({
  id: legislationDocuments.id,
  astS3Key: legislationDocuments.astS3Key,
  documentAst:
    mode === "off"
      ? sql<unknown>`${legislationDocuments.documentAst}`
      : sql<unknown>`CASE WHEN ${legislationDocuments.astS3Key} IS NULL THEN ${legislationDocuments.documentAst} END`,
});

/** {@link versionAstColumnsFor} the mode configured now. */
export const versionAstColumns = () =>
  versionAstColumnsFor(corpusStorageMode());
