import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";

import {
  resolveUsCourt,
  US_COURT_BY_CANONICAL_NAME,
  US_COURTS,
  type UsCourt,
  type UsCourtTier,
} from "@stll/api-contract/us-courts";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
/**
 * The ranks a court can hold, and the rank a directory court holds by its
 * directory tier. The seed renders its name rows from these
 * (`court-weight-seed.ts`) and stores the directory's id ranks. TypeScript
 * reads the directory; SQL reads the seeded rank table.
 */
import { maxOf, minOf } from "@stll/collections";

import {
  HIGHEST_COURT_TIER,
  LOWEST_COURT_TIER,
} from "@/api/lib/legal-search/rerank";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";

export type CourtRank = { tier: number; tierLabel: string; weight: number };

/**
 * A tier and its weight belong to the label, not to the jurisdiction, so two
 * countries cannot spell the same rank with different numbers.
 */
export const RANK = {
  constitutional: { tier: 4, tierLabel: "constitutional", weight: 10 },
  supreme: { tier: 3, tierLabel: "supreme", weight: 8 },
  regional: { tier: 2, tierLabel: "regional", weight: 4 },
  appeal: { tier: 2, tierLabel: "appeal", weight: 5 },
  "procurement-review": { tier: 1, tierLabel: "procurement-review", weight: 3 },
  district: { tier: 1, tierLabel: "district", weight: 2 },
  administrative: { tier: 1, tierLabel: "administrative", weight: 3 },
  "administrative-labour": {
    tier: 1,
    tierLabel: "administrative-labour",
    weight: 3,
  },
  special: { tier: 1, tierLabel: "special", weight: 3 },
  // An authority that decides a remedy against its own first-instance
  // decisions: ÚOHS first instance ties district courts, rozklad sits
  // between district and regional.
  "authority-second-instance": {
    tier: 1,
    tierLabel: "authority-second-instance",
    weight: 3,
  },
  "authority-first-instance": {
    tier: 1,
    tierLabel: "authority-first-instance",
    weight: 2,
  },
  // A body that is not a court of record (a tribunal, board or commission,
  // or an attorney general's opinions): below every court, with the unranked.
  "non-court": { tier: 1, tierLabel: "non-court", weight: 1 },
} as const satisfies Record<string, CourtRank>;

/**
 * The rank a United States court of record holds by its directory tier. A
 * special court (claims, tax, land, a tribal special court) hears cases at
 * first instance, so it ranks as a trial court; a special court that hears
 * appeals is filed in the appellate tier by the directory.
 */
export const US_TIER_RANK = {
  supreme: RANK.supreme,
  appellate: RANK.appeal,
  trial: RANK.district,
  special: RANK.district,
} as const satisfies Record<UsCourtTier, (typeof RANK)[keyof typeof RANK]>;

/**
 * The rank of a United States directory entry: a court of record holds its
 * tier's rank, and a tribunal, board or commission, or an attorney general's
 * opinions rank below every court.
 */
export const usDirectoryRank = ({
  classification,
  tier,
}: Pick<UsCourt, "classification" | "tier">): CourtRank => {
  switch (classification) {
    case "court":
      return US_TIER_RANK[tier];
    case "tribunal":
    case "attorney-general":
      return RANK["non-court"];
    default:
      classification satisfies never;
      return panic("Unknown United States court classification");
  }
};

/** The rank of a court nobody ranks: the bottom tier and the default weight. */
export const UNRANKED_COURT_RANK = {
  tier: LOWEST_COURT_TIER,
  weight: 1,
} as const;

/** The weight of the highest rank: the top of the standing scale. */
export const HIGHEST_COURT_WEIGHT = maxOf(
  Object.values(RANK).map(({ weight }) => weight),
);

/**
 * Each tier's weights, from the lowest to the highest rank it holds; the
 * bottom tier also holds the unranked weight. Every tier's weights lie above
 * the tier below's (`court-ranks.test.ts`), so a weight names its tier.
 */
export const COURT_TIER_WEIGHT_BANDS: readonly {
  tier: number;
  lowest: number;
  highest: number;
}[] = [
  ...Map.groupBy(
    [...Object.values(RANK), UNRANKED_COURT_RANK],
    ({ tier }) => tier,
  ),
]
  .map(([tier, ranks]) => ({
    tier,
    lowest: minOf(ranks.map(({ weight }) => weight)),
    highest: maxOf(ranks.map(({ weight }) => weight)),
  }))
  .toSorted((left, right) => right.tier - left.tier);

/**
 * How far a weight can lift a court above its tier's floor: half the step
 * between two tiers, so weight orders courts within a tier and never carries
 * one past the tier above.
 */
const WITHIN_TIER_SPAN = 1 / (2 * (HIGHEST_COURT_TIER - LOWEST_COURT_TIER));

const tierFloor = (tier: number) =>
  (tier - LOWEST_COURT_TIER) / (HIGHEST_COURT_TIER - LOWEST_COURT_TIER);

/** The band a weight falls in: the highest tier whose lowest weight it reaches. */
const bandOf = (weight: number) =>
  COURT_TIER_WEIGHT_BANDS.find(({ lowest }) => weight >= lowest) ??
  COURT_TIER_WEIGHT_BANDS.at(-1) ??
  panic("The court ranks declare no tier");

