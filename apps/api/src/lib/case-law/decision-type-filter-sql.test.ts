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
  // Captured with the Hungarian interim and partial judgment keys, including
  // placeholder ordering and values.
  expect(sha256Hex(JSON.stringify(statements))).toBe(
    "a4d06dcad1e03a0b036cc9a6384d56a4a5d37703ba94bcef48e0d1b394d623f2",
  );
});
