import { expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import { parseSource, walk } from "@stll/scripts/src/syntax-tree";

import { declaredPolicies } from "@/api/tests/helpers/declared-policies";

// Render the policy builders before scanning so interpolated expressions and
// nested checks are inspected in the scope where PostgreSQL resolves them.
const KEYWORDS = new Set(
  "select from where inner left right outer cross join on as and or not in exists is distinct null true false case when then else end any array".split(
    " ",
  ),
);
const TOKEN =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_]\w*|::|[^\s]/giu;

// A relation can have a schema prefix and an implicit alias. Function
// arguments still belong to the expression, even inside FROM unnest(...).
const relationNames = (tokens: readonly string[]) => {
  const names = new Set<number>();
  for (const [index, token] of tokens.entries()) {
    if (
      !/^(?:from|join)$/iu.test(token) ||
      tokens[index - 1]?.toLowerCase() === "distinct"
    ) {
      continue;
    }
    const relation = tokens[index + 2] === "." ? index + 3 : index + 1;
    names.add(relation);
    if (tokens[relation + 1] !== "(") {
      names.add(relation + 1);
    }
  }
  return names;
};

const unqualifiedColumns = (expression: string) => {
  const tokens = (expression.match(TOKEN) ?? []).filter(
    (token) => !token.startsWith("--") && !token.startsWith("/*"),
  );
  const names = relationNames(tokens);
  const bare = new Set<string>();
  let depth = 0;
  let scope = 0;
  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1]?.toLowerCase();
    const next = tokens[index + 1];
    if (token === "(") {
      depth++;
      if (
        !scope &&
        (previous === "in" || previous === "exists") &&
        next?.toLowerCase() === "select"
      ) {
        scope = depth;
      }
    } else if (token === ")") {
      if (scope === depth) {
        scope = 0;
      }
      depth--;
    } else if (
      scope &&
      /^[a-z_"]/iu.test(token) &&
      !KEYWORDS.has(token.toLowerCase()) &&
      previous !== "." &&
      next !== "." &&
      next !== "(" &&
      previous !== "::" &&
      previous !== "as" &&
      !names.has(index) &&
      !(previous === "(" && tokens[index - 3]?.toLowerCase() === "as")
    ) {
      bare.add(token);
    }
  }
  return [...bare];
};

test("subqueries qualify projections and predicates including nested correlations", () => {
  expect(
    unqualifiedColumns(`id IN (SELECT id FROM allowed a WHERE a.key = "key"
    AND EXISTS (SELECT 1 FROM details d WHERE d.id = coalesce(parent_id, a.id)))`),
  ).toEqual(["id", '"key"', "parent_id"]);
  expect(
    unqualifiedColumns(
      "EXISTS (SELECT 1 FROM allowed a WHERE a.id = rows.id AND a.name = 'id')",
    ),
  ).toEqual([]);
});

// Also check literal SQL in builders that no table has registered yet.
// Interpolations are checked separately in the fully rendered policies.
test("SQL templates in rls.ts qualify subquery references", async () => {
  const source = await Bun.file(new URL("rls.ts", import.meta.url)).text();
  const violations = new Set<string>();
  walk(parseSource("rls.ts", source).program, (node) => {
    if (
      node.type !== "TaggedTemplateExpression" ||
      node.tag.type !== "Identifier" ||
      node.tag.name !== "sql"
    ) {
      return;
    }
    const expression = node.quasi.quasis
      .map(({ value }) => value.cooked ?? value.raw)
      .join("0");
    for (const column of unqualifiedColumns(expression)) {
      violations.add(`rls.ts offset ${node.start}: ${column}`);
    }
  });
  expect([...violations]).toEqual([]);
});

// Frozen migrated `caseWithoutAlias` wording matched verbatim by
// entity-feature-gate-metadata.ts on legal_list_verification_read_receipts.
const FROZEN_UNALIASED_WORKSPACE_SUBQUERY =
  /\(\s*SELECT\s+authorized_workspace_id\s+FROM\s+public\.stella_authorized_workspaces\s*\)/giu;

test("RLS subqueries qualify every column reference", () => {
  const dialect = new PgDialect();
  const violations = new Set<string>();
  for (const { table, policy, using, withCheck } of declaredPolicies()) {
    for (const clause of [using, withCheck]) {
      if (clause) {
        const rendered = dialect
          .sqlToQuery(clause)
          .sql.replace(
            FROZEN_UNALIASED_WORKSPACE_SUBQUERY,
            "(SELECT aw.authorized_workspace_id FROM public.stella_authorized_workspaces aw)",
          );
        const columns = unqualifiedColumns(rendered);
        if (columns.length) {
          violations.add(`${table}.${policy}: ${columns.join(", ")}`);
        }
      }
    }
  }
  expect([...violations]).toEqual([]);
});
