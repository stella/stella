import { expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable, pgTable, uuid } from "drizzle-orm/pg-core";

import * as schema from "@/api/db/schema";
import { CASE_LAW_DECISION_ROW_REMOVAL } from "@/api/handlers/case-law/decision-removal";
import { CASE_LAW_REMOVAL_STORES } from "@/api/handlers/case-law/removal-stores";
import { WITHDRAWN_COPY_REGISTRY } from "@/api/lib/case-law/withdrawn-copy-registry";

const tables = Object.values(schema).filter((value) => is(value, PgTable));

type TableConfig = ReturnType<typeof getTableConfig>;

const scopesItself = (config: TableConfig) =>
  config.columns.some(
    ({ name }) => name === "organization_id" || name === "workspace_id",
  );

/**
 * The tenant tables among `among`: those with an organization or matter
 * column, and those that reach one through their foreign keys, as a
 * message reaches its answer's organization.
 */
const tenantTableNames = (among: readonly PgTable[]): ReadonlySet<string> => {
  const configs = among.map((table) => getTableConfig(table));
  const tenants = new Set(configs.filter(scopesItself).map(({ name }) => name));
  let grew = true;
  while (grew) {
    grew = false;
    for (const config of configs) {
      if (
        !tenants.has(config.name) &&
        config.foreignKeys.some((key) =>
          tenants.has(getTableConfig(key.reference().foreignTable).name),
        )
      ) {
        tenants.add(config.name);
        grew = true;
      }
    }
  }
  return tenants;
};

const tenantTables = tenantTableNames(tables);
const isTenantTable = (config: TableConfig) => tenantTables.has(config.name);

/** Tables, a tenant's included, with a decision id column no foreign key guards. */
const unguardedReferences = (): string[] =>
  tables.flatMap((table) => {
    const config = getTableConfig(table);
    if (config.name === "case_law_decisions") {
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

/** Each foreign key a tenant's table holds on a decision. */
const tenantForeignKeys = (among: readonly PgTable[] = tables) => {
  const tenants = tenantTableNames(among);
  return among.flatMap((table) => {
    const config = getTableConfig(table);
    return tenants.has(config.name)
      ? config.foreignKeys
          .filter(
            (key) =>
              getTableConfig(key.reference().foreignTable).name ===
              "case_law_decisions",
          )
          .map((key) => ({
            table: config.name,
            onDelete: key.onDelete ?? "no action",
          }))
      : [];
  });
};

const declared = new Set(
  CASE_LAW_DECISION_ROW_REMOVAL.map(({ table }) => table),
);
const dispositionOf = (table: string) =>
  CASE_LAW_DECISION_ROW_REMOVAL.find((entry) => entry.table === table)?.type;

test("each table has one row-removal disposition", () => {
  expect(declared.size).toBe(CASE_LAW_DECISION_ROW_REMOVAL.length);
});

test("every decision reference without a foreign key has a row-removal disposition", () => {
  const references = unguardedReferences();
  expect(references).toContain("case_law_decision_fallback_identities");
  expect(references.filter((name) => !declared.has(name))).toEqual([]);
});

test("document citations retain the matter's reference after a decision is removed", () => {
  expect(dispositionOf("document_citations")).toBe("kept");
  expect(WITHDRAWN_COPY_REGISTRY.documentCitations.fields).toEqual({});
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

test("a tenant's foreign key on a decision refuses the removal and restricts the delete", () => {
  const keys = tenantForeignKeys();
  expect(keys.map(({ table }) => table)).toContain("case_law_matter_links");
  expect(
    keys.filter(
      ({ table, onDelete }) =>
        dispositionOf(table) !== "refused-while-present" ||
        (onDelete !== "restrict" && onDelete !== "no action"),
    ),
  ).toEqual([]);
});

test("a tenant table scoped through its parent is a tenant table", () => {
  expect(tenantTables.has("legal_reader_answer_messages")).toBe(true);
  expect(tenantTables.has("case_law_citations")).toBe(false);
  // A cascading decision key on a table scoped only through its parent.
  const probe = pgTable("removal_census_probe_messages", {
    id: uuid("id").primaryKey(),
    answerId: uuid("answer_id")
      .notNull()
      .references(() => schema.legalReaderAnswers.id),
    sourceDecisionId: uuid("source_decision_id").references(
      () => schema.caseLawDecisions.id,
      { onDelete: "cascade" },
    ),
  });
  expect(tenantForeignKeys([...tables, probe])).toContainEqual({
    table: "removal_census_probe_messages",
    onDelete: "cascade",
  });
});

test("every tenant table that holds a copy of a decision has a row-removal disposition", () => {
  const copies = Object.keys(WITHDRAWN_COPY_REGISTRY).map((key) => {
    const table: unknown = Reflect.get(schema, key);
    return is(table, PgTable) ? getTableConfig(table).name : key;
  });
  expect(copies).toContain("legal_reader_annotations");
  expect(copies.filter((name) => !declared.has(name))).toEqual([]);
  // And the other way: every tenant table declared kept is a registered copy.
  expect(
    CASE_LAW_DECISION_ROW_REMOVAL.filter(({ table, type }) => {
      const entry = tables.find(
        (candidate) => getTableConfig(candidate).name === table,
      );
      return (
        type === "kept" &&
        entry !== undefined &&
        isTenantTable(getTableConfig(entry)) &&
        !copies.includes(table)
      );
    }),
  ).toEqual([]);
  // Unguarded tenant references are in the copy registry, so neither census misses one.
  expect(
    unguardedReferences().filter((name) => {
      const table = tables.find((entry) => getTableConfig(entry).name === name);
      return (
        table !== undefined &&
        isTenantTable(getTableConfig(table)) &&
        !copies.includes(name)
      );
    }),
  ).toEqual([]);
});

test("every decision id names a removal policy or a retained owner", () => {
  const policies = new Set([
    ...CASE_LAW_DECISION_ROW_REMOVAL.filter(({ reason }) => reason.trim()).map(
      ({ table }) => table,
    ),
    ...Object.entries(CASE_LAW_REMOVAL_STORES).flatMap(([name, store]) => {
      switch (store.type) {
        case "copies":
          expect(getTableConfig(store.table).name).toBe(name);
          return [name];
        case "remove":
          return [name];
        case "removed-by-owner":
        case "tombstone":
          return store.owner.trim() ? [name] : [];
        default:
          store satisfies never;
          return [];
      }
    }),
  ]);
  const missing = (among: readonly PgTable[]) =>
    among
      .map(getTableConfig)
      .filter(
        ({ columns, foreignKeys }) =>
          columns.some(({ name }) => /decision_ids?$/u.test(name)) ||
          foreignKeys.some(
            (key) => key.reference().foreignTable === schema.caseLawDecisions,
          ),
      )
      .map(({ name }) => name)
      .filter((name) => !policies.has(name));
  expect(missing(tables)).toEqual([]);
  const probe = pgTable("publication_notes", {
    decisionId: uuid("decision_id"),
  });
  expect(missing([probe])).toEqual(["publication_notes"]);
});
