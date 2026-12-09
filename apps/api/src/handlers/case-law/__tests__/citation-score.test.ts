import { describe, expect, test } from "bun:test";

import {
  DECISION_INSTANCE,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";

import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  citationScore,
  courtNameWeightSql,
  courtWeight,
  polarityWeightSql,
  recencyFactor,
  weightedCitationSum,
} from "@/api/lib/case-law/citation-score";
import { flattenCourtWeightEntries } from "@/api/lib/case-law/court-weights";
import {
  POLARITIES,
  POLARITY,
  POLARITY_AUTHORITY_WEIGHT,
} from "@/api/lib/case-law/polarity/consts";

/** The seeded weights, as production reads them from the migrated table. */
const SEED_MAP = courtWeightMapFromSeed();

/** A court's seeded weight for a decision that states no instance. */
const weightOf = (court: string, country?: string) =>
  courtWeight({ court, country, instance: null }, SEED_MAP);

describe("courtWeight", () => {
  test("constitutional courts carry the seeded top weight", () => {
    expect(weightOf("Ústavní soud", "CZE")).toBe(10);
    expect(weightOf("Ústavný súd SR", "SVK")).toBe(10);
  });

  test("supreme courts, including the administrative one, share a weight", () => {
    expect(weightOf("Nejvyšší soud", "CZE")).toBe(8);
    expect(weightOf("Nejvyšší správní soud", "CZE")).toBe(8);
    expect(weightOf("Najvyšší súd SR", "SVK")).toBe(8);
  });

  test("regional, municipal and high courts share the regional weight", () => {
    expect(weightOf("Krajský soud v Brně", "CZE")).toBe(4);
    expect(weightOf("Městský soud v Praze", "CZE")).toBe(4);
    expect(weightOf("Vrchní soud v Praze", "CZE")).toBe(4);
  });

  test("district courts, the Municipal Court in Brno among them, weigh the district weight", () => {
    expect(weightOf("Okresní soud v Ostravě", "CZE")).toBe(2);
    expect(weightOf("Obvodní soud pro Prahu 5", "CZE")).toBe(2);
    expect(weightOf("Městský soud v Brně", "CZE")).toBe(2);
  });

  test("unknown courts weigh the default", () => {
    expect(weightOf("Random Court")).toBe(1);
  });

  test("a court name is matched across jurisdictions when no country is given", () => {
    expect(weightOf("Sąd Najwyższy")).toBe(8);
  });

  test("case insensitive matching", () => {
    expect(weightOf("ÚSTAVNÍ SOUD", "CZE")).toBe(10);
    expect(weightOf("nejvyšší soud", "CZE")).toBe(8);
  });

  test("an authority's decision weighs by the instance it states", () => {
    const court = "Úřad pro ochranu hospodářské soutěže";
    const at = (instance: DecisionInstance | null) =>
      courtWeight({ court, country: "CZE", instance }, SEED_MAP);
    expect(at(DECISION_INSTANCE.SECOND)).toBe(3);
    expect(at(DECISION_INSTANCE.FIRST)).toBe(2);
    expect(at(null)).toBe(2);
    // The citing side reads every jurisdiction's patterns: the same ranks.
    expect(
      courtWeight({ court, instance: DECISION_INSTANCE.SECOND }, SEED_MAP),
    ).toBe(3);
    expect(courtWeight({ court, instance: null }, SEED_MAP)).toBe(2);
    // An instance never ranks a court whose rows hold for any instance.
    expect(
      courtWeight(
        {
          court: "Nejvyšší soud",
          country: "CZE",
          instance: DECISION_INSTANCE.SECOND,
        },
        SEED_MAP,
      ),
    ).toBe(8);
  });
});

