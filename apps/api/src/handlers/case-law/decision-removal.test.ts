import { expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import * as schema from "@/api/db/schema";
import { CASE_LAW_DECISION_ROW_REMOVAL } from "@/api/handlers/case-law/decision-removal";
import { CASE_LAW_REMOVAL_STORES } from "@/api/handlers/case-law/removal-stores";

const tables = Object.values(schema).filter((value) => is(value, PgTable));

/** Corpus tables with a decision id column that no foreign key guards. */
const unguardedReferences = (): string[] =>
  tables.flatMap((table) => {
    const config = getTableConfig(table);
    if (
      config.name === "case_law_decisions" ||
      // Tenant-held copies use their own cleanup boundary, as for erasure.
      config.columns.some(
        ({ name }) => name === "organization_id" || name === "workspace_id",
      )
    ) {
      return [];
    }
    const guarded = new Set(
      config.foreignKeys.flatMap((key) => {
        const reference = key.reference();
        return getTableConfig(reference.foreignTable).name ===
          "case_law_decisions"
          ? reference.columns.map(({ name }) => name)
          : [];
      }),
    );
    // A decision id array (`candidate_decision_ids`) can carry no foreign key.
    return config.columns.some(
      ({ name }) =>
        (name.endsWith("decision_id") || name.endsWith("decision_ids")) &&
        !guarded.has(name),
    )
      ? [config.name]
      : [];
  });

const declared = new Set(
  CASE_LAW_DECISION_ROW_REMOVAL.map(({ table }) => table),
);

test("each table has one row-removal disposition", () => {
  expect(declared.size).toBe(CASE_LAW_DECISION_ROW_REMOVAL.length);
});

test("every decision reference without a foreign key has a row-removal disposition", () => {
  const references = unguardedReferences();
  expect(references).toContain("case_law_decision_fallback_identities");
  expect(references.filter((name) => !declared.has(name))).toEqual([]);
});

test("every store the erasure keeps has a row-removal disposition", () => {
  const kept = Object.entries(CASE_LAW_REMOVAL_STORES)
    .filter(([, store]) => store.type === "tombstone")
    .map(([name]) => name);
  expect(kept).toContain("case_law_decision_source_identities");
  expect(kept.filter((name) => !declared.has(name))).toEqual([]);
});

test("the census detects an unenrolled reference", () => {
  const references = unguardedReferences();
  const without = new Set(
    [...declared].filter((name) => name !== "case_law_sitemap_touches"),
  );
  expect(references.filter((name) => !without.has(name))).toEqual([
    "case_law_sitemap_touches",
  ]);
});
