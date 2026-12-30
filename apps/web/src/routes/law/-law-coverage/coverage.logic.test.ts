import { describe, expect, test } from "bun:test";

import {
  NEARLY_COMPLETE,
  NEVER_MEASURED,
} from "@/routes/law/-law-coverage/coverage-page.fixture";
import {
  type CaseLawSourceCompleteness,
  caseLawSourceVerdict,
  orderCoverageCountriesByName,
} from "@/routes/law/-law-coverage/coverage.logic";

describe("a source states one verdict", () => {
  const { publisherCensus } = NEARLY_COMPLETE;
  const totals = {
    stored: 1000,
    storedAsOf: "2026-09-17T00:00:00.000Z",
    reported: 1000,
    reportedAsOf: "2026-09-17T00:00:00.000Z",
    reportedBy: "publisher",
    publisherStatement: { type: "stated-total" },
  } as const;
  const matching = { state: "complete", ...totals } as const;
  const unverified = {
    state: "unverified",
    reasons: [{ type: "not-reconciled" }],
    ...totals,
  } satisfies CaseLawSourceCompleteness;

  test("a gap either measurement found is never read as complete", () => {
    expect(
      caseLawSourceVerdict({
        completeness: NEARLY_COMPLETE.completeness,
        publisherCensus: { ...publisherCensus, type: "none-recorded" },
      }),
    ).toEqual({ type: "missing", missing: 4 });
    for (const completeness of [
      matching,
      unverified,
      NEVER_MEASURED.completeness,
    ]) {
      expect(
        caseLawSourceVerdict({
          completeness,
          publisherCensus: { ...publisherCensus, type: "known" },
        }),
      ).toEqual({ type: "incomplete" });
    }
  });

  test("a clean walk is complete only while the totals raise no doubt", () => {
    const clean = { ...publisherCensus, type: "none-recorded" } as const;
    const unreadable = {
      state: "not-measured-yet",
      reasons: [
        {
          type: "published-count-unreadable",
          since: "2026-09-12T00:00:00.000Z",
        },
      ],
    } satisfies CaseLawSourceCompleteness;
    for (const [completeness, type] of [
      [matching, "complete"],
      [NEVER_MEASURED.completeness, "complete"],
      [unverified, "unverified"],
      [{ ...unverified, stored: 500 }, "unverified"],
      [unreadable, "not-measured-yet"],
    ] as const) {
      expect(
        caseLawSourceVerdict({ completeness, publisherCensus: clean }),
      ).toEqual({ type });
    }
  });

  test("equal totals alone say the counts match, not that it is complete", () => {
    expect(
      caseLawSourceVerdict({ completeness: matching, publisherCensus }),
    ).toEqual({ type: "counts-match" });
  });
});

describe("countries are ordered by the name the reader sees", () => {
  test("the reader's collation decides, not the ISO code", () => {
    // Codepoint order would give AUT, CZE, HUN; a Czech reader reads the
    // names, where "Ch" is a letter of its own sitting between H and I.
    const countries = [
      { country: "AUT", name: "Itálie" },
      { country: "CZE", name: "Chorvatsko" },
      { country: "HUN", name: "Haiti" },
    ];

    expect(
      orderCoverageCountriesByName({
        countries,
        locale: "cs",
        nameOf: ({ name }) => name,
      }).map(({ country }) => country),
    ).toEqual(["HUN", "CZE", "AUT"]);
  });

  test("the same names order differently under a different locale", () => {
    const countries = [
      { country: "AUT", name: "Itálie" },
      { country: "CZE", name: "Chorvatsko" },
      { country: "HUN", name: "Haiti" },
    ];

    expect(
      orderCoverageCountriesByName({
        countries,
        locale: "en",
        nameOf: ({ name }) => name,
      }).map(({ country }) => country),
    ).toEqual(["CZE", "HUN", "AUT"]);
  });

  test("the input is left untouched", () => {
    const countries = [{ country: "POL" }, { country: "AUT" }];

    orderCoverageCountriesByName({
      countries,
      locale: "en",
      nameOf: ({ country }) => country,
    });

    expect(countries.map(({ country }) => country)).toEqual(["POL", "AUT"]);
  });
});