describe("recencyFactor", () => {
  const now = new Date("2025-01-01");

  test("today → factor ~1", () => {
    const f = recencyFactor("2025-01-01", now);
    expect(f).toBeCloseTo(1, 1);
  });

  test("1 year ago → factor ~0.5", () => {
    const f = recencyFactor("2024-01-01", now);
    expect(f).toBeCloseTo(0.5, 1);
  });

  test("10 years ago → factor ~0.09", () => {
    const f = recencyFactor("2015-01-01", now);
    expect(f).toBeLessThan(0.15);
    expect(f).toBeGreaterThan(0.05);
  });

  test("null date → 0.5 (half weight)", () => {
    expect(recencyFactor(null, now)).toBe(0.5);
  });

  test("future date → clamped to 1", () => {
    const f = recencyFactor("2026-01-01", now);
    expect(f).toBeCloseTo(1, 0);
  });

  test("accepts Date objects", () => {
    const d = new Date("2024-01-01");
    const f = recencyFactor(d, now);
    expect(f).toBeCloseTo(0.5, 1);
  });
});

describe("weightedCitationSum", () => {
  const now = new Date("2025-01-01");

  test("empty citations → 0", () => {
    expect(weightedCitationSum([], now, SEED_MAP)).toBe(0);
  });

  test("single recent supreme citation", () => {
    const sum = weightedCitationSum(
      [
        {
          citingCourt: "Nejvyšší soud",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2025-01-01",
        },
      ],
      now,
      SEED_MAP,
    );
    // courtWeight=8, recency≈1 → ~8
    expect(sum).toBeCloseTo(8, 0);
  });

  test("accumulates multiple citations", () => {
    const sum = weightedCitationSum(
      [
        {
          citingCourt: "Nejvyšší soud",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2025-01-01",
        },
        {
          citingCourt: "Krajský soud v Brně",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2024-01-01",
        },
      ],
      now,
      SEED_MAP,
    );
    // 8*1 + 4*0.5 = 10
    expect(sum).toBeCloseTo(10, 0);
  });
});

describe("citationScore", () => {
  const now = new Date("2025-01-01");

  test("no citations → 0", () => {
    expect(citationScore([], now, SEED_MAP)).toBe(0);
  });

  test("positive with citations", () => {
    const score = citationScore(
      [
        {
          citingCourt: "Nejvyšší soud",
          citingCountry: "CZE",
          citingCourtId: null,
          citingInstance: null,
          citingDate: "2024-06-01",
        },
      ],
      now,
      SEED_MAP,
    );
    expect(score).toBeGreaterThan(0);
  });

  test("log-compressed: 100 citations < 10x of 10", () => {
    const makeCitations = (n: number) =>
      Array.from({ length: n }, () => ({
        citingCourt: "Krajský soud v Brně",
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: "2024-06-01",
      }));

    const ten = citationScore(makeCitations(10), now, SEED_MAP);
    const hundred = citationScore(makeCitations(100), now, SEED_MAP);

    expect(hundred).toBeGreaterThan(ten);
    expect(hundred / ten).toBeLessThan(4);
  });

  test("a decision still being cited beats one whose citations went stale", () => {
    // The citing side carries recency on its own, which is why the cited
    // decision's own age is not part of the score: 5 citations from this year
    // outweigh 20 from twenty years ago.
    const stillCited = citationScore(
      Array.from({ length: 5 }, () => ({
        citingCourt: "Nejvyšší soud",
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: "2024-11-01",
      })),
      now,
      SEED_MAP,
    );

    const stale = citationScore(
      Array.from({ length: 20 }, () => ({
        citingCourt: "Okresní soud v Ostravě",
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: "2005-01-01",
      })),
      now,
      SEED_MAP,
    );

    expect(stillCited).toBeGreaterThan(stale);
  });

  test("a landmark decision is no longer buried under a recent one", () => {
    // A court no row ranks, so each citation weighs exactly its decay.
    const UNRANKED_CITING_COURT = "Random Court";
    // 200 citations, ten a year across the twenty years since publication.
    const landmarkCitations = Array.from({ length: 20 }, (_, year) =>
      Array.from({ length: 10 }, () => ({
        citingCourt: UNRANKED_CITING_COURT,
        citingCountry: "CZE",
        citingCourtId: null,
        citingInstance: null,
        citingDate: `${2006 + year}-01-01`,
      })),
    ).flat();
    // 8 citations, all from today, on a decision two years old.
    const recentCitations = Array.from({ length: 8 }, () => ({
      citingCourt: UNRANKED_CITING_COURT,
      citingCountry: "CZE",
      citingCourtId: null,
      citingInstance: null,
      citingDate: "2025-01-01",
    }));

    // Expected sums derived from the fixture, not from the implementation: an
    // unranked court weighs 1 and a citation k years old contributes
    // 1/(1 + k), so the landmark's sum is ten harmonic terms a year and the
    // recent decision's is 8 citations at full weight. The harmonic form
    // holds to a decimal rather than exactly, because the decay counts Julian
    // years while the fixture's dates are calendar years.
    const harmonic = Array.from({ length: 20 }, (_, k) => 1 / (1 + k)).reduce(
      (a, b) => a + b,
      0,
    );
    expect(weightedCitationSum(landmarkCitations, now, SEED_MAP)).toBeCloseTo(
      10 * harmonic,
      1,
    );
    expect(weightedCitationSum(recentCitations, now, SEED_MAP)).toBe(8);

    const landmark = citationScore(landmarkCitations, now, SEED_MAP);
    const recent = citationScore(recentCitations, now, SEED_MAP);

    expect(landmark).toBeCloseTo(Math.log(1 + 10 * harmonic), 3);
    expect(recent).toBeCloseTo(Math.log(9), 12);
    // The two numbers the module doc quotes, so the doc cannot drift.
    expect(landmark).toBeCloseTo(3.61, 2);
    expect(recent).toBeCloseTo(2.2, 2);
    expect(landmark).toBeGreaterThan(recent);

    // Under the removed divisor this ordering was inverted: the landmark's
    // sum was charged for all twenty years it had been available to be cited.
    const withDecisionAgeDivisor = (sum: number, yearsOld: number): number =>
      Math.log(1 + sum / Math.max(yearsOld, 1));
    expect(
      withDecisionAgeDivisor(
        weightedCitationSum(landmarkCitations, now, SEED_MAP),
        20,
      ),
    ).toBeCloseTo(1.03, 2);
    expect(
      withDecisionAgeDivisor(
        weightedCitationSum(recentCitations, now, SEED_MAP),
        2,
      ),
    ).toBeCloseTo(1.61, 2);
    expect(
      withDecisionAgeDivisor(
        weightedCitationSum(landmarkCitations, now, SEED_MAP),
        20,
      ),
    ).toBeLessThan(
      withDecisionAgeDivisor(
        weightedCitationSum(recentCitations, now, SEED_MAP),
        2,
      ),
    );
  });
});

