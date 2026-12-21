// parser-output-unchanged: Only public document presence evaluation order changes. Ingestion predicates and parser output stay unchanged.
/**
 * One definition of "this decision holds a document", shared by
 * everything that has to decide whether a payload is safe to overwrite,
 * safe to drop, or still worth fetching.
 *
 * The question is asked in three places that must agree — the ingestion
 * refresh, the deferred-document queue, and the column trim — and each
 * of them destroys or re-fetches a document when it gets the answer
 * wrong. It is answered without reading the payload: the text can be
 * megabytes, and two of the three callers ask it inside a loop.
 */

import { notInArray, sql } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";

import { CASE_LAW_CORPUS_MIRROR_STATUS } from "@/api/db/schema";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-content-hash";
import { storedCorpusWriteIsCompleteSql } from "@/api/lib/legal-search/corpus-stored-write";
import { storedObservationHasDetail } from "@/api/lib/legal-search/partial-observation-sql";

/**
 * A jsonb array's length, or 0 for anything that is not an array.
 * `jsonb_array_length` raises on a non-array, and these columns hold
 * `{}` (the empty-AST placeholder) as often as they hold a document.
 */
const jsonbArrayLength = (column: SQL | Column) =>
  sql`coalesce(jsonb_array_length(case when jsonb_typeof(${column}) = 'array' then ${column} else '[]'::jsonb end), 0)`;

type DecisionPayloadColumns = {
  fulltext: Column;
  documentAst: Column;
  sections: Column;
  contentHash: Column;
  textS3Key: Column;
  normalizedS3Key: Column;
  astS3Key: Column;
};

/**
 * Whether the row's own Postgres columns hold a document.
 *
 * An empty string is the "fetched, and the source had nothing" marker
 * rather than a document, and `{}` is the placeholder an adapter without
 * a parser emits, so neither counts.
 */
export const pgPayloadCarriesDocumentFor = ({
  fulltext,
  documentAst,
  sections,
}: Pick<
  DecisionPayloadColumns,
  "fulltext" | "documentAst" | "sections"
>): SQL<boolean> => sql<boolean>`(
  coalesce(${fulltext}, '') <> ''
  or ${jsonbArrayLength(sql`${documentAst} -> 'blocks'`)} > 0
  or ${jsonbArrayLength(sections)} > 0
)`;

/** Whether either storage location holds a readable decision document. */
export const rowHoldsDocumentFor = (
  table: DecisionPayloadColumns,
): SQL<boolean> => sql<boolean>`(
  ${pgPayloadCarriesDocumentFor(table)}
  or (
    ${storedCorpusWriteIsCompleteSql(table)}
    and ${notInArray(table.contentHash, [...EMPTY_CORPUS_CONTENT_HASHES])}
  )
)`;

/**
 * The whitespace `String.prototype.trim` removes, which is what
 * `hasDocumentText` trims; Postgres `btrim` removes only spaces by default.
 */
const TRIMMED_TEXT_WHITESPACE =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Whether the row's own text column holds text once trimmed as `hasDocumentText` trims it. */
export const storedInlineTextIsPresentFor = (fulltext: Column): SQL<boolean> =>
  sql<boolean>`coalesce(btrim(${fulltext}, ${TRIMMED_TEXT_WHITESPACE}) <> '', false)`;

/**
 * A stored decision that was read in full, as far as its row can say: the
 * one definition, in both storage modes, of a decision that may stand in
 * for a held document's read.
 *
 * It is never a listing-only observation and never redacted. Its text is
 * then either in the row, non-empty once trimmed, or in a settled, complete
 * corpus write whose payload is not one of the empty shapes. The redaction
 * test is its own: the table check that erases a redacted row's payload is
 * not validated against every existing row.
 *
 * The corpus half is as far as the row goes: the writer stores a text object
 * for any payload that carries a document, so one whose text is blank but
 * whose sections or AST are not has a text object too, and nothing in the
 * row tells the two apart. A reader of a candidate without inline text
 * confirms the text from the object with `hasDocumentText`.
 */
export const storedDecisionReadInFullFor = (
  table: DecisionPayloadColumns & {
    metadata: Column;
    corpusMirrorStatus: Column;
    redactedAt: Column;
  },
): SQL<boolean> => sql<boolean>`(
  ${storedObservationHasDetail(table.metadata)}
  and ${table.redactedAt} is null
  and (
    ${storedInlineTextIsPresentFor(table.fulltext)}
    or (
      ${table.corpusMirrorStatus} = ${CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED}
      and ${storedCorpusWriteIsCompleteSql(table)}
      and ${notInArray(table.contentHash, [...EMPTY_CORPUS_CONTENT_HASHES])}
    )
  )
)`;

/** A supplement is placed only when its judgment includes the current source version. */
export const supplementIsMergedFor = ({
  decisionId,
  sourceHash,
  mergedSourceHash,
}: {
  decisionId: Column;
  sourceHash: Column;
  mergedSourceHash: Column;
}): SQL<boolean> =>
  sql<boolean>`coalesce(${decisionId} is not null and ${mergedSourceHash} = ${sourceHash}, false)`;

/**
 * Public reads cannot inspect the normalized corpus key. Confirm the readable
 * pointers instead: completed corpus writes persist all keys atomically, and
 * an isolated normalized key is never a confirmed document write.
 * CASE keeps PostgreSQL from loading large inline values for every language
 * version when the corpus pointers already establish document presence.
 */
export const publicRowHoldsDocumentFor = (
  table: Omit<DecisionPayloadColumns, "normalizedS3Key">,
): SQL<boolean> => sql<boolean>`(
  case when ${table.textS3Key} is not null
    and ${table.astS3Key} is not null
    and ${table.contentHash} is not null
    and ${notInArray(table.contentHash, [...EMPTY_CORPUS_CONTENT_HASHES])}
  then true else ${pgPayloadCarriesDocumentFor(table)} end
)`;

/**
 * Whether a content hash names the payload a metadata-first ingest
 * writes before the document exists. Such objects are present, keyed and
 * readable, and hold nothing — so their existence proves only that the
 * corpus was written to, never that it holds a document.
 */
export const namesEmptyCorpusPayload = (contentHash: string | null): boolean =>
  contentHash !== null && EMPTY_CORPUS_CONTENT_HASHES.includes(contentHash);

/**
 * Whether object storage holds a document for this row: it has been
 * written to, and what it holds is not one of the empty shapes.
 */
export const corpusCarriesDocument = (contentHash: string | null): boolean =>
  contentHash !== null && !namesEmptyCorpusPayload(contentHash);
