import { expect, test } from "bun:test";

import { indexSchemaSource, renderSchemaIndex } from "./generate-schema-index";

const SOURCE = `
import * as p from "drizzle-orm/pg-core";

/**
 * Conversations a user holds. Each belongs to one organization.
 */
export const threads = p.pgTable(
  "chat_threads",
  {
    id: pUuid<"chatThread">().primaryKey(),
    // The matter it lives under. Null for a global chat.
    workspaceId: safeWorkspaceId("workspace_id").references(() => w.id),
    title: p.varchar({ length: 255 }).notNull(),
    /**
     * Matters the chat draws context from. Empty means none pinned.
     */
    contextMatterIds: safeWorkspaceId("context_matter_ids")
      .array()
      .notNull()
      .default([]),
    ...retryColumns(),
  },
  (table) => [...threadPolicies()],
);

export const locks = p.pgTable.withRLS("locks", {
  key: p.text().primaryKey(),
});

export const threadView = p.pgView("chat_threads_view").as((qb) =>
  qb.select().from(threads),
);

export const notATable = { id: 1 };
const unexported = p.pgTable("hidden", { id: p.text() });
`;

const tables = indexSchemaSource({ fileName: "chat.ts", source: SOURCE });

test("indexes each exported relation with its SQL name, export, line and summary", () => {
  expect(
    tables.map(({ exportName, line, rls, sqlName, summary }) => ({
      exportName,
      line,
      rls,
      sqlName,
      summary,
    })),
  ).toEqual([
    {
      exportName: "threads",
      line: 7,
      rls: true,
      sqlName: "chat_threads",
      summary: "Conversations a user holds.",
    },
    {
      exportName: "locks",
      line: 26,
      rls: true,
      sqlName: "locks",
      summary: "",
    },
    {
      exportName: "threadView",
      line: 30,
      rls: false,
      sqlName: "chat_threads_view",
      summary: "",
    },
  ]);
});

test("a table enabling RLS through its own chain is indexed as RLS", () => {
  const indexed = indexSchemaSource({
    fileName: "audit.ts",
    source: `
export const audited = p.pgTable("audited", { id: p.text() }).enableRLS();
export const plain = p.pgTable("plain", { id: p.text() });
`,
  });
  expect(indexed.map(({ rls, sqlName }) => ({ rls, sqlName }))).toEqual([
    { rls: true, sqlName: "audited" },
    { rls: false, sqlName: "plain" },
  ]);
});

test("derives view columns from the referenced table declaration", () => {
  const view = tables.find(({ exportName }) => exportName === "threadView");

  expect(view?.sqlName).toBe("chat_threads_view");
  expect(
    view?.columns.map(({ key, sqlName, builder }) => ({
      key,
      sqlName,
      builder,
    })),
  ).toEqual(
    tables
      .at(0)
      ?.columns.map(({ key, sqlName, builder }) => ({ key, sqlName, builder })),
  );
});

test("indexes only the source fields retained by a view's column projection", () => {
  const indexed = indexSchemaSource({
    fileName: "decisions.ts",
    source: `
export const decisions = p.pgTable("decisions", {
  id: p.text(),
  receipt: p.jsonb("replay_receipt"),
  evidence: p.jsonb("failure_evidence"),
});
const { receipt: _receipt, evidence, ...readColumns } = getTableColumns(decisions);
export const publicDecisions = p.pgView("public_decisions").as((qb) =>
  qb.select(readColumns).from(decisions),
);
`,
  });

  expect(
    indexed.map(({ sqlName, columns }) => ({
      sqlName,
      columns: columns.map((column) => column.sqlName),
    })),
  ).toEqual([
    {
      sqlName: "decisions",
      columns: ["id", "replay_receipt", "failure_evidence"],
    },
    { sqlName: "public_decisions", columns: ["id"] },
  ]);
});

test("reads a column's SQL name, builder and flags from its builder chain", () => {
  expect(tables.at(0)?.columns).toEqual([
    {
      builder: "pUuid",
      flags: ["pk", "not null"],
      key: "id",
      line: 10,
      sqlName: "id",
      summary: "",
    },
    {
      builder: "safeWorkspaceId",
      flags: ["fk", "null"],
      key: "workspaceId",
      line: 12,
      sqlName: "workspace_id",
      summary: "The matter it lives under.",
    },
    {
      builder: "varchar",
      flags: ["not null"],
      key: "title",
      line: 13,
      sqlName: "title",
      summary: "",
    },
    {
      builder: "safeWorkspaceId",
      flags: ["array", "default", "not null"],
      key: "contextMatterIds",
      line: 17,
      sqlName: "context_matter_ids",
      summary: "Matters the chat draws context from.",
    },
    {
      builder: "spread",
      flags: [],
      key: "{...retryColumns()}",
      line: 21,
      sqlName: "{...retryColumns()}",
      summary: "",
    },
  ]);
});

