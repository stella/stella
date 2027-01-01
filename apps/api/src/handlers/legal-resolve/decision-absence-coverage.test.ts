import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import type { DecisionIdentifierIntent } from "@stll/api-contract/decision-query-intent";
import {
  ADAPTER_MANIFESTS,
  decisionDocketGrammarForCountry,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { assertProperty } from "@stll/property-testing";

import {
  coverageForV2,
  readStoredCaseLawCoverage,
} from "@/api/handlers/case-law/decisions/coverage";
import {
  type AbsenceCoverageSource,
  decisionAbsenceCoverage,
  decisionAbsenceHint,
  docketRegisterOf,
  EXCLUSIVE_DOCKET_REGISTERS,
  sourceAbsenceVerdict,
} from "@/api/handlers/legal-resolve/decision-absence-coverage";
import { CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE } from "@/api/tests/helpers/case-law-coverage-fixture";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testFetchState = createTestFetch();

const CZE = decisionDocketGrammarForCountry("CZE");

const docketIntent = (entry: string): DecisionIdentifierIntent => {
  const parsed = parseDecisionQuery(entry, { grammar: CZE });
  if (parsed.type !== "identifier") {
    throw new Error(`not a docket: ${entry}`);
  }
  return parsed;
};

const reconciled = (
  years: readonly { year: number; missing?: number }[],
): AbsenceCoverageSource["knownGaps"] => ({
  type: "reconciled",
  years: years.map(({ year, missing }) =>
    missing === undefined
      ? { year, type: "complete" as const }
      : { year, type: "gaps" as const, missing, shortSlices: 1 },
  ),
});

const yearsFrom = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => ({ year: from + index }));

/** Every stored entry for the identifier was read, and none matched. */
const NOT_HELD = {
  basis: {
    read: "decision_index",
    scope: "CZE",
    asOf: null,
    completeness: "complete",
  },
  reason: "no_exact_identity",
} as const;

const SUPREME: AbsenceCoverageSource = {
  adapterKey: "cz-ns",
  name: "Nejvyšší soud",
  decisionYearFrom: 1993,
  decisionYearTo: 2026,
  knownGaps: reconciled(
    yearsFrom(2010, 2026).map(({ year }) =>
      [2016, 2019, 2023].includes(year) ? { year, missing: 1 } : { year },
    ),
  ),
  courts: [{ court: "Nejvyšší soud" }],
};
const REGIONAL: AbsenceCoverageSource = {
  adapterKey: "cz-regional",
  name: "Okresní, krajské a vrchní soudy",
  decisionYearFrom: 2006,
  decisionYearTo: 2026,
  knownGaps: reconciled(yearsFrom(2020, 2026)),
  courts: [
    { court: "Vrchní soud v Olomouci" },
    { court: "Krajský soud v Brně" },
  ],
};
const CONSTITUTIONAL: AbsenceCoverageSource = {
  adapterKey: "cz-us",
  name: "Ústavní soud",
  decisionYearFrom: 1993,
  decisionYearTo: 2026,
  knownGaps: { type: "not_reconciled", reason: "not sliced" },
  courts: [{ court: "Ústavní soud" }],
};
const SNAPSHOT = {
  generatedAt: "2026-11-17T19:00:00.000Z",
  countries: [{ country: "CZE", sources: [SUPREME, REGIONAL, CONSTITUTIONAL] }],
};

