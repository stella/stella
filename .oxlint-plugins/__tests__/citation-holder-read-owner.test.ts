import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "citation-holder-read-owner";
const CITATION_MODULE = "apps/api/src/lib/case-law/citation-example.ts";

test("candidate holder reads require the owner on their own alias", async () => {
  const fixture = readFileSync(
    new URL(`../__fixtures__/${RULE}.fixture.ts`, import.meta.url),
    "utf-8",
  );
  const expected = fixture
    .split("\n")
    .flatMap((line, index) =>
      line.includes(`oxlint-disable-next-line ${RULE}/`) ? [index + 2] : [],
    );
  expect(expected).toHaveLength(10);
  const source = fixture.replaceAll(/^.*oxlint-disable-next-line.*$/gmu, "");
  expect(
    await lintSingleRule(RULE, source, { sourcePath: CITATION_MODULE }),
  ).toEqual(expected);
});

test("the owner module applies its own predicate without importing it", async () => {
  const source = [
    'import { sql } from "drizzle-orm";',
    'import { caseLawDecisions } from "@/api/db/schema";',
    `const resolvableHolderSql = (holder) => sql\`\${holder}.redacted_at IS NULL\`;`,
    `export const owned = (holder) => sql\`SELECT 1 FROM \${caseLawDecisions} \${holder} WHERE \${resolvableHolderSql(holder)}\`;`,
  ].join("\n");
  expect(
    await lintSingleRule(RULE, source, {
      sourcePath: "apps/api/src/lib/case-law/citation-resolution.ts",
    }),
  ).toEqual([]);
  // The same local name elsewhere is not the owner.
  expect(
    await lintSingleRule(RULE, source, { sourcePath: CITATION_MODULE }),
  ).toEqual([4]);
});

test("a role alias is read only as a whole name, never a prefix", async () => {
  const source = [
    'import { sql } from "drizzle-orm";',
    'import { caseLawDecisions } from "@/api/db/schema";',
    `export const prefixed = sql\`SELECT 1 FROM \${caseLawDecisions} citing_holder\`;`,
    `export const keyword = sql\`SELECT 1 FROM \${caseLawDecisions} WHERE true\`;`,
    `export const citing = sql\`SELECT 1 FROM \${caseLawDecisions} citing WHERE citing.id = c.citing_decision_id\`;`,
    `export const reversed = sql\`SELECT 1 FROM \${caseLawDecisions} citing WHERE c.citing_decision_id = citing.id\`;`,
  ].join("\n");
  // A binding is read in its stated form only; any other is refused.
  expect(
    await lintSingleRule(RULE, source, { sourcePath: CITATION_MODULE }),
  ).toEqual([3, 4, 6]);
});

test("test files are out of scope", async () => {
  const source = [
    'import { sql } from "drizzle-orm";',
    'import { caseLawDecisions } from "@/api/db/schema";',
    `export const read = sql\`SELECT 1 FROM \${caseLawDecisions} cited\`;`,
  ].join("\n");
  expect(
    await lintSingleRule(RULE, source, {
      sourcePath: "apps/api/src/lib/case-law/citation-example.db.test.ts",
    }),
  ).toEqual([]);
});
