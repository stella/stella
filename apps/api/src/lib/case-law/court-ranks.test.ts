import { expect, spyOn, test } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";

import { resolveUsCourt, US_COURTS } from "@stll/api-contract/us-courts";

import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  COURT_TIER_WEIGHT_BANDS,
  courtStanding,
  RANK,
  UNRANKED_COURT_RANK,
  US_TIER_RANK,
  usCourtRank,
  usCourtRankSql,
  usDirectoryRank,
} from "@/api/lib/case-law/court-ranks";
import {
  citingCourtWeight,
  courtTierLabelFromMap,
  courtWeightFromMap,
  decisionCourtWeight,
} from "@/api/lib/case-law/court-weights";
import { logger } from "@/api/lib/observability/logger";

const map = courtWeightMapFromSeed();

const SCOTUS = "Supreme Court of the United States";

test("a directory decision ranks by its court id, whatever its name says", () => {
  const circuit = resolveUsCourt("ca1");
  if (circuit.type !== "accepted") {
    throw new Error("ca1 is not an accepted court");
  }
  expect(circuit.court.tier).toBe("appellate");
  // The registry keeps a name row for the Supreme Court; an id that names
  // the First Circuit still ranks as the First Circuit.
  expect(
    courtWeightFromMap(map, { court: SCOTUS, country: "USA", instance: null }),
  ).toEqual({
    tier: 3,
    weight: 8,
  });
  const decision = {
    court: SCOTUS,
    country: "USA",
    courtId: "ca1",
    instance: null,
  };
  expect(decisionCourtWeight(map, decision)).toEqual({
    type: "ranked",
    tier: 2,
    weight: 5,
  });
  expect(citingCourtWeight(map, decision)).toBe(5);
  expect(usCourtRank("scotus")).toEqual({
    tier: 3,
    tierLabel: "supreme",
    weight: 8,
  });
});