describe("a source's verdict over the years a decision can carry", () => {
  test("legal-resolve.absence-verdict-matches-ledger", async () => {
    await assertProperty(
      "legal-resolve.absence-verdict-matches-ledger",
      fc.property(
        fc.integer({ min: 1990, max: 2026 }),
        fc.integer({ min: 0, max: 20 }),
        fc.uniqueArray(fc.integer({ min: 1990, max: 2046 }), {
          maxLength: 40,
        }),
        fc.uniqueArray(fc.integer({ min: 1990, max: 2046 }), {
          maxLength: 5,
        }),
        (from, span, ledgerYears, gapYears) => {
          const years = { from, to: from + span };
          const source: AbsenceCoverageSource = {
            ...SUPREME,
            knownGaps: reconciled(
              ledgerYears.map((year) =>
                gapYears.includes(year) ? { year, missing: 2 } : { year },
              ),
            ),
          };
          const verdict = sourceAbsenceVerdict(source, years);
          let everyYearComplete = true;
          for (let year = years.from; year <= years.to; year += 1) {
            everyYearComplete &&=
              ledgerYears.includes(year) && !gapYears.includes(year);
          }
          expect(verdict.verdict === "listing_reconciled").toBe(
            everyYearComplete,
          );
          if (verdict.verdict === "incomplete") {
            // Every open year is named, once, as a gap or an unreconciled run.
            const named = [
              ...verdict.gapYears.map(({ year }) => year),
              ...verdict.unreconciledYears.flatMap(({ from: a, to: b }) =>
                Array.from({ length: b - a + 1 }, (_, index) => a + index),
              ),
            ].toSorted((left, right) => left - right);
            const open: number[] = [];
            for (let year = years.from; year <= years.to; year += 1) {
              if (!ledgerYears.includes(year) || gapYears.includes(year)) {
                open.push(year);
              }
            }
            expect(named).toEqual(open);
          }
        },
      ),
    );
  });

  test("passes an unreconciled listing through with its reason", () => {
    expect(
      sourceAbsenceVerdict(CONSTITUTIONAL, { from: 2020, to: 2026 }),
    ).toEqual({
      verdict: "not_reconciled",
      source: "cz-us",
      sourceName: "Ústavní soud",
      reason: "not sliced",
    });
  });

  test("a complete publication year does not establish a decision-year absence", () => {
    expect(
      sourceAbsenceVerdict(
        {
          ...CONSTITUTIONAL,
          knownGaps: {
            type: "reconciled",
            basis: "publication-month",
            years: [{ year: 2020, type: "complete" }],
          },
        },
        { from: 2020, to: 2020 },
      ),
    ).toMatchObject({
      verdict: "not_reconciled",
      reason:
        "Publication-year coverage cannot establish absence by decision year.",
    });
  });
});

describe("the absence of a cited decision", () => {
  test("a reconciled listing scopes the identity miss", () => {
    const coverage = decisionAbsenceCoverage({
      snapshot: SNAPSHOT,
      country: "CZE",
      intent: docketIntent("5 Cmo 174/2025"),
      grammar: CZE,
      namedCourts: ["Vrchní soud v Olomouci"],
    });
    expect(coverage.sources).toEqual([
      {
        verdict: "listing_reconciled",
        source: "cz-regional",
        sourceName: "Okresní, krajské a vrchní soudy",
        years: { from: 2025, to: 2026 },
      },
    ]);
    expect(decisionAbsenceHint(coverage, NOT_HELD)).toContain(
      "Check the identifier",
    );
  });

  test("under a register one court keeps names that court's open years", () => {
    const coverage = decisionAbsenceCoverage({
      snapshot: SNAPSHOT,
      country: "CZE",
      intent: docketIntent("29 Cdo 4084/2009"),
      grammar: CZE,
      namedCourts: [],
    });
    expect(coverage.sources).toEqual([
      {
        verdict: "incomplete",
        source: "cz-ns",
        sourceName: "Nejvyšší soud",
        years: { from: 2009, to: 2026 },
        gapYears: [
          { year: 2016, missing: 1 },
          { year: 2019, missing: 1 },
          { year: 2023, missing: 1 },
        ],
        unreconciledYears: [{ from: 2009, to: 2009 }],
      },
    ]);
    expect(decisionAbsenceHint(coverage, NOT_HELD)).toContain(
      "cz-ns 2009–2026 (open years: 2016, 2019, 2023, 2009)",
    );
  });

  test("with nothing to narrow by reads every source of the country", () => {
    const coverage = decisionAbsenceCoverage({
      snapshot: SNAPSHOT,
      country: "CZE",
      intent: docketIntent("12 Co 4/2024"),
      grammar: CZE,
      namedCourts: [],
    });
    expect(coverage.sources.map(({ source }) => source)).toEqual([
      "cz-ns",
      "cz-regional",
      "cz-us",
    ]);
  });
});

