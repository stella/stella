import { panic } from "better-result";

/**
 * `case_law_decisions.content_changed_at`, introduced by migration
 * 20261117160000_case_law_content_changed_at: when the decision's content
 * last changed, so a consumer can read only the rows whose content changed
 * since it last looked, instead of every row of a source.
 *
 * `updated_at` cannot answer that: it is stamped by the query builder, and a
 * raw SQL write leaves it alone. This column is stamped by a trigger on every
 * write path, and only when a content column's value actually changed.
 *
 * A consumer that measures a decision reads only the columns listed here,
 * plus the identity (`id`, `created_at`) and this column. A column added to
 * the list without the trigger, or to the trigger without the list, fails
 * `case-law-content-changed-at.postgres.test.ts`.
 */

/** How the trigger compares a content column's old and new value. */
export const CONTENT_COMPARISON = {
  /** The value itself. */
  value: "value",
  /**
   * The full text's size in UTF-8 bytes wherever the text is stored: the
   * column's value, or the inline text's stored size on a row written before
   * the column. A reader measures it with {@link caseLawFulltextBytesSql}.
   */
  textSize: "textSize",
  /**
   * The value, compared by {@link CASE_LAW_STRUCTURE_CHANGE_TRIGGER} only on
   * a write that sets the column, so a write that leaves it alone never reads
   * it. Any other value is a change, whatever its size or the content hash;
   * kept or cleared under the same content hash, or at the settle that
   * records a first hash, it is a storage move. A consumer reads its stored
   * size from the header, which never reads the value; the stamp, not that
   * size, says whether it changed.
   */
  storedSize: "storedSize",
  /**
   * The content hash, which digests the content: a change or a clear is a
   * content change, and so is a first hash on a row that held no full text.
   * A first hash on a row whose text was inline records that same text's new
   * place in object storage, so it is not.
   */
  contentHash: "contentHash",
} as const;

export type ContentComparison =
  (typeof CONTENT_COMPARISON)[keyof typeof CONTENT_COMPARISON];

/**
 * The content columns of a decision, by PostgreSQL name. The Postgres test
 * writes each one, so a name that is not a column fails it.
 */
export type CaseLawContentColumn =
  | "source_id"
  | "redacted_at"
  | "country"
  | "case_number"
  | "court"
  | "decision_type"
  | "ecli"
  | "metadata"
  | "decision_date"
  | "source_document_id"
  | "language"
  | "fulltext_bytes"
  | "sections"
  | "document_ast"
  | "content_hash";

/**
 * The content columns of a decision, by PostgreSQL name, and how a change to
 * each is detected. Full text counts by its size, `fulltext_bytes` (migration
 * 20261209055808_case_law_fulltext_bytes): a reader measures its size, never
 * its text, and the size stays the same when the text moves into object
 * storage, so a settle, trim or repack does not move the stamp. Sections and
 * AST count by value in their own trigger, the content hash by
 * {@link CONTENT_COMPARISON}'s `contentHash` rule.
 */
export const CASE_LAW_CONTENT_COLUMNS = {
  source_id: CONTENT_COMPARISON.value,
  redacted_at: CONTENT_COMPARISON.value,
  country: CONTENT_COMPARISON.value,
  case_number: CONTENT_COMPARISON.value,
  court: CONTENT_COMPARISON.value,
  decision_type: CONTENT_COMPARISON.value,
  ecli: CONTENT_COMPARISON.value,
  metadata: CONTENT_COMPARISON.value,
  decision_date: CONTENT_COMPARISON.value,
  source_document_id: CONTENT_COMPARISON.value,
  language: CONTENT_COMPARISON.value,
  fulltext_bytes: CONTENT_COMPARISON.textSize,
  sections: CONTENT_COMPARISON.storedSize,
  document_ast: CONTENT_COMPARISON.storedSize,
  content_hash: CONTENT_COMPARISON.contentHash,
} as const satisfies Record<CaseLawContentColumn, ContentComparison>;

/**
 * The full text's size as a reader measures it, for a decisions table
 * aliased `alias`: NULL when the decision has no full text or its size is not
 * known (text that left Postgres before `fulltext_bytes` existed).
 */
export const caseLawFulltextBytesSql = (alias: string): string =>
  `coalesce(${alias}.fulltext_bytes, octet_length(${alias}.fulltext))`;

/**
 * A content column as the stamp compares it, for a decisions table aliased
 * `alias`, so a consumer reads exactly what moves the stamp and nothing that
 * does not. Sizes are read from the value's header; nothing is detoasted.
 */
export const caseLawContentColumnSql = (
  column: CaseLawContentColumn,
  alias: string,
): string => {
  const comparison: ContentComparison = CASE_LAW_CONTENT_COLUMNS[column];
  switch (comparison) {
    case CONTENT_COMPARISON.value:
    case CONTENT_COMPARISON.contentHash:
      return `${alias}.${column}`;
    case CONTENT_COMPARISON.textSize:
      return caseLawFulltextBytesSql(alias);
    case CONTENT_COMPARISON.storedSize:
      return `pg_column_size(${alias}.${column})`;
    default: {
      comparison satisfies never;
      return panic(`Unhandled content comparison: ${String(comparison)}`);
    }
  }
};

/** The trigger that keeps `fulltext_bytes`; it fires before the stamp. */
export const CASE_LAW_FULLTEXT_BYTES_TRIGGER =
  "case_law_decisions_zx_fulltext_bytes";
export const CASE_LAW_CONTENT_CHANGE_TRIGGER =
  "case_law_decisions_zy_content_changed_at";

export const CASE_LAW_CONTENT_CHANGE_FUNCTION = "stamp_case_law_content_change";

/**
 * The stamp for sections and AST, fired only by a write that sets either
 * (`BEFORE UPDATE OF`), after {@link CASE_LAW_CONTENT_CHANGE_TRIGGER}.
 */
export const CASE_LAW_STRUCTURE_CHANGE_TRIGGER =
  "case_law_decisions_zy_content_changed_at_structure";
export const CASE_LAW_STRUCTURE_CHANGE_FUNCTION =
  "stamp_case_law_structure_change";
