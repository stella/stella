import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

const RULE = "public-law-document-window";
const ROUTE = "apps/web/src/routes/law/-statute-detail.logic.ts";
const READS = "@/features/statutes/queries/statutes";

const lintRoute = async (source: string) =>
  await lintSingleRule(RULE, source, { sourcePath: ROUTE, cwd: "scratch" });

test("reports a whole-act read at each binding a route can take it by", async () => {
  expect(
    await lintRoute(
      [
        `import { statuteOptions } from "${READS}";`,
        `import { statuteOptions as whole } from "${READS}";`,
        `import { publicStatuteOptions, statuteOptions as again } from "${READS}";`,
        `export { statuteOptions } from "${READS}";`,
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("reports the reads module taken whole, statically or at run time", async () => {
  expect(
    await lintRoute(
      [
        `import * as reads from "${READS}";`,
        `export * from "${READS}";`,
        `const later = await import("${READS}");`,
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("resolves a relative specifier to the same module", async () => {
  expect(
    await lintRoute(
      'import { statuteOptions } from "../../features/statutes/queries/statutes";',
    ),
  ).toEqual([1]);
});

test("reports a raw API client import and an unreadable dynamic import", async () => {
  expect(
    await lintRoute(
      [
        'import { api } from "@/lib/api";',
        "const name = String(Date.now());",
        "const loaded = await import(name);",
      ].join("\n"),
    ),
  ).toEqual([1, 3]);
});

test("allows the page reads, type imports and other modules", async () => {
  expect(
    await lintRoute(
      [
        `import { publicStatuteOptions, statuteBySlugOptions } from "${READS}";`,
        `import type { PublicStatute } from "${READS}";`,
        `import { type statuteOptions } from "${READS}";`,
        'import { useStatuteDocument } from "@/features/statutes/statute-document";',
        'const lazy = await import("@/features/statutes/statute-landing");',
      ].join("\n"),
    ),
  ).toEqual([]);
});

const DECISION_READS = "@/features/case-law/queries/decisions";

test("reports a whole-decision read at each binding a route can take it by", async () => {
  expect(
    await lintRoute(
      [
        `import { decisionOptions } from "${DECISION_READS}";`,
        `import { decisionBySlugOptions as whole } from "${DECISION_READS}";`,
        `import { decisionPageOptions, decisionOptions as again } from "${DECISION_READS}";`,
        `export { decisionBySlugOptions } from "${DECISION_READS}";`,
        'import { decisionOptions as relative } from "../../features/case-law/queries/decisions";',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5]);
});

test("reports the decision reads module taken whole", async () => {
  expect(
    await lintRoute(
      [
        `import * as reads from "${DECISION_READS}";`,
        `export * from "${DECISION_READS}";`,
        `const later = await import("${DECISION_READS}");`,
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("allows the decision page read and the module's other reads", async () => {
  expect(
    await lintRoute(
      [
        `import { caseLawDecisionKeys, decisionPageOptions, latestDecisionsOptions } from "${DECISION_READS}";`,
        `import type { DecisionPageSource, decisionOptions } from "${DECISION_READS}";`,
        'import { useDecisionDocument } from "@/features/case-law/decision-document";',
      ].join("\n"),
    ),
  ).toEqual([]);
});