describe("a 1970 Supreme Court docket", () => {
  /** The collection, registered and holding nothing yet. */
  const COLLECTION: AbsenceCoverageSource = {
    adapterKey: "cz-ns-sbirka",
    name: "Nejvyšší soud",
    decisionYearFrom: null,
    decisionYearTo: null,
    knownGaps: reconciled([]),
    courts: [],
  };
  const declaredFrom = Number(
    ADAPTER_MANIFESTS["cz-ns-sbirka"].dateRange.fromInclusive.slice(0, 4),
  );

  test("a complete snapshot year supplies no missing lower bound", () => {
    const source = {
      ...COLLECTION,
      adapterKey: "undated",
      knownGaps: reconciled([{ year: 2026 }]),
    };
    const coverage = decisionAbsenceCoverage({
      snapshot: {
        ...SNAPSHOT,
        countries: [{ country: "CZE", sources: [source] }],
      },
      country: "CZE",
      intent: docketIntent("6 Cz 90/70"),
      grammar: CZE,
      namedCourts: [],
    });
    expect(coverage.sources).toMatchObject([
      { verdict: "not_reconciled", reason: "First decision year unknown." },
    ]);
    expect(decisionAbsenceHint(coverage, NOT_HELD)).toContain(
      "First decision year unknown",
    );
  });

  test("the collection declares decisions from before 1970", () => {
    expect(ADAPTER_MANIFESTS["cz-ns-sbirka"].dateRange.type).toBe(
      "decision-date",
    );
    expect(declaredFrom).toBeLessThanOrEqual(1970);
  });

  test("names the collection over the years its publisher declares", () => {
    const coverage = decisionAbsenceCoverage({
      snapshot: {
        ...SNAPSHOT,
        countries: [
          {
            country: "CZE",
            sources: [SUPREME, REGIONAL, CONSTITUTIONAL, COLLECTION],
          },
        ],
      },
      country: "CZE",
      intent: docketIntent("6 Cz 90/70"),
      grammar: CZE,
      namedCourts: [],
    });
    const collection = coverage.sources.find(
      ({ source }) => source === "cz-ns-sbirka",
    );
    expect(collection).toEqual({
      verdict: "incomplete",
      source: "cz-ns-sbirka",
      sourceName: "Nejvyšší soud",
      years: { from: declaredFrom, to: 2026 },
      gapYears: [],
      unreconciledYears: [{ from: declaredFrom, to: 2026 }],
    });
    expect(decisionAbsenceHint(coverage, NOT_HELD)).toContain(
      `cz-ns-sbirka ${String(declaredFrom)}–2026`,
    );
  });

  test("names the collection beside the database when the citation names the court", () => {
    const coverage = decisionAbsenceCoverage({
      snapshot: {
        ...SNAPSHOT,
        countries: [
          {
            country: "CZE",
            sources: [
              SUPREME,
              REGIONAL,
              { ...COLLECTION, courts: [{ court: "Nejvyšší soud" }] },
            ],
          },
        ],
      },
      country: "CZE",
      intent: docketIntent("6 Cz 90/70"),
      grammar: CZE,
      namedCourts: ["Nejvyšší soud"],
    });
    expect(coverage.sources.map(({ source }) => source)).toEqual([
      "cz-ns",
      "cz-ns-sbirka",
    ]);
  });
});

describe("exclusive docket registers", () => {
  test("no register is kept by two sources of one country", () => {
    const byCountry = new Map<string, string[]>();
    for (const { key, country } of Object.values(ADAPTER_MANIFESTS)) {
      byCountry.set(country, [
        ...(byCountry.get(country) ?? []),
        ...EXCLUSIVE_DOCKET_REGISTERS[key].map((mark) =>
          mark.toLocaleLowerCase("cs"),
        ),
      ]);
    }
    for (const marks of byCountry.values()) {
      expect(new Set(marks).size).toBe(marks.length);
    }
  });

  test("each source's own fixture docket carries one of its registers", async () => {
    for (const [adapterKey, fixture] of Object.entries(
      CASE_LAW_CONFORMANCE_FIXTURES,
    )) {
      const marks: readonly string[] = Object.hasOwn(
        EXCLUSIVE_DOCKET_REGISTERS,
        adapterKey,
      )
        ? (Object.entries(EXCLUSIVE_DOCKET_REGISTERS).find(
            ([key]) => key === adapterKey,
          )?.[1] ?? [])
        : [];
      if (marks.length === 0) {
        continue;
      }
      try {
        const decision = plainTextIngestionResult(
          await fixture().buildDecision(),
        );
        const register = docketRegisterOf(decision.caseNumber);
        expect({ adapterKey, register }).toEqual({
          adapterKey,
          register: marks.find(
            (mark) =>
              mark.toLocaleLowerCase("cs") ===
              register?.toLocaleLowerCase("cs"),
          ),
        });
      } finally {
        testFetchState.restore();
      }
    }
  });
});

