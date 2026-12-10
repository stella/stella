import { describe, expect, test } from "bun:test";

import { directedLines, isDirected } from "../no-unmigrated-test-grant.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (
  source: string,
  sourcePath = "apps/api/src/lib/example.db.test.ts",
) =>
  await lintSingleRule("no-unmigrated-test-grant", source, {
    sourcePath,
    cwd: "scratch",
  });

const DATABASE =
  "declare const db: { execute: (query: string) => Promise<unknown> };";

/** A test source that runs the statement, interpolations included. */
const executing = (statement: string) =>
  `${DATABASE}\nawait db.execute(\`${statement}\`);`;

describe.serial("grants a test runs for production roles", () => {
  test("reports what the census does not hold", async () => {
    const cases = [
      // The sampled helper's shape, past what the migration grants.
      executing(
        "GRANT INSERT (total) ON public.case_law_calendar_counts TO stella_public_law_reader",
      ),
      executing(
        "CREATE POLICY public_law_reader_writes ON case_law_calendar_counts FOR INSERT TO stella_public_law_reader WITH CHECK (true)",
      ),
      executing("GRANT SELECT ON TABLE desktop_device_proof_replays TO stella"),
      executing("GRANT ALL ON member TO stella"),
      executing(
        "GRANT SELECT ON ALL TABLES IN SCHEMA public TO stella_ingestion",
      ),
      executing("GRANT CREATE ON DATABASE stella TO stella_public_law_reader"),
      executing('GRANT SELECT ON "user" TO stella'),
      // A comment ends; what follows it runs.
      executing(
        "/* setup */ GRANT SELECT ON desktop_device_proof_replays TO stella",
      ),
      // PUBLIC is every role.
      executing("GRANT SELECT ON desktop_device_proof_replays TO PUBLIC"),
      // A dollar-quoted block named like the statement it wraps.
      executing(
        "DO $grant$ BEGIN GRANT SELECT ON desktop_device_proof_replays TO stella; END $grant$",
      ),
      // No TO clause is PUBLIC, whatever words the predicate holds.
      executing(
        "CREATE POLICY probe ON member FOR SELECT USING (note = 'go to market')",
      ),
    ];
    const results = await Promise.all(cases.map(async (body) => lint(body)));
    expect(results.map((lines) => lines.length > 0)).toEqual(
      cases.map(() => true),
    );
  });

  test("reports an object named at run time", async () => {
    expect(
      await lint(
        [
          DATABASE,
          "declare const relation: string;",
          String.raw`await db.execute(${"`"}GRANT SELECT ON ${"$"}{relation} TO stella${"`"});`,
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("reports a role named at run time", async () => {
    const results = await Promise.all(
      [
        String.raw`await db.execute(${"`"}GRANT SELECT ON desktop_device_proof_replays TO ${"$"}{role}${"`"});`,
        String.raw`await db.execute(${"`"}CREATE POLICY p ON member FOR SELECT TO "${"$"}{role}" USING (true)${"`"});`,
        String.raw`await db.execute(${"`"}GRANT SELECT ON member TO stella_${"$"}{role}${"`"});`,
        // A created role exempts only itself, not the production role beside it.
        String.raw`await db.execute(${"`"}CREATE ROLE "${"$"}{role}"; CREATE POLICY p ON member FOR SELECT TO "${"$"}{role}", stella USING (true)${"`"});`,
      ].map(
        async (line) =>
          await lint(
            [DATABASE, "declare const role: string;", line].join("\n"),
          ),
      ),
    );
    expect(results).toEqual([[3], [3], [3], [3]]);
  });

  test("reports a statement run through a variable or a join", async () => {
    const results = await Promise.all([
      lint(
        [
          "declare const client: { unsafe: (query: string) => Promise<unknown> };",
          'const statement = "GRANT SELECT ON desktop_device_proof_replays TO stella";',
          "await client.unsafe(statement);",
        ].join("\n"),
      ),
      lint(
        [
          "declare const pglite: { exec: (query: string) => Promise<unknown> };",
          'await pglite.exec(["GRANT SELECT ON desktop_device_proof_replays TO stella"].join(";\\n"));',
        ].join("\n"),
      ),
    ]);
    expect(results).toEqual([[2], [2]]);
  });

  test("reports a tagged statement held for later", async () => {
    expect(
      await lint(
        'import { sql } from "drizzle-orm";\nexport const grants = sql`GRANT INSERT (total) ON case_law_calendar_counts TO stella_public_law_reader`;',
      ),
    ).toEqual([2]);
  });

  test("accepts what the census holds, test objects and data", async () => {
    const results = await Promise.all([
      lint(
        executing(
          "GRANT SELECT ON case_law_citation_doctrine_reviews TO stella_ingestion",
        ),
      ),
      // An isolated schema stands in for public.
      lint(
        [
          DATABASE,
          "declare const schema: string;",
          String.raw`await db.execute(${"`"}GRANT USAGE ON SCHEMA ${"$"}{schema} TO stella${"`"});`,
        ].join("\n"),
      ),
      lint(
        executing(
          "CREATE TABLE fixture_rows (id int); GRANT SELECT ON fixture_rows TO stella",
        ),
      ),
      lint(executing("CREATE ROLE stella; GRANT SELECT ON member TO stella")),
      lint(executing("GRANT SELECT ON member TO census_probe")),
      lint(executing('GRANT SELECT ON pg_temp."user" TO stella')),
      lint(
        executing(
          "CREATE POLICY probe ON entities AS RESTRICTIVE FOR SELECT TO stella USING (false)",
        ),
      ),
      lint(
        [
          'const table = "fixture_rows";',
          DATABASE,
          String.raw`await db.execute(${"`"}CREATE TABLE ${"$"}{table} (id int); GRANT SELECT ON ${"$"}{table} TO stella${"`"});`,
        ].join("\n"),
      ),
      lint(
        [
          "declare const db: { exec: (query: string) => Promise<unknown> };",
          'for (const table of ["contacts", "invoice_lines"]) {',
          String.raw`  await db.exec(${"`"}CREATE TABLE ${"$"}{table} (id text); CREATE POLICY ${"$"}{table}_organization ON ${"$"}{table} USING (true)${"`"});`,
          "}",
        ].join("\n"),
      ),
      lint(
        'export const cases = ["GRANT SELECT ON TABLE case_law_decisions TO stella_public_law_reader"];',
      ),
      lint(
        "export const fixture = String.raw`GRANT SELECT ON member TO stella`;",
      ),
      // A role the test creates under a run-time name.
      lint(
        [
          DATABASE,
          "declare const role: string;",
          String.raw`await db.execute(${"`"}CREATE ROLE "${"$"}{role}"; GRANT SELECT ON member TO "${"$"}{role}"${"`"});`,
        ].join("\n"),
      ),
      // Commented-out statements do not run.
      lint(
        executing(
          "/* GRANT SELECT ON member TO stella; */ SELECT 1; -- GRANT ALL ON member TO stella",
        ),
      ),
      // An unclosed comment hides only what follows it.
      lint(executing("SELECT 1; /* GRANT SELECT ON member TO stella")),
      // Quotes and brackets in an interpolation are not SQL.
      lint(
        [
          DATABASE,
          "declare const row: Record<string, string>;",
          String.raw`await db.execute(${"`"}CREATE ROLE ${"$"}{row["name"]}; GRANT SELECT (id, total) ON member TO ${"$"}{row["name"]}${"`"});`,
        ].join("\n"),
      ),
      // A table the test creates through a variable it runs.
      lint(
        [
          DATABASE,
          'const statement = "CREATE TABLE member (id text); GRANT SELECT ON member TO stella";',
          "await db.execute(statement);",
        ].join("\n"),
      ),
    ]);
    expect(results.map((lines) => lines.length)).toEqual(
      Array.from({ length: 16 }, () => 0),
    );
  });

  test("a created name is only what runs creates", async () => {
    expect(
      await lint(
        [
          'export const parserCase = "CREATE ROLE stella";',
          executing("GRANT SELECT ON desktop_device_proof_replays TO stella"),
        ].join("\n"),
      ),
    ).toEqual([3]);
  });

  test("the lines this rule's directives silence stay reported", () => {
    const RULE = "no-unmigrated-test-grant/no-unmigrated-test-grant";
    const text = [
      `// oxlint-disable-next-line ${RULE} -- probe`,
      "grant();",
      "// oxlint-disable-next-line other/rule -- unrelated",
      "grant();",
      `grant(); // oxlint-disable-line other/rule, ${RULE}`,
      "grant();",
      `/* oxlint-disable ${RULE} -- replay block */`,
      "grant();",
      `/* oxlint-enable ${RULE} */`,
      "grant();",
      // oxlint honours a block disable only in a block comment.
      `// oxlint-disable ${RULE}`,
      "grant();",
    ].join("\n");
    const comments = [...text.matchAll(/\/\/([^\n]*)|\/\*(.*?)\*\//gu)].map(
      (match) => ({
        type: match[1] === undefined ? "Block" : "Line",
        value: match[1] ?? match[2],
        range: [match.index, match.index + match[0].length],
      }),
    );
    const lineOf = (index: number) => ({
      line: text.slice(0, index).split("\n").length,
    });
    const directed = directedLines({
      getAllComments: () => comments,
      getLocFromIndex: lineOf,
    });
    const lines = Array.from({ length: 12 }, (_, index) => index + 1);
    expect(lines.filter((line) => isDirected(directed, line))).toEqual([
      2, 5, 7, 8, 9,
    ]);
  });

  test("leaves production modules alone", async () => {
    expect(
      await lint(
        executing("GRANT SELECT ON desktop_device_proof_replays TO stella"),
        "apps/api/src/lib/example.ts",
      ),
    ).toEqual([]);
  });
});
