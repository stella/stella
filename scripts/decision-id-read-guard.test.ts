import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  DECISION_ID_READ_KIND,
  DECISION_ROW_OWNERS,
  decisionIdReadFiles,
  decisionIdReads,
  PUBLISHED_ROW_ID_HOLDERS,
  refusedDecisionIdReads,
} from "./decision-id-read-guard";
import { guardEnforcesLine } from "./guard-rollouts";

const GUARD = "decision-id-read";
const REPO_ROOT = path.resolve(import.meta.dir, "..");
const HANDLER = "apps/api/src/handlers/library/planted.ts";
const LIB_HELPER = "apps/api/src/lib/library/planted.ts";
/** A module that acts on stored rows, and so may read those by id. */
const ROW_OWNER = "apps/api/src/handlers/case-law/decision-removal.ts";
const sourceOf = (file: string) =>
  readFileSync(path.join(REPO_ROOT, file), "utf-8");

/** A planted `sql` template; `#{…}` is its interpolation. */
const sqlTemplate = (text: string) => `sql\`${text.split("#{").join("${")}\``;

const HEADER = `
import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  caseLawCitations,
  caseLawDecisions,
  publishedCaseLawDecisions,
  unredactedCaseLawDecisions,
} from "@/api/db/schema";
`;
const kindsOf = (body: string, file = HANDLER) =>
  refusedDecisionIdReads({ file, source: `${HEADER}${body}` }).map(
    ({ kind }) => kind,
  );

describe("the API reads a decision by id only through the resolved conditions", () => {
  const files = decisionIdReadFiles(REPO_ROOT);

  test("the check covers everything the API ships", () => {
    for (const root of ["handlers", "lib", "mcp", "scripts", "db"]) {
      expect(
        files.some((file) => file.startsWith(`apps/api/src/${root}/`)),
      ).toBe(true);
    }
  });

  test("no source states its own condition", () => {
    const refused = files.flatMap((file) =>
      refusedDecisionIdReads({ file, source: sourceOf(file) })
        .filter(({ line }) => guardEnforcesLine({ guard: GUARD, file, line }))
        .map(({ line, kind, text }) => `${file}:${line} (${kind}) ${text}`),
    );
    // A read by id takes its condition from
    // apps/api/src/lib/case-law/decision-id-read.ts, whose ids come from
    // resolveDecisionIds.
    expect(refused).toEqual([]);
  });

  test.each(Object.keys(DECISION_ROW_OWNERS))(
    "%s is one file, and still acts on the stored row itself",
    (owner) => {
      expect(files).toContain(owner);
      const reads = decisionIdReads({
        file: owner,
        source: sourceOf(owner),
      }).filter(({ rows }) => rows === "stored");
      expect(reads.length).toBeGreaterThan(0);
    },
  );

  test.each(PUBLISHED_ROW_ID_HOLDERS)(
    "%s still holds ids a published read returned",
    (file) => {
      expect(
        decisionIdReads({ file, source: sourceOf(file) }).map(
          ({ kind }) => kind,
        ),
      ).toContain(DECISION_ID_READ_KIND.ROW_ID_MINT);
    },
  );
});

describe("sampled reads", () => {
  // Real statements of the modules that own their rows, found one by one.
  test.each([
    {
      file: "apps/api/src/handlers/case-law/decision-removal.ts",
      kind: DECISION_ID_READ_KIND.COMPARISON,
      text: "eq(caseLawDecisions.id, decisionId)",
    },
    {
      file: "apps/api/src/handlers/case-law/publisher-removal.ts",
      kind: DECISION_ID_READ_KIND.COMPARISON,
      text: "inArray(caseLawDecisions.id, ids)",
    },
    {
      // Through a local name: `const decision = caseLawDecisions`.
      file: "apps/api/src/handlers/case-law/decisions/citation-stats.ts",
      kind: DECISION_ID_READ_KIND.COMPARISON,
      text: "eq(decision.id, decisionId)",
    },
    {
      file: "apps/api/src/handlers/case-law/provisions/citation-count-repair.ts",
      kind: DECISION_ID_READ_KIND.SQL,
      text: "FROM case_law_decisions WHERE id IN (",
    },
    {
      file: "apps/api/src/handlers/case-law/decision-body-restoration-read.ts",
      kind: DECISION_ID_READ_KIND.SQL,
      text: "FROM case_law_decisions WHERE id = ",
    },
    {
      file: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-existing.ts",
      kind: DECISION_ID_READ_KIND.RELATIONAL,
      text: "tx.query.caseLawDecisions",
    },
  ])("$kind in $file", ({ file, kind, text }) => {
    const found = decisionIdReads({ file, source: sourceOf(file) }).filter(
      (read) => read.kind === kind && read.text.includes(text),
    );
    expect(found.length).toBeGreaterThan(0);
  });

  test.each([HANDLER, LIB_HELPER])(
    "the same statement is refused in %s, which does not own the row",
    (planted) => {
      const source = sourceOf(ROW_OWNER);
      expect(refusedDecisionIdReads({ file: ROW_OWNER, source })).toEqual([]);
      expect(
        refusedDecisionIdReads({ file: planted, source }).length,
      ).toBeGreaterThan(0);
    },
  );
});