test("the Slovak answer names the court's own index beside the portal", () => {
  const portal: AbsenceCoverageSource = {
    adapterKey: "sk-courts",
    name: "Portal",
    decisionYearFrom: 2000,
    decisionYearTo: 2026,
    knownGaps: reconciled(yearsFrom(2021, 2026)),
    courts: [{ court: "Najvyšší správny súd SR" }],
  };
  const index: AbsenceCoverageSource = {
    adapterKey: "sk-nss-index",
    name: "Court index",
    decisionYearFrom: 2021,
    decisionYearTo: 2026,
    knownGaps: { type: "not_reconciled", reason: "not sliced" },
    courts: [{ court: "Najvyšší správny súd SR" }],
  };
  const answerFor = (sources: readonly AbsenceCoverageSource[]) => {
    const grammar = decisionDocketGrammarForCountry("SVK");
    const parsed = parseDecisionQuery("7Ssk/1/2024", { grammar });
    if (parsed.type !== "identifier") {
      throw new Error("not a docket");
    }
    return JSON.stringify(
      decisionAbsenceCoverage({
        intent: parsed,
        grammar,
        namedCourts: [],
        country: "SVK",
        snapshot: {
          generatedAt: "2026-12-22T00:00:00.000Z",
          countries: [{ country: "SVK", sources }],
        },
      }),
    );
  };
  expect(answerFor([portal])).not.toContain("sk-nss-index");
  expect(answerFor([portal, index])).toContain("sk-nss-index");
});

describe("the sources of a court past a source's twenty largest", () => {
  const [country] = CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE.countries;
  const [template] = country.sources;
  const SMALL_COURT = "Okresní soud v Jeseníku";
  const LARGE_COURT = "Krajský soud v Brně";
  const HELD_TWICE = "Okresní soud v Šumperku";
  const source = (adapterKey: string, courts: readonly string[]) => ({
    ...template,
    adapterKey,
    courts: courts.map((court, index) => ({ court, decisions: 100 - index })),
    courtNotStatedDecisions: 7,
    publishedDecisions: 7 + courts.length * 100,
  });
  // Through the stored summary, as the resolver reads it.
  const stored = readStoredCaseLawCoverage({
    policyCurrent: true,
    answer: coverageForV2({
      ...CASE_LAW_COVERAGE_SNAPSHOT_FIXTURE,
      countries: [
        {
          ...country,
          sources: [
            source("cz-regional", [
              LARGE_COURT,
              ...Array.from({ length: 30 }, (_, index) => `Court ${index}`),
              SMALL_COURT,
              HELD_TWICE,
            ]),
            source("cz-ns", ["Nejvyšší soud"]),
            source("cz-isir", [HELD_TWICE]),
          ],
        },
      ],
    }),
  });
  const sourcesFor = (namedCourts: readonly string[]) =>
    "message" in stored
      ? expect.unreachable(stored.message)
      : decisionAbsenceCoverage({
          snapshot: stored.answer,
          country: "CZE",
          intent: docketIntent("12 C 34/2015"),
          grammar: CZE,
          namedCourts,
        }).sources.map((entry) => entry.source);

  test("a court past the twenty largest answers like one among them", () => {
    expect(sourcesFor([LARGE_COURT])).toEqual(["cz-regional"]);
    expect(sourcesFor([SMALL_COURT])).toEqual(["cz-regional"]);
  });

  test("a court two sources hold names both", () => {
    expect(sourcesFor([HELD_TWICE])).toEqual(["cz-regional", "cz-isir"]);
  });

  test("a court nobody holds, and no court at all, name every source", () => {
    const every = ["cz-regional", "cz-ns", "cz-isir"];
    expect(sourcesFor(["Okresní soud v Kocourově"])).toEqual(every);
    // Every source here has decisions without a court: they narrow nothing.
    expect(sourcesFor([])).toEqual(every);
  });
});