/**
 * A decision's standing from its court's weight, on [0, 1]: its tier's floor,
 * evenly spaced from 0 for the bottom tier to 1 for the top one, plus the
 * weight's place within its tier's weights times half a tier step:
 *
 *   courtStanding(w) = (t - 1) / 3 + ((w - lowest_t) / (highest_t - lowest_t)) / 6
 *
 * So the tiers keep their spacing (a supreme court stands where its tier
 * puts it, whatever its weight), and weight orders courts inside a tier: an
 * authority's second instance above its first, a district court above an
 * unranked one. A tier holding one weight adds nothing. Clamping keeps a
 * registry row outside the declared ranks inside its band, and the top tier
 * holds one weight, so the bound the pagination early-stop reads stays 1.
 * `courtStandingSql` is the same arithmetic in SQL.
 */
export const courtStanding = (weight: number): number => {
  const { tier, lowest, highest } = bandOf(weight);
  const place =
    highest === lowest
      ? 0
      : Math.min(Math.max((weight - lowest) / (highest - lowest), 0), 1);
  return tierFloor(tier) + place * WITHIN_TIER_SPAN;
};

const literal = (value: number) => sql.raw(String(value));

/**
 * `courtStanding` in SQL over a weight expression: one CASE branch per band,
 * from the top tier down, as `bandOf` searches. Every constant is a float
 * literal so integer weights do not divide to zero.
 */
export const courtStandingSql = (weight: SQL): SQL => {
  const branch = ({
    tier,
    lowest,
    highest,
  }: (typeof COURT_TIER_WEIGHT_BANDS)[number]) => {
    const floor = literal(tierFloor(tier));
    return highest === lowest
      ? sql`${floor}::float8`
      : sql`(${floor}::float8 + LEAST(GREATEST((${weight} - ${literal(lowest)})::float8 / ${literal(highest - lowest)}::float8, 0::float8), 1::float8) * ${literal(WITHIN_TIER_SPAN)}::float8)`;
  };
  const bottom =
    COURT_TIER_WEIGHT_BANDS.at(-1) ?? panic("The court ranks declare no tier");
  return sql`(${sqlCaseFragment({
    branches: COURT_TIER_WEIGHT_BANDS.slice(0, -1).map(
      (band) =>
        sql`WHEN ${weight} >= ${literal(band.lowest)} THEN ${branch(band)}`,
    ),
    fallback: branch(bottom),
  })})`;
};

/**
 * The rank of an accepted United States court, by its exact directory id, or
 * null for an id the directory does not accept.
 */
export const usCourtRank = (courtId: string): CourtRank | null => {
  const resolution = resolveUsCourt(courtId);
  return resolution.type === "accepted"
    ? usDirectoryRank(resolution.court)
    : null;
};

/** Every accepted directory id, including ids holding the unranked values. */
export const usCourtDirectoryRankRows = () =>
  US_COURTS.map((court) => ({
    country: "USA",
    courtId: court.id,
    tier: usDirectoryRank(court).tier,
    weight: usDirectoryRank(court).weight,
  }));

/**
 * The rank of the accepted United States court stored under exactly this
 * canonical name, or null. For a reader that holds only the name (a court
 * facet bucket): the write boundary stores a directory court under its
 * canonical name, and the directory's canonical names are unique.
 */
export const usCourtRankByCanonicalName = (court: string): CourtRank | null => {
  const directoryCourt = US_COURT_BY_CANONICAL_NAME.get(court);
  return directoryCourt === undefined ? null : usDirectoryRank(directoryCourt);
};

/** What a rank lookup yields: the stored tier or weight, or the weight's standing. */
export type RankField = "tier" | "weight" | "standing";

/** A stored rank row's value for `field`, over the row's alias. */
const rankFieldSql = (alias: string, field: RankField): SQL =>
  field === "standing"
    ? courtStandingSql(sql.raw(`${alias}.weight`))
    : sql.raw(`${alias}.${field}`);

/** The unranked rank's value for `field`. */
const unrankedRankValue = (field: RankField): number =>
  field === "standing"
    ? courtStanding(UNRANKED_COURT_RANK.weight)
    : UNRANKED_COURT_RANK[field];

/**
 * The stored directory rank for a court id. The composite primary key makes
 * each lookup unique and indexed; the seed migration keeps it aligned with
 * `usCourtRank`.
 *
 * A NULL or unaccepted id takes the fallback, the unranked rank: never a name
 * pattern and never another jurisdiction's rank. The write boundary admits
 * accepted ids only, so a stored row reaches the fallback only through corruption
 * or directory drift; `decisionCourtWeight` gives the same row the same rank
 * in TypeScript and reports it.
 */
export const usCourtRankSql = (courtIdColumn: string, field: RankField): SQL =>
  sql`COALESCE((SELECT ${rankFieldSql("r", field)} FROM case_law_court_directory_ranks r WHERE r.country = 'USA' AND r.court_id = ${sql.raw(courtIdColumn)}), ${sql.raw(String(unrankedRankValue(field)))})`;