test("a directory decision without an accepted court id is unranked and reported, never ranked by name", () => {
  const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    const malformed = [null, "test", "Scotus", "unknown-court"];
    for (const courtId of malformed) {
      // By name the registry would rank this court supreme.
      const decision = {
        court: SCOTUS,
        country: "USA",
        courtId,
        instance: null,
      };
      expect(decisionCourtWeight(map, decision)).toEqual({
        type: "invalid-directory-identity",
        ...UNRANKED_COURT_RANK,
      });
      expect(citingCourtWeight(map, decision)).toBe(UNRANKED_COURT_RANK.weight);
    }
    expect(courtTierLabelFromMap(map, "Supreme Court of Nowhere", "USA")).toBe(
      "other",
    );
    expect(
      warn.mock.calls.map(([message, fields]) => [message, fields]),
    ).toEqual([
      ...malformed.flatMap((courtId) =>
        Array.from({ length: 2 }, () => [
          "case_law.court_rank.invalid_directory_identity",
          {
            country: "USA",
            lookup: "court_id",
            "court.identity": courtId ?? "none",
            effect: "unranked",
          },
        ]),
      ),
      [
        "case_law.court_rank.invalid_directory_identity",
        {
          country: "USA",
          lookup: "court_name",
          "court.identity": "Supreme Court of Nowhere",
          effect: "unranked",
        },
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
});

test("the directory rank SQL uses a keyed lookup without directory-size parameters", () => {
  const dialect = new PgDialect();
  const weight = dialect.sqlToQuery(usCourtRankSql("d.court_id", "weight"));
  const tier = dialect.sqlToQuery(usCourtRankSql("d.court_id", "tier"));
  for (const [field, rendered] of [
    ["weight", weight],
    ["tier", tier],
  ] as const) {
    expect(rendered.params).toEqual([]);
    expect(rendered.sql).toContain("case_law_court_directory_ranks");
    expect(rendered.sql).toContain("r.country = 'USA'");
    expect(rendered.sql).toContain("r.court_id = d.court_id");
    expect(rendered.sql).toContain(`r.${field}`);
    expect(rendered.sql).not.toContain("scotus");
    expect(rendered.sql.length).toBeLessThan(400);
  }
  expect(weight.sql).toEndWith(`, ${UNRANKED_COURT_RANK.weight})`);
  expect(tier.sql).toEndWith(`, ${UNRANKED_COURT_RANK.tier})`);
});

test("each tier's weights lie above every lower tier's, so a weight names its tier", () => {
  const bands = COURT_TIER_WEIGHT_BANDS.toSorted(
    (left, right) => left.tier - right.tier,
  );
  for (const [index, band] of bands.entries()) {
    const below = bands[index - 1];
    if (below !== undefined) {
      expect(band.lowest, `tier ${String(band.tier)}`).toBeGreaterThan(
        below.highest,
      );
    }
  }
  for (const rank of [...Object.values(RANK), UNRANKED_COURT_RANK]) {
    const band = COURT_TIER_WEIGHT_BANDS.find(
      ({ lowest }) => rank.weight >= lowest,
    );
    expect(band?.tier, JSON.stringify(rank)).toBe(rank.tier);
  }
  // The top tier holds one weight, so the highest standing is exactly 1.
  const top = bands.at(-1);
  expect(top?.lowest).toBe(top?.highest);
});

test("no United States entry that is not a court outranks a court in its tier", () => {
  const ranked = US_COURTS.map((court) => ({
    court,
    rank: usDirectoryRank(court),
  }));
  const nonCourts = ranked.filter(
    ({ court }) => court.classification !== "court",
  );
  const courts = ranked.filter(({ court }) => court.classification === "court");
  // Both kinds are present, and each entry that is not a court shares its
  // tier with courts, so the comparison below is not vacuous.
  expect(nonCourts.length).toBeGreaterThan(0);
  for (const nonCourt of nonCourts) {
    expect(
      courts.some(({ rank }) => rank.tier === nonCourt.rank.tier),
      nonCourt.court.id,
    ).toBe(true);
  }
  // Below every court of record, in its own tier and in any other: its
  // standing lies under the lowest court's.
  const lowestCourtStanding = Math.min(
    ...courts.map(({ rank }) => courtStanding(rank.weight)),
  );
  for (const nonCourt of nonCourts) {
    expect(courtStanding(nonCourt.rank.weight), nonCourt.court.id).toBeLessThan(
      lowestCourtStanding,
    );
  }
  // A special court of record ranks with the trial courts.
  for (const { court, rank } of courts) {
    if (court.tier === "special") {
      expect(rank, court.id).toEqual(US_TIER_RANK.trial);
    }
  }
});

test("tiers keep their spacing and weight orders courts only within a tier", () => {
  const standing = (rank: { weight: number }) => courtStanding(rank.weight);
  // Tier floors, as the tier term spaced them.
  expect(standing(UNRANKED_COURT_RANK)).toBe(0);
  expect(standing(RANK.regional)).toBeCloseTo(1 / 3, 12);
  expect(standing(RANK.supreme)).toBeCloseTo(2 / 3, 12);
  expect(standing(RANK.constitutional)).toBe(1);
  // Within a tier, by weight, never reaching the tier above.
  expect(standing(RANK["authority-second-instance"])).toBeGreaterThan(
    standing(RANK["authority-first-instance"]),
  );
  expect(standing(RANK["authority-first-instance"])).toBe(
    standing(RANK.district),
  );
  expect(standing(RANK.district)).toBeGreaterThan(
    standing(UNRANKED_COURT_RANK),
  );
  expect(standing(RANK.appeal)).toBeGreaterThan(standing(RANK.regional));
  for (const rank of Object.values(RANK)) {
    expect(standing(rank), rank.tierLabel).toBeLessThan(
      (rank.tier - 1) / 3 + 1 / 3,
    );
  }
  // A weight outside the declared ranks stays inside [0, 1].
  expect(courtStanding(0)).toBe(0);
  expect(courtStanding(99)).toBe(1);
  expect(courtStanding(7)).toBeLessThan(standing(RANK.supreme));
});