test("cuts a long summary to one bounded line", () => {
  const long = `export const t = p.pgTable("t", {
    /** ${"word ".repeat(80)}*/
    c: p.text(),
  });`;
  const summary = indexSchemaSource({ fileName: "t.ts", source: long })
    .at(0)
    ?.columns.at(0)?.summary;

  expect(summary?.length).toBe(160);
  expect(summary?.endsWith("…")).toBe(true);
});

test("renders one grep-able line per column under a heading per table", () => {
  const rendered = renderSchemaIndex("db/schema/chat.ts", tables) ?? "";

  expect(rendered).toContain("## chat_threads · `threads` · chat.ts:7 · rls");
  expect(rendered).toMatch(
    /^chat_threads\.workspace_id +safeWorkspaceId +fk,null +chat\.ts:12 +The matter it lives under\.$/mu,
  );
  expect(rendered).toMatch(/^locks\.key +text +pk,not null +chat\.ts:27$/mu);
});

test("a module without tables has no index", () => {
  expect(renderSchemaIndex("db/schema/common.ts", [])).toBeNull();
});

test("an abbreviation does not end a summary", () => {
  const source = `export const t = p.pgTable("t", {
    /** Labels per kind (e.g. contract or memo), i.e. a taxonomy. Shown in filters. */
    c: p.text(),
  });`;

  expect(
    indexSchemaSource({ fileName: "t.ts", source }).at(0)?.columns.at(0)
      ?.summary,
  ).toBe("Labels per kind (e.g. contract or memo), i.e. a taxonomy.");
});

test("an identity column is generated and never null; a computed one may be", () => {
  const source = `export const t = p.pgTable("t", {
    id: p.integer().generatedAlwaysAsIdentity(),
    seq: p.bigint({ mode: "number" }).generatedByDefaultAsIdentity(),
    total: p.integer().generatedAlwaysAs(sql\`1\`),
  });`;

  expect(
    indexSchemaSource({ fileName: "t.ts", source })
      .at(0)
      ?.columns.map(({ flags, key }) => ({ flags, key })),
  ).toEqual([
    { flags: ["generated", "not null"], key: "id" },
    { flags: ["generated", "not null"], key: "seq" },
    { flags: ["generated", "null"], key: "total" },
  ]);
});

test("named table constraints retain every local foreign-key column", () => {
  const indexed = indexSchemaSource({
    fileName: "links.ts",
    source: `
export const links = p.pgTable("links", {
  sourceId: p.uuid("source_id").notNull(),
  decisionId: p.uuid("decision_id").notNull(),
  organizationId: p.uuid("organization_id"),
  title: p.text(),
}, (table) => [
  p.foreignKey({
    name: "links_source_fk",
    columns: [table.sourceId],
    foreignColumns: [sources.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "links_decision_organization_fk",
    columns: [table.decisionId, table.organizationId],
    foreignColumns: [decisions.id, decisions.organizationId],
  }),
]);`,
  });
  expect(
    indexed.at(0)?.columns.map(({ key, flags }) => ({ key, flags })),
  ).toEqual([
    { key: "sourceId", flags: ["fk", "not null"] },
    { key: "decisionId", flags: ["fk", "not null"] },
    { key: "organizationId", flags: ["fk", "null"] },
    { key: "title", flags: ["null"] },
  ]);
});

test.each(["pgTable", "pgView"])(
  "indexes %s columns derived from a private factory",
  (builder) => {
    const source = `
const populationColumns = () => ({
  /** The source counted by this bucket. */
  sourceId: safeUuid("source_id").notNull(),
  total: p.integer().notNull(),
});
export const population = p.${builder}("population", populationColumns());
`;
    const indexed = indexSchemaSource({ fileName: "population.ts", source });
    expect(
      indexed.map(({ exportName, sqlName }) => ({ exportName, sqlName })),
    ).toEqual([{ exportName: "population", sqlName: "population" }]);
    expect(
      indexed.at(0)?.columns.map(({ key, sqlName, line, summary }) => ({
        key,
        sqlName,
        line,
        summary,
      })),
    ).toEqual([
      {
        key: "sourceId",
        sqlName: "source_id",
        line: 4,
        summary: "The source counted by this bucket.",
      },
      { key: "total", sqlName: "total", line: 5, summary: "" },
    ]);
  },
);
