import { describe, expect, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  DECISION_INSTANCE,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";

import {
  courtWeightEntryMatches,
  courtWeightFromMap,
  DECISION_INSTANCE_COLUMN,
  decisionInstanceProjectionSql,
  flattenCourtWeightEntries,
  scopedDecisionInstanceLookupSql,
} from "@/api/lib/case-law/court-weights";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";

const buildMap = (): CourtWeightMap =>
  new Map([
    [
      "CZE",
      [
        {
          country: "CZE",
          pattern: /ústavní soud/iu,
          instance: null,
          tier: 4,
          tierLabel: "constitutional",
          weight: 10,
        },
        {
          country: "CZE",
          pattern: /nejvyšší/iu,
          instance: null,
          tier: 3,
          tierLabel: "supreme",
          weight: 8,
        },
        // In `compareCourtWeightPrecedence` order, as the compiled map holds
        // them: the scoped row before the row for any instance.
        {
          country: "CZE",
          pattern: /^úřad$/iu,
          instance: DECISION_INSTANCE.SECOND,
          tier: 1,
          tierLabel: "authority-second-instance",
          weight: 3,
        },
        {
          country: "CZE",
          pattern: /^úřad$/iu,
          instance: null,
          tier: 1,
          tierLabel: "authority-first-instance",
          weight: 2,
        },
      ],
    ],
    [
      "POL",
      [
        {
          country: "POL",
          pattern: /sąd najwyższy/iu,
          instance: null,
          tier: 3,
          tierLabel: "supreme",
          weight: 8,
        },
      ],
    ],
  ]);

const rankOf = (
  court: string,
  country?: string,
  instance: DecisionInstance | null = null,
) => courtWeightFromMap(buildMap(), { court, country, instance });

describe("courtWeightFromMap", () => {
  test("matches within the given country first", () => {
    expect(rankOf("Nejvyšší soud", "CZE")).toEqual({ weight: 8, tier: 3 });
  });

  test("falls back across countries when no country given", () => {
    expect(rankOf("Sąd Najwyższy")).toEqual({ weight: 8, tier: 3 });
  });

  test("falls back across countries when the named country has no match", () => {
    // A Polish court name, but caller passed the wrong country.
    expect(rankOf("Sąd Najwyższy", "CZE")).toEqual({ weight: 8, tier: 3 });
  });

  test("unmatched court → default weight/tier 1", () => {
    expect(rankOf("Okresní soud")).toEqual({ weight: 1, tier: 1 });
  });

  test("an instance-scoped row ranks only the instance it names", () => {
    expect(rankOf("Úřad", "CZE", DECISION_INSTANCE.SECOND)).toEqual({
      weight: 3,
      tier: 1,
    });
    // Another instance, or none, falls to the row for any instance.
    expect(rankOf("Úřad", "CZE", DECISION_INSTANCE.FIRST)).toEqual({
      weight: 2,
      tier: 1,
    });
    expect(rankOf("Úřad", "CZE")).toEqual({ weight: 2, tier: 1 });
    // A row for any instance ranks a stated instance too.
    expect(rankOf("Nejvyšší soud", "CZE", DECISION_INSTANCE.SECOND)).toEqual({
      weight: 8,
      tier: 3,
    });
  });
});

describe("decisionInstanceProjectionSql", () => {
  test("reads the instance only for a court a scoped entry names", () => {
    const projected = decisionInstanceProjectionSql(
      "d",
      flattenCourtWeightEntries(buildMap()),
    );
    // One pattern test per scoped pattern, however many entries share it, and
    // only a known instance projected, so the column is a `DecisionInstance`.
    expect(projected).toBe(
      `CASE WHEN (d.court ~* '${/^úřad$/iu.source}') AND d.metadata->>'decisionInstance' IN ('first', 'second') THEN d.metadata->>'decisionInstance' END AS ${DECISION_INSTANCE_COLUMN}`,
    );
  });

  test("a registry without scoped entries reads no metadata", () => {
    const unscoped = flattenCourtWeightEntries(buildMap()).filter(
      (entry) => entry.instance === null,
    );
    expect(decisionInstanceProjectionSql("d", unscoped)).toBe(
      `NULL::text AS ${DECISION_INSTANCE_COLUMN}`,
    );
    expect(decisionInstanceProjectionSql("d", [])).not.toContain("metadata");
  });
});

describe("scopedDecisionInstanceLookupSql", () => {
  const render = (
    entries: Parameters<typeof scopedDecisionInstanceLookupSql>[1],
  ) =>
    new PgDialect().sqlToQuery(scopedDecisionInstanceLookupSql("d", entries))
      .sql;

  test("tests the court as the projection does and reads metadata only in its lookup", () => {
    const entries = flattenCourtWeightEntries(buildMap());
    const rendered = render(entries);
    const [outer = "", lookup = ""] = rendered.split("(SELECT ");
    // The same pattern test as the projection, on the outer row's court.
    expect(outer).toContain(`(d.court ~* '${/^úřad$/iu.source}')`);
    expect(decisionInstanceProjectionSql("d", entries)).toContain(
      `(d.court ~* '${/^úřad$/iu.source}')`,
    );
    // The outer row never names metadata: only the keyed lookup reads it.
    expect(outer).not.toContain("metadata");
    expect(lookup).toContain("stated_instance_decision.metadata");
    expect(lookup).toContain("stated_instance_decision.id = d.id");
  });

  test("a registry without scoped entries looks nothing up", () => {
    const unscoped = flattenCourtWeightEntries(buildMap()).filter(
      (entry) => entry.instance === null,
    );
    expect(render(unscoped)).toBe("NULL::text");
  });
});

describe("courtWeightEntryMatches", () => {
  const scoped = flattenCourtWeightEntries(buildMap()).find(
    (entry) => entry.instance !== null,
  );

  test("a scoped entry needs its pattern and its instance", () => {
    if (scoped === undefined) {
      throw new Error("the map holds a scoped entry");
    }
    expect(
      courtWeightEntryMatches(scoped, "Úřad", DECISION_INSTANCE.SECOND),
    ).toBe(true);
    expect(
      courtWeightEntryMatches(scoped, "Úřad", DECISION_INSTANCE.FIRST),
    ).toBe(false);
    expect(courtWeightEntryMatches(scoped, "Úřad", null)).toBe(false);
    expect(
      courtWeightEntryMatches(scoped, "Jiný úřad", DECISION_INSTANCE.SECOND),
    ).toBe(false);
  });
});

describe("flattenCourtWeightEntries", () => {
  test("empty map → no entries", () => {
    expect(flattenCourtWeightEntries(new Map())).toEqual([]);
  });

  test("flattens entries across every country, sorted by tier descending", () => {
    const flattened = flattenCourtWeightEntries(buildMap());
    expect(flattened).toHaveLength(5);
    expect(flattened.map((e) => e.tier)).toEqual([4, 3, 3, 1, 1]);
    // Within one pattern the scoped row precedes the row for any instance.
    expect(flattened.slice(3).map((e) => e.instance)).toEqual([
      DECISION_INSTANCE.SECOND,
      null,
    ]);
    // Both country's entries are present, not just the first country's.
    expect(flattened.map((e) => e.tierLabel)).toContain("constitutional");
    expect(flattened.filter((e) => e.tierLabel === "supreme")).toHaveLength(2);
  });

  test("ties break by country then pattern, so the order is total", () => {
    // Same tier in both jurisdictions: without a tie-break the winner would
    // be whichever country the map happened to hold first.
    const flattened = flattenCourtWeightEntries(buildMap());
    const supreme = flattened.filter((e) => e.tierLabel === "supreme");
    expect(supreme.map((e) => e.country)).toEqual(["CZE", "POL"]);
  });
});