describe("polarity weighting", () => {
  const now = new Date("2025-01-01");
  const citation = {
    citingCourt: "Nejvyšší soud",
    citingCountry: "CZE",
    citingCourtId: null,
    citingInstance: null,
    citingDate: "2024-01-01",
  };

  test("a negative treatment adds exactly nothing to the sum", () => {
    const followed = weightedCitationSum(
      [citation, { ...citation, polarity: POLARITY.POSITIVE }],
      now,
      SEED_MAP,
    );
    const overruled = weightedCitationSum(
      [citation, { ...citation, polarity: POLARITY.NEGATIVE }],
      now,
      SEED_MAP,
    );

    // The two sets differ in one citation's polarity and nothing else, so the
    // gap is that citation's whole contribution: court weight times decay.
    const contribution = weightedCitationSum([citation], now, SEED_MAP);
    expect(followed - overruled).toBeCloseTo(contribution, 12);
    expect(overruled).toBeCloseTo(contribution, 12);
    expect(
      citationScore(
        [{ ...citation, polarity: POLARITY.NEGATIVE }],
        now,
        SEED_MAP,
      ),
    ).toBe(0);
  });

  test("a mixed treatment adds nothing either", () => {
    // It carries a departure, and the weight is binary: a court that went
    // against the decision anywhere is not vouching for it.
    expect(
      citationScore([{ ...citation, polarity: POLARITY.MIXED }], now, SEED_MAP),
    ).toBe(0);
  });

  test("an unclassified citation weighs the same as a classified neutral one", () => {
    // The corpus is mostly unclassified; scoring null below `neutral` would
    // rank classification coverage instead of case law.
    //
    // The readings that confer nothing are skipped by their weight rather
    // than by name, so a new one joins them here without the test having to
    // be told about it.
    const unclassified = weightedCitationSum([citation], now, SEED_MAP);
    for (const polarity of POLARITIES) {
      if (POLARITY_AUTHORITY_WEIGHT[polarity] > 0) {
        expect(
          weightedCitationSum([{ ...citation, polarity }], now, SEED_MAP),
        ).toBeCloseTo(unclassified, 12);
      }
    }
  });
});