describe("each way past the conditions", () => {
  const { ASSERTED_ID, COMPARISON, EXPORTED_ALIAS, SQL } =
    DECISION_ID_READ_KIND;
  const published = "case_law_published_decisions";

  test("a helper in lib that a handler would call", () => {
    const helper =
      "export const read = (id) => tx.select().from(publishedCaseLawDecisions).where(eq(publishedCaseLawDecisions.id, id));";
    expect(kindsOf(helper, LIB_HELPER)).toEqual([COMPARISON]);
  });

  test("a module that acts on stored rows reading the published ones", () => {
    expect(kindsOf("eq(caseLawDecisions.id, id);", ROW_OWNER)).toEqual([]);
    expect(kindsOf("eq(publishedCaseLawDecisions.id, id);", ROW_OWNER)).toEqual(
      [COMPARISON],
    );
    expect(
      kindsOf(
        `db.execute("SELECT 1 FROM ${published} WHERE id = $1", [id]);`,
        ROW_OWNER,
      ),
    ).toEqual([SQL]);
  });

  test.each([
    ["a string", `"SELECT title FROM ${published} WHERE id = $1"`],
    [
      "a template outside sql",
      `\`SELECT title FROM ${published} WHERE id = '\${id}'\``,
    ],
    [
      "an id written out",
      `"SELECT 1 FROM ${published} WHERE id = '00000000-0000-4000-8000-000000000001'"`,
    ],
    [
      "strings put together",
      `"SELECT title FROM ${published} d " + "WHERE d.id = '" + id + "'"`,
    ],
    [
      "joined lines",
      `["SELECT title", "FROM ${published}", "WHERE id = ANY($1)"].join("\\n")`,
    ],
    [
      "String.raw",
      `String.raw\`SELECT title FROM ${published} WHERE id = \${id}\``,
    ],
  ])("SQL text: %s", (_, text) => {
    expect(kindsOf(`db.execute(${text});`)).toEqual([SQL]);
  });

  test.each([
    [
      "the whole statement",
      `sql.raw("SELECT title FROM ${published} WHERE id = '" + id + "'")`,
    ],
    [
      "the table's name",
      sqlTemplate(
        `SELECT title FROM #{sql.raw("${published}")} WHERE id = #{id}`,
      ),
    ],
    [
      "the table as an identifier",
      sqlTemplate(
        `SELECT title FROM #{sql.identifier("${published}")} WHERE id = #{id}`,
      ),
    ],
    [
      "the column",
      sqlTemplate(
        `SELECT title FROM ${published} d WHERE #{sql.raw("d.id")} = #{id}`,
      ),
    ],
  ])("sql.raw: %s", (_, text) => {
    expect(kindsOf(`${text};`)).toEqual([SQL]);
  });

  test("sql.raw held under a name of its own", () => {
    const read = sqlTemplate("SELECT title FROM #{table} WHERE id = #{id}");
    expect(kindsOf(`const table = sql.raw("${published}"); ${read};`)).toEqual([
      SQL,
    ]);
    expect(
      kindsOf(
        `const TABLE = "${published}"; const table = sql.raw(TABLE); ${read};`,
      ),
    ).toEqual([SQL]);
  });

  test.each([
    ["the alias", `SELECT 1 FROM ${published} AS "d" WHERE "d"."id" = #{id}`],
    ["the table", `SELECT 1 FROM "${published}" WHERE "id" = #{id}`],
    [
      "the schema, table and alias",
      `SELECT 1 FROM "public"."${published}" "d" WHERE "d"."id" = ANY(#{ids})`,
    ],
    [
      "an alias of the interpolated table",
      `SELECT 1 FROM #{publishedCaseLawDecisions} "Cited" WHERE "Cited"."id" = #{id}`,
    ],
  ])("quoted names: %s", (_, text) => {
    expect(kindsOf(`${sqlTemplate(text)};`)).toEqual([SQL]);
  });

  test("the ids as rows the decisions are joined to", () => {
    for (const rows of ["unnest(#{ids}::uuid[])", "(VALUES (#{id}::uuid))"]) {
      const text = `SELECT d.title FROM ${rows} AS wanted(id) JOIN ${published} d ON d.id = wanted.id`;
      expect(kindsOf(`${sqlTemplate(text)};`)).toEqual([SQL]);
    }
  });

  test.each([
    ["an assertion", "id as ResolvedDecisionId;"],
    ["an assertion through unknown", "id as unknown as ResolvedDecisionId;"],
    ["an assertion of a list", "ids as readonly ResolvedDecisionId[];"],
    ["an angle-bracket assertion", "<ResolvedDecisionId>id;"],
    [
      "an assertion of a type that holds one",
      "type Hop = { decisionId: ResolvedDecisionId }; ({ decisionId: id }) as Hop;",
    ],
    [
      "a type predicate",
      "const isResolved = (id: unknown): id is ResolvedDecisionId => true;",
    ],
    [
      "an assertion function",
      "function assertResolved(id: unknown): asserts id is ResolvedDecisionId {}",
    ],
  ])("calling an id resolved: %s", (_, body) => {
    const from = `from "@/api/lib/case-law/public-subject";`;
    for (const file of [HANDLER, LIB_HELPER, ROW_OWNER]) {
      expect(
        kindsOf(`import type { ResolvedDecisionId } ${from} ${body}`, file),
      ).toEqual([ASSERTED_ID]);
      expect(
        kindsOf(
          `import type { ResolvedDecisionId as Read } ${from} ${body.replaceAll("ResolvedDecisionId", "Read")}`,
          file,
        ),
      ).toEqual([ASSERTED_ID]);
    }
  });

  test("the table handed on under another name", () => {
    expect(
      kindsOf("export const shown = publishedCaseLawDecisions;", LIB_HELPER),
    ).toEqual([EXPORTED_ALIAS]);
    expect(
      kindsOf(
        `export const shown = alias(publishedCaseLawDecisions, "d");`,
        LIB_HELPER,
      ),
    ).toEqual([EXPORTED_ALIAS]);
  });

  test("a column's name bound to a value elsewhere in the file", () => {
    expect(
      kindsOf(`
const cited = caseLawCitations;
const read = (cited) => eq(publishedCaseLawDecisions.id, cited.decisionId);
`),
    ).toEqual([COMPARISON]);
  });
});

