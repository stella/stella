import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// Whether a search page ended, stopped or continues is decided in one place
// per side of the wire. A reader that compares an outcome's `type` or a
// page's reach itself decides it again and can drift from the owner, so
// every other reader asks an owner. The few files that read an outcome's
// kind for another reason are listed below with why.

const ROOT = path.resolve(import.meta.dir, "..");

/**
 * Every file that may read an outcome's kind or a page's reach itself, with
 * how many such reads it holds and why. A new read in one of these files
 * changes its count and has to say why here.
 */
const PERMITTED_READERS = {
  "packages/api-contract/src/search.ts": {
    reads: 5,
    why: "owner: searchPageEnd and toolPageEnd, plus the outcome and phase folds they read",
  },
  "apps/api/src/lib/legal-search/merged-search-part.ts": {
    reads: 3,
    why: "owner: answeredPageOutcome folds a page's reach into the outcome the agent tools answer",
  },
  "packages/cli/src/page-end.ts": {
    reads: 2,
    why: "the published CLI cannot import the private contract; scripts/cli-page-end.test.ts binds it to searchPageEnd",
  },
  "apps/api/src/handlers/case-law/decisions/search-telemetry.ts": {
    reads: 1,
    why: "answeredSearchCallOutcome records a call as partial from an outcome answeredPageOutcome already folded",
  },
  "apps/api/src/handlers/case-law/decisions/search-interpretation.ts": {
    reads: 1,
    why: "whether the partial-match phase read everything: a phase, not a page",
  },
  "apps/api/src/lib/case-law/incomplete-answer-telemetry.ts": {
    reads: 1,
    why: "reads which budget stopped a scan to count it, not whether the page ended",
  },
  "apps/api/src/lib/search/pagination-outcome-projection.ts": {
    reads: 1,
    why: "projects an answered outcome into the hint an agent reads",
  },
} as const satisfies Record<string, { reads: number; why: string }>;

const DECIDING_READS = [
  /\bpaginationOutcome\??\.type\b/u,
  /\bpageReach\s*[!=]==/u,
  /[!=]==\s*SEARCH_PAGE_REACH\./u,
  /SEARCH_PAGE_REACH\.\w+\s*[!=]==/u,
  /[!=]==\s*SEARCH_PAGINATION_COMPLETE\.type/u,
  /SEARCH_PAGINATION_COMPLETE\.type\s*[!=]==/u,
  /case SEARCH_PAGINATION_COMPLETE\.type\b/u,
];

const isProductSource = (file: string): boolean =>
  !/\.(?:test|spec|type-test)\.tsx?$/u.test(file) &&
  !file.includes("/tests/") &&
  !file.includes("/generated/");

const decidingLines = (file: string): string[] =>
  readFileSync(path.join(ROOT, file), "utf-8")
    .split("\n")
    .flatMap((line, index) =>
      DECIDING_READS.some((pattern) => pattern.test(line))
        ? [`${file}:${String(index + 1)}: ${line.trim()}`]
        : [],
    );

const productSources = (): string[] =>
  [
    ...new Bun.Glob("{apps,packages}/*/src/**/*.{ts,tsx}").scanSync({
      cwd: ROOT,
    }),
  ].filter(isProductSource);

test("only the permitted readers read an outcome kind or a page reach", () => {
  const strays = productSources()
    .filter((file) => !Object.hasOwn(PERMITTED_READERS, file))
    .flatMap(decidingLines);
  expect(strays).toEqual([]);
});

test.each(Object.entries(PERMITTED_READERS))(
  "%s holds exactly its permitted reads",
  (file, { reads }) => {
    expect(decidingLines(file)).toHaveLength(reads);
  },
);
