import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { sha256Hex } from "@stll/sha256/bun";

import {
  decisionTypeFilterSql,
  decisionTypeKeysSql,
  decisionTypeKindSql,
} from "@/api/lib/case-law/decision-type-filter-sql";

test("Czech type filters, facets and index ranges emit the base SQL and parameters", () => {
  const dialect = new PgDialect();
  const column = sql`d.decision_type`;
  const statements = [
    decisionTypeKindSql(column, "CZE"),
    ...["judgment", "rozsudek", "decision", "other", "ARRÊT", "DÉCISION"].map(
      (requested) => decisionTypeFilterSql(column, requested, "CZE"),
    ),
    ...["judgment", "decision", "other", "ARRÊT", "DÉCISION"].flatMap(
      (requested) => decisionTypeKeysSql(requested, "CZE") ?? [],
    ),
  ].map((statement) => dialect.sqlToQuery(statement));
  // Captured from f2e13796b8, including placeholder ordering and values.
  expect(sha256Hex(JSON.stringify(statements))).toBe(
    "6e256f9d8928d16349c88ea51b233f05ff41d7dd7ba53e4f6484996b5eb55213",
  );
});
