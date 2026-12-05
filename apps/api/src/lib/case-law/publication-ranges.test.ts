import { panic } from "better-result";
import { expect, test } from "bun:test";

import { summarizePublicationCoverage } from "@/api/handlers/case-law/decisions/coverage-years";

import {
  latestClosedPublicationMonth,
  publicationMonthKey,
  publicationRange,
  publicationRecheckKey,
} from "./publication-ranges";

test("closed months split into disjoint calendar dates, including leap day", () => {
  const root = publicationMonthKey("2024-02");
  const dates = publicationRange(root).children.flatMap((half) =>
    publicationRange(half).children.map((day) => publicationRange(day).from),
  );
  expect(dates).toEqual(
    Array.from(
      { length: 29 },
      (_, day) => `2024-02-${String(day + 1).padStart(2, "0")}`,
    ),
  );
  expect(latestClosedPublicationMonth(new Date("2024-03-01T00:00:00Z"))).toBe(
    "2024-02",
  );
});

test("publication coverage keeps proof dates and qualifies incomplete rechecks", () => {
  const slice = publicationMonthKey("1993-01");
  const firstProof = new Date("1993-02-02T00:00:00Z");
  const firstFailure = new Date("1993-02-03T00:00:00Z");
  const now = new Date("1993-02-05T00:00:00Z");
  const proof = { slice, reported: 4, collected: 4, checkedAt: firstProof };
  const failure = {
    slice: publicationRecheckKey(slice),
    reported: 2,
    collected: 2,
    checkedAt: firstFailure,
  };
  expect(summarizePublicationCoverage([proof, failure], now)).toMatchObject({
    summary: {
      proofObservedAt: firstProof.toISOString(),
      provedWithIncompleteRecheck: 1,
      needsWiderBudgetSlices: 1,
    },
    years: [
      {
        type: "rechecks_incomplete",
        incompleteRechecks: [
          {
            slice: "1993-01",
            type: "needs-wider-budget",
            proofObservedAt: firstProof.toISOString(),
            incompleteSince: firstFailure.toISOString(),
          },
        ],
      },
    ],
  });
  expect(
    summarizePublicationCoverage([{ ...proof, checkedAt: now }, failure], now),
  ).toMatchObject({
    summary: { proofObservedAt: now.toISOString() },
    years: [{ type: "complete", proofObservedAt: now.toISOString() }],
  });
});

test("an annual row cannot cover a publication month and an oversized child stays visible", () => {
  const now = new Date("1993-02-01T00:00:00Z");
  const root = publicationMonthKey("1993-01");
  const row = (slice: string, count: number | null) => ({
    slice,
    reported: count,
    collected: count,
    checkedAt: now,
  });
  expect(summarizePublicationCoverage([row("1993", 99)], now)).toMatchObject({
    years: [{ year: 1993, type: "not_yet_surveyed", notYetSurveyedSlices: 1 }],
  });
  const rows = [
    row(root, 99),
    row(`${root}:split`, null),
    row(`${root}-first`, 20),
    row(`${root}-last:split`, null),
  ];
  const daily = publicationRange(`${root}-last`).children;
  const mostDays = daily.slice(1).map((slice) => row(slice, 1));
  const firstDay = daily[0] ?? panic("Expected a publication day in the range");
  expect(
    summarizePublicationCoverage(
      [...rows, ...mostDays, row(`${firstDay}:cannot-fit`, null)],
      now,
    ),
  ).toMatchObject({
    years: [
      { year: 1993, type: "unlisted", unlistedSlices: 1, cannotFitSlices: 1 },
    ],
  });
  expect(
    summarizePublicationCoverage(
      [...rows, ...daily.map((slice) => row(slice, 1))],
      now,
    ),
  ).toMatchObject({
    years: [{ year: 1993, type: "complete" }],
  });
});
