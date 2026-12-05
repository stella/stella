import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import type { IntroducedMigrationIndex } from "@/api/lib/db/migration-history";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-content-hash";
import { pendingDeferredDocumentSql } from "@/api/lib/legal-search/sk-document-pending-sql";

const COLUMNS = {
  redactedAt: sql.identifier("redacted_at"),
  textWithdrawnAt: sql.identifier("text_withdrawn_at"),
  fulltext: sql.identifier("fulltext"),
  documentUrl: sql.identifier("document_url"),
  contentHash: sql.identifier("content_hash"),
  documentAst: sql.identifier("document_ast"),
};

const EMPTY_CORPUS_HASHES_VARCHAR_ARRAY = `ARRAY[${EMPTY_CORPUS_CONTENT_HASHES.map((hash) => `('${hash}'::text)::character varying`).join(", ")}]`;

/** The queue's own predicate, which the outstanding indexes are built with. */
const OPEN_PREDICATE_SQL = new PgDialect().sqlToQuery(
  pendingDeferredDocumentSql(COLUMNS),
).sql;
const OPEN_DEFINITION_PREDICATE = `((redacted_at IS NULL) AND (text_withdrawn_at IS NULL) AND (fulltext IS NULL) AND (document_url IS NOT NULL) AND ((content_hash IS NULL) OR ((content_hash)::text = ANY ((${EMPTY_CORPUS_HASHES_VARCHAR_ARRAY})::text[])) OR (document_ast IS NOT NULL)))`;

/**
 * They replace `case_law_decisions_document_outstanding_idx` and its date-led
 * twin, whose predicate still took withdrawn decisions in.
 */
const OPEN_OUTSTANDING_MIGRATION =
  "20261205215710_case_law_document_open_outstanding_idx";

/** Presence probe and id-ordered pages over the queue's pending rows. */
export const DOCUMENT_OPEN_OUTSTANDING_INDEX = {
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_document_open_outstanding_idx" ON public."case_law_decisions" USING btree ("source_id", "id") WHERE ${OPEN_PREDICATE_SQL}`,
  definitionBody: `ON public.case_law_decisions USING btree (source_id, id) WHERE ${OPEN_DEFINITION_PREDICATE}`,
  introducedBy: OPEN_OUTSTANDING_MIGRATION,
  isUnique: false,
  name: "case_law_decisions_document_open_outstanding_idx",
  tableName: "case_law_decisions",
} as const satisfies IntroducedMigrationIndex & { createSql: string };

/** Date-led pages over the queue's pending rows, undated decisions last. */
export const DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX = {
  createSql: `CREATE INDEX CONCURRENTLY "case_law_decisions_document_open_outstanding_date_idx" ON public."case_law_decisions" USING btree ("source_id", "decision_date" DESC NULLS LAST, "id") WHERE ${OPEN_PREDICATE_SQL}`,
  definitionBody: `ON public.case_law_decisions USING btree (source_id, decision_date DESC NULLS LAST, id) WHERE ${OPEN_DEFINITION_PREDICATE}`,
  introducedBy: OPEN_OUTSTANDING_MIGRATION,
  isUnique: false,
  name: "case_law_decisions_document_open_outstanding_date_idx",
  tableName: "case_law_decisions",
} as const satisfies IntroducedMigrationIndex & { createSql: string };
