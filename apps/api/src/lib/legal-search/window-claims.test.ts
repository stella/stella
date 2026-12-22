import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * A version's dates alone never make it "in force": its stored status must be
 * one the window answers (`inForceOn`, `inForceToday`, `versionStandingOn`).
 * The date-only predicates select which wording applies to a date; only the
 * reads below may call them, each for the reason given. Any other module that
 * tests a window against a day, through those predicates or by hand, fails
 * here and has to go through the status-aware rule instead.
 */
const DATE_ONLY_SELECTORS: Record<string, string> = {
  "src/lib/legal-search/legislation-validity-window.ts":
    "owns the predicates and the status-aware rule built on them",
  "src/handlers/legislation/by-eli.ts":
    "point-in-time read: serves the wording on record for a date, labelled with its status",
  "src/lib/legal-search/statute-expression-batch.ts":
    "point-in-time read of cited acts: the wording a citation was read against",
  "src/lib/library/corpus-act-links.ts":
    "chooses the version a book's citation opens, by the day it was read for",
  "src/lib/legal-search/legislation-works-at-date.ts":
    "batch twin of the point-in-time read",
  "src/handlers/legislation/work-key.ts":
    "chooses the version a bare link opens, shown with its status",
  "src/handlers/legislation/list.ts":
    "lists a covered window whose status is a publisher statement as unknown, never ended",
  "src/lib/legal-search/legal-answer-basis.ts":
    "labels a wording dated or unchecked, never in force",
};

const DATE_ONLY_CALL =
  /\b(?:windowAppliesOn|windowAppliesToday|statedWindowCovers|stillOpenOn)\s*\(/u;

const HAND_WRITTEN_WINDOW = [
  /version_valid_to\s+IS\s+NULL\s+OR/iu,
  /versionValidTo\}\s+IS\s+NULL\s+OR/u,
  /versionValidTo\s*===\s*null\s*\|\|/u,
];

const testsDateAlone = (source: string): boolean =>
  DATE_ONLY_CALL.test(source) ||
  HAND_WRITTEN_WINDOW.some((pattern) => pattern.test(source));

const apiRoot = path.resolve(import.meta.dir, "../../..");
const sources = [
  ...new Bun.Glob("src/**/*.ts").scanSync({ cwd: apiRoot, onlyFiles: true }),
]
  .filter((file) => !file.endsWith(".test.ts") && !file.includes("/tests/"))
  .map((file) => ({
    file,
    source: readFileSync(path.join(apiRoot, file), "utf-8"),
  }));

test("only the wording selectors test a version's window against a day by its dates alone", () => {
  const offenders = sources
    .filter(
      ({ file, source }) =>
        !(file in DATE_ONLY_SELECTORS) && testsDateAlone(source),
    )
    .map(({ file }) => file);
  expect(offenders).toEqual([]);
});

test("every listed selector still selects by dates, so the list cannot go stale", () => {
  const listed = Object.keys(DATE_ONLY_SELECTORS);
  const selecting = sources
    .filter(
      ({ file, source }) => listed.includes(file) && testsDateAlone(source),
    )
    .map(({ file }) => file);
  expect(selecting.toSorted()).toEqual(listed.toSorted());
});

test("the census catches a new module claiming in force from dates", () => {
  const source = readFileSync(
    path.join(apiRoot, "src/handlers/legislation/shelf.ts"),
    "utf-8",
  );
  expect(testsDateAlone(source)).toBe(false);
  expect(testsDateAlone(`${source}\nwindowAppliesToday(documentRef);`)).toBe(
    true,
  );
  expect(
    testsDateAlone(
      `${source}\nsql\`d.version_valid_to IS NULL OR d.version_valid_to > \${day}\`;`,
    ),
  ).toBe(true);
  expect(
    testsDateAlone(
      `${source}\nconst open = row.versionValidTo === null || row.versionValidTo > day;`,
    ),
  ).toBe(true);
});