describe("polarityWeightSql", () => {
  test("renders one branch per non-default polarity, from the shared map", () => {
    const generated = polarityWeightSql("c.polarity");
    for (const polarity of POLARITIES) {
      if (polarity === POLARITY.UNKNOWN) {
        // `unknown` is the ELSE branch, which is also where NULL lands.
        expect(generated).not.toContain(`= '${polarity}'`);
      } else {
        expect(generated).toContain(
          `WHEN c.polarity = '${polarity}' THEN ${POLARITY_AUTHORITY_WEIGHT[polarity]}`,
        );
      }
    }
    expect(generated).toContain(
      `ELSE ${POLARITY_AUTHORITY_WEIGHT[POLARITY.UNKNOWN]} END`,
    );
  });
});

// Non-ASCII (Czech/Polish/German) regex source characters serialize as
// `\uXXXX` escapes via `RegExp.prototype.source` under the `u` flag —
// Postgres's ARE regex engine natively understands `\uwxyz`, so this is
// an equivalent (not broken) representation. Assertions below stick to
// ASCII-safe fragments (weights, structure) rather than matching the
// escaped accented text verbatim.
describe("courtNameWeightSql", () => {
  const COLUMNS = {
    courtColumn: "citing_d.court",
    instanceColumn: "citing_d.metadata->>'decisionInstance'",
  };

  test("renders one branch per seeded entry, highest tier first", () => {
    const entries = flattenCourtWeightEntries(SEED_MAP);
    const generated = courtNameWeightSql(COLUMNS, entries);
    expect(generated.match(/WHEN citing_d\.court ~\*/gu)).toHaveLength(
      entries.length,
    );
    expect(generated.indexOf("THEN 10")).toBeLessThan(
      generated.indexOf("THEN 4"),
    );
    expect(generated).toContain("ELSE 1 END");
  });

  test("an instance-scoped entry reads the instance after its pattern", () => {
    const entries = flattenCourtWeightEntries(SEED_MAP);
    const generated = courtNameWeightSql(COLUMNS, entries);
    const scoped = entries.filter((entry) => entry.instance !== null);
    expect(scoped.length).toBeGreaterThan(0);
    expect(
      generated.match(
        /~\* '[^']+' AND citing_d\.metadata->>'decisionInstance' = '(?:first|second)' THEN/gu,
      ),
    ).toHaveLength(scoped.length);
  });

  test("generates from the given entries alone", () => {
    const generated = courtNameWeightSql(COLUMNS, [
      {
        country: "AUT",
        pattern: /verfassungsgerichtshof/iu,
        instance: null,
        tier: 4,
        tierLabel: "constitutional",
        weight: 10,
      },
      {
        country: "AUT",
        pattern: /oberster gerichtshof/iu,
        instance: null,
        tier: 3,
        tierLabel: "supreme",
        weight: 8,
      },
    ]);

    expect(generated).toContain("verfassungsgerichtshof");
    expect(generated).toContain("THEN 10");
    expect(generated).toContain("oberster gerichtshof");
    expect(generated).toContain("THEN 8");
    expect(generated.match(/WHEN citing_d\.court ~\*/gu)).toHaveLength(2);
    // Nothing but the given entries: no other jurisdiction's pattern leaks in.
    expect(generated).not.toContain("krajsk");
    expect(generated).toContain("ELSE 1 END");
  });

  test("no entries renders the default weight for every court", () => {
    // An unmigrated table: nothing to rank by, and nothing to fall back to.
    // A branchless `CASE` is a syntax error, so the weight stands alone and
    // the statement still runs; `authority-sql.test.ts` executes it.
    const generated = courtNameWeightSql(COLUMNS, []);
    expect(generated).toBe("1");
  });
});
