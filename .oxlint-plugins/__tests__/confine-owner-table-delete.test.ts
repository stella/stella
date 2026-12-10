import { describe, expect, test } from "bun:test";

import { OWNERSHIP } from "../../scripts/ownership.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

/** A template interpolation in the linted source, spelled outside one here. */
const slot = (expression: string) => ["$", "{", expression, "}"].join("");

describe.serial("case-law decision removal ownership", () => {
  const entries = OWNERSHIP.filter(({ id }) =>
    ["case-law-decision-removal", "case-law-decision-removal-sql"].includes(id),
  );
  const writerPath = "apps/api/src/lib/case-law/example.ts";
  const lint = async (statements: readonly string[], sourcePath = writerPath) =>
    await lintSingleRule(
      "confine-owner",
      [
        'import { caseLawDecisions as decisions, caseLawSources } from "@/api/db/schema";',
        'import { alias } from "drizzle-orm";',
        ...statements,
        "",
      ].join("\n"),
      { ruleOptions: { entries }, sourcePath, cwd: "scratch" },
    );

  test("declares both spellings with one owner", () => {
    expect(
      entries.map(({ enforcement }) => enforcement.kind).toSorted(),
    ).toEqual(["literal-pattern", "table-delete"]);
    expect(entries.map(({ owner }) => owner)).toEqual([
      ["apps/api/src/handlers/case-law/decision-removal.ts"],
      ["apps/api/src/handlers/case-law/decision-removal.ts"],
    ]);
  });

  test("rejects deletes of decision rows outside the owner", async () => {
    expect(
      await lint([
        "await tx.delete(decisions).where(condition);",
        "const table = decisions; await db.delete(table);",
        "await tx.delete(alias(decisions, 'd'));",
        "await tx.execute(sql`DELETE FROM case_law_decisions WHERE id = $1`);",
        'await tx.execute(sql`delete from public."case_law_decisions" where true`);',
        "await tx.execute(sql`DELETE\n  FROM case_law_decisions`);",
        'await tx["delete"](decisions);',
        `await tx.execute(sql\`DELETE FROM ${slot("decisions")} WHERE id = ${slot("id")}\`);`,
        `await tx.execute(sql\`truncate table only ${slot("decisions")}\`);`,
        "await tx.execute(sql`DELETE FROM ONLY case_law_decisions`);",
        "await tx.execute(sql`TRUNCATE case_law_decisions`);",
        'await tx.execute(sql`TRUNCATE TABLE "PUBLIC".case_law_decisions`);',
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, ${slot("decisions")}\`);`,
        "await tx.execute(sql`TRUNCATE case_law_sources, case_law_decisions`);",
        "await tx.execute(sql`DELETE FROM CASE_LAW_DECISIONS`);",
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, ONLY ${slot("decisions")}\`);`,
        `await tx.execute(sql\`TRUNCATE ONLY a, "public".b,  ${slot("decisions")}\`);`,
      ]),
      // Line 9 continues the multi-line statement reported at 8.
    ).toEqual([3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  });

  test("reads a template as its tag receives it", async () => {
    expect(
      await lint([
        // An escaped newline, which the tag receives as a newline.
        `await tx.execute(sql\`DELETE FROM\\n${slot("decisions")}\`);`,
        "await tx.execute(sql`DELETE FROM\\tcase_law_decisions`);",
        // The table after an interpolated one, and before one.
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, case_law_decisions\`);`,
        `await tx.execute(sql\`TRUNCATE case_law_decisions, ${slot("caseLawSources")}\`);`,
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, public . case_law_decisions WHERE ${slot("id")}\`);`,
        // A qualified name that spaces its dot.
        "await tx.execute(sql`DELETE FROM public . case_law_decisions`);",
        'await tx.execute(sql`DELETE FROM "public" .case_law_decisions`);',
        "await tx.execute(sql`TRUNCATE a . b, case_law_decisions`);",
        "await tx.execute(sql`TRUNCATE db.public.other, case_law_decisions`);",
      ]),
    ).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(
      await lint([
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, case_law_decisions_archive\`);`,
        `await tx.execute(sql\`DELETE FROM ${slot("caseLawSources")} WHERE id IN (SELECT id FROM case_law_decisions)\`);`,
        "await tx.execute(sql`DELETE FROM public . case_law_decisions_archive`);",
      ]),
    ).toEqual([]);
  });

  test("allows other tables, other calls and the owner", async () => {
    expect(
      await lint([
        "await tx.delete(caseLawSources).where(condition);",
        "await tx.update(decisions).set({ redactedAt: now });",
        "cache.delete(key);",
        "await tx.execute(sql`DELETE FROM case_law_decisions_archive`);",
        "await tx.execute(sql`DELETE FROM case_law_decision_identifiers`);",
        `await tx.execute(sql\`DELETE FROM ${slot("caseLawSources")} WHERE ${slot("decisions.id")} = $1\`);`,
        `await tx.execute(sql\`SELECT ${slot("decisions.id")} FROM ${slot("decisions")}\`);`,
        "await tx.execute(sql`TRUNCATE case_law_decisions_archive`);",
        `await tx.execute(sql\`TRUNCATE ${slot("caseLawSources")}, case_law_sitemap_touches\`);`,
        'await tx.execute(sql`DELETE FROM "case_law_decisions_v2"`);',
        `await tx.execute(sql\`SELECT foo_truncate, ${slot("decisions.id")}\`);`,
        `await tx.execute(sql\`SELECT truncated, ${slot("decisions.id")}\`);`,
        `await tx.execute(sql\`SELECT truncate, ${slot("decisions.id")}\`);`,
        `await tx.execute(sql\`TRUNCATE a; SELECT b, ${slot("decisions.id")}\`);`,
      ]),
    ).toEqual([]);
    expect(
      await lint(
        [
          "await tx.delete(decisions).where(condition);",
          "await tx.execute(sql`DELETE FROM case_law_decisions`);",
        ],
        "apps/api/src/handlers/case-law/decision-removal.ts",
      ),
    ).toEqual([]);
  });
});