describe("what is refused", () => {
  const { COMPARISON, SQL, RELATIONAL, WRAPPED_VALUE, ROW_ID_MINT } =
    DECISION_ID_READ_KIND;

  test.each([
    ["one id", "eq(publishedCaseLawDecisions.id, decisionId)"],
    ["the operands swapped", "eq(decisionId, publishedCaseLawDecisions.id)"],
    ["a list", "inArray(caseLawDecisions.id, [...ids])"],
    ["the view of every live row", "eq(unredactedCaseLawDecisions.id, id)"],
    [
      "inside a join",
      "tx.select().from(a).leftJoin(publishedCaseLawDecisions, and(eq(publishedCaseLawDecisions.id, a.targetDecisionId), open))",
    ],
    ["a computed key", `eq(publishedCaseLawDecisions["id"], id)`],
    [
      "an alias",
      `const cited = alias(publishedCaseLawDecisions, "cited"); eq(cited.id, id);`,
    ],
    [
      "an alias in place",
      `eq(alias(publishedCaseLawDecisions, "cited").id, id);`,
    ],
    [
      "a local name",
      "const decision = publishedCaseLawDecisions; eq(decision.id, id);",
    ],
    [
      "a local name declared below its use",
      "const read = () => eq(row.id, id); const row = held; const held = caseLawDecisions;",
    ],
    [
      "a parameter",
      "const of = (decisions: typeof caseLawDecisions) => eq(decisions.id, id);",
    ],
    [
      "a SQL alias",
      `const row = alias(publishedCaseLawDecisions, "d"); inArray(sql\`d.id\`, ids);`,
    ],
  ])("a comparison: %s", (_, body) => {
    expect(kindsOf(body)).toEqual([COMPARISON]);
  });

  test("renamed imports", () => {
    expect(
      refusedDecisionIdReads({
        file: HANDLER,
        source: `
import { eq as is } from "drizzle-orm";
import { publishedCaseLawDecisions as decisions } from "@/api/db/schema";
import * as schema from "@/api/db/schema";
is(decisions.id, id);
is(schema.caseLawDecisions.id, id);
`,
      }).map(({ kind, line }) => ({ kind, line })),
    ).toEqual([
      { kind: COMPARISON, line: 5 },
      { kind: COMPARISON, line: 6 },
    ]);
  });

  test.each([
    ["a column", ["#{publishedCaseLawDecisions.id} = #{id}::uuid"]],
    ["a cast column", ["#{caseLawDecisions.id}::text = #{id}"]],
    ["a swapped column", ["#{id}::uuid = #{caseLawDecisions.id}"]],
    ["a list", ["#{caseLawDecisions.id} IN (#{sql.join(ids)})"]],
    ["an array", ["#{caseLawDecisions.id} = ANY(ARRAY[#{ids}])"]],
    [
      "a row's field, which is no column",
      ["#{caseLawDecisions.id} = #{row.decisionId}"],
    ],
    [
      "raw text",
      ["SELECT title FROM case_law_published_decisions WHERE id = #{id}"],
    ],
    [
      "an aliased raw table",
      ["SELECT d.title FROM case_law_decisions AS d WHERE d.id = #{id}"],
    ],
    [
      "an aliased interpolated table",
      ["SELECT d.title FROM #{caseLawDecisions} d WHERE d.id IN (#{ids})"],
    ],
    [
      "a fragment apart from the table it names",
      ["FROM case_law_decisions d", "d.id = #{id}"],
    ],
  ])("a SQL template: %s", (_, templates) => {
    expect(kindsOf(templates.map(sqlTemplate).join(";\n"))).toEqual([SQL]);
  });

  test("the relational reader, an id wrapped for a column's condition, and a row id from elsewhere", () => {
    expect(
      kindsOf("tx.query.caseLawDecisions.findFirst({ where: { id } });"),
    ).toEqual([RELATIONAL]);
    const wrapped = sqlTemplate("#{id}::uuid");
    expect(kindsOf(`publishedDecisionAt(${wrapped});`)).toEqual([
      WRAPPED_VALUE,
    ]);
    expect(kindsOf(`absorbedRowLookup(tx, ${wrapped});`)).toEqual([
      WRAPPED_VALUE,
    ]);
    expect(kindsOf("publishedDecisionWithin(sql.param(ids));")).toEqual([
      WRAPPED_VALUE,
    ]);
    const mint = "publishedDecisionAmong(publishedRowIds(ids));";
    expect(kindsOf(mint)).toEqual([ROW_ID_MINT]);
    expect(kindsOf(mint, PUBLISHED_ROW_ID_HOLDERS[0])).toEqual([]);
    expect(kindsOf("const { id } = publishedCaseLawDecisions;")).toEqual([
      DECISION_ID_READ_KIND.DESTRUCTURED,
    ]);
  });
});

