import { expect, test } from "bun:test";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";

import { caseLawDecisions } from "@/api/db/schema";
import {
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
} from "@/api/lib/legal-search/sk-document-outstanding-index";
import { pendingDeferredDocumentSql } from "@/api/lib/legal-search/sk-document-pending-sql";

const OUTSTANDING_INDEXES = [
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
];

const queuePredicate = () =>
  new PgDialect()
    .sqlToQuery(pendingDeferredDocumentSql(caseLawDecisions))
    .sql.replaceAll('"case_law_decisions".', "");

test("every outstanding-document index uses the queue's exact pending predicate", () => {
  for (const { name } of OUTSTANDING_INDEXES) {
    const index = getTableConfig(caseLawDecisions).indexes.find(
      ({ config }) => config.name === name,
    );
    const indexPredicate = index?.config.where;

    expect(indexPredicate).toBeDefined();
    expect(
      indexPredicate && new PgDialect().sqlToQuery(indexPredicate).sql,
    ).toBe(
      new PgDialect().sqlToQuery(pendingDeferredDocumentSql(caseLawDecisions))
        .sql,
    );
  }
});

test("the queue's pending predicate leaves redacted and withdrawn decisions out", () => {
  expect(queuePredicate()).toStartWith(
    '("redacted_at" IS NULL AND "text_withdrawn_at" IS NULL AND ',
  );
});

test("online repair creates the index with the shared outstanding predicate", () => {
  expect(DOCUMENT_OPEN_OUTSTANDING_INDEX.createSql).toBe(
    `CREATE INDEX CONCURRENTLY "case_law_decisions_document_open_outstanding_idx" ON public."case_law_decisions" USING btree ("source_id", "id") WHERE ${queuePredicate()}`,
  );
});

test("online repair preserves newest-first order with undated decisions last", () => {
  expect(DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX.createSql).toBe(
    `CREATE INDEX CONCURRENTLY "case_law_decisions_document_open_outstanding_date_idx" ON public."case_law_decisions" USING btree ("source_id", "decision_date" DESC NULLS LAST, "id") WHERE ${queuePredicate()}`,
  );
});