test("what a read may state: the resolved conditions, its own order and correlated columns", () => {
  expect(
    kindsOf(`
const sibling = alias(publishedCaseLawDecisions, "sibling");
publishedDecisionIs(resolvedId);
publishedDecisionAt(caseLawCitations.citedDecisionId);
publishedDecisionWithin(ranked);
desc(publishedCaseLawDecisions.id);
eq(publishedCaseLawDecisions.sourceId, sourceId);
eq(publishedCaseLawDecisions.id, caseLawCitations.citedDecisionId);
eq(citing ? caseLawCitations.citingDecisionId : caseLawCitations.citedDecisionId, publishedCaseLawDecisions.id);
"a row of case_law_published_decisions, read by id";
sql\`\${decisionAlias}.id = \${lookupAlias}.id\`;
eq(caseLawCitations.citingDecisionId, decisionId);
eq(row.id, id);
sql\`\${caseLawCitations.citedDecisionId} = \${publishedCaseLawDecisions.id}\`;
sql\`identifier.decision_id = \${publishedCaseLawDecisions.id}\`;
sql\`\${sibling.id} <> \${publishedCaseLawDecisions.id}\`;
sql\`SELECT d.id FROM case_law_published_decisions d WHERE d.court = \${court}\`;
sql\`SELECT name FROM contacts WHERE id = \${id}\`;
`),
  ).toEqual([]);
});
