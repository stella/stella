/**
 * Which case-law jurisdictions share one physical corpus index.
 *
 * From generation `CASE_LAW_INDEX_GROUPING_FROM_GENERATION` on, a case-law
 * index id is `<generation>_<group>` rather than `<generation>_<country>`:
 * every country of a group projects into, and is queried from, the same
 * index. Earlier generations keep one index per country.
 *
 * The mapping is declared once here and rendered into SQL by
 * `caseLawIndexIdSql`, so the TypeScript id and the id Postgres derives in
 * queries and in the projection trigger come from the same declaration.
 * `case-law-index-groups.db.test.ts` proves the three renderings (TypeScript,
 * this fragment, and the migration's `case_law_corpus_index_id` function)
 * agree executably.
 *
 * The mapping is per generation. `CASE_LAW_INDEX_GROUP_OF` is the one every
 * generation is created with; `CASE_LAW_INDEX_GROUP_REHOMES` moves a
 * jurisdiction to another group from a later generation on. A generation that
 * exists keeps the group it was created with, so its index ids, fingerprints
 * and digests never move; the new group is built beside it and served only
 * through the gated flip (`case-law-serving-flip.ts`).
 */

import type { SQL, SQLWrapper } from "drizzle-orm";
import { sql } from "drizzle-orm";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { PROVISION_LINK_CAPABILITIES } from "@stll/api-contract/provision-link-capability";

type GroupName<J extends CaseLawJurisdiction> =
  Lowercase<J> | `${string}_${string}`;

/**
 * Index group of every declared jurisdiction in the generations that were
 * created with it. Total over `CaseLawJurisdiction`: a new jurisdiction does
 * not compile until it is placed here.
 *
 * A group name is either the jurisdiction's own lowercase code (an index of
 * its own) or contains an underscore (an index shared by several
 * jurisdictions). A country outside this map falls back to its own lowercase
 * code, and a country code holds letters only, so a fallback can never name
 * a declared group: the two kinds of id share one namespace by construction.
 */
export const CASE_LAW_INDEX_GROUP_OF = {
  AUT: "aut",
  BRA: "bra",
  COE: "coe",
  CZE: "cs_sk",
  ESP: "esp",
  EU: "eu",
  GBR: "gbr",
  HUN: "hun",
  ITA: "ita",
  POL: "pol",
  SVK: "cs_sk",
  USA: "usa",
} as const satisfies {
  [J in CaseLawJurisdiction]: GroupName<J>;
};

/**
 * Jurisdictions that move to a group of their own from a later generation on.
 * The generations before keep `CASE_LAW_INDEX_GROUP_OF`, which is what lets
 * the new group be built beside the serving one and switched to by a gated
 * flip instead of by a deploy.
 */
export const CASE_LAW_INDEX_GROUP_REHOMES = {
  CZE: { group: "cze", fromGeneration: 9 },
} as const satisfies {
  [J in CaseLawJurisdiction]?: {
    group: GroupName<J>;
    fromGeneration: number;
  };
};

type RehomedJurisdiction = keyof typeof CASE_LAW_INDEX_GROUP_REHOMES;

export type CaseLawIndexGroup =
  | (typeof CASE_LAW_INDEX_GROUP_OF)[CaseLawJurisdiction]
  | (typeof CASE_LAW_INDEX_GROUP_REHOMES)[RehomedJurisdiction]["group"];

/** Groups that join generation-wide reads and proofs through enrollment. */
export const CASE_LAW_INDEX_GROUPS_REQUIRE_ENROLLMENT: readonly CaseLawIndexGroup[] =
  ["coe", "esp", "ita"];

/**
 * Group contracts beyond the generation's own manifest. A group under one of
 * these is created with an effective index configuration derived from, but
 * not equal to, the manifest's, and is enrolled and attested per group
 * (`corpus-index-group-contract.ts`).
 */
const CORPUS_INDEX_GROUP_CONTRACT_VERSIONS = [
  "court_partition_v1",
  "provision_keys_v1",
] as const;

export type CorpusIndexGroupContractVersion =
  (typeof CORPUS_INDEX_GROUP_CONTRACT_VERSIONS)[number];

/**
 * The contracts a group enrollment row may record: a group contract, or
 * `base` for a group under its manifest's contract that was declared after
 * the generation was created and is enrolled once its index exists.
 */
export const CORPUS_INDEX_ENROLLMENT_CONTRACTS = [
  "base",
  ...CORPUS_INDEX_GROUP_CONTRACT_VERSIONS,
] as const;

/**
 * The contract each case-law index group is created under, until
 * `CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES` moves it. Total, so a new group
 * answers explicitly: `base` keeps the manifest's configuration exactly,
 * which is what every group that existed before a group contract did.
 */
export const CASE_LAW_INDEX_GROUP_CONTRACT_OF = {
  aut: "base",
  bra: "base",
  coe: "base",
  cs_sk: "base",
  cze: "provision_keys_v1",
  esp: "base",
  eu: "base",
  gbr: "base",
  hun: "base",
  ita: "base",
  pol: "base",
  usa: "court_partition_v1",
} as const satisfies Record<
  CaseLawIndexGroup,
  "base" | CorpusIndexGroupContractVersion
>;

// A newly supported jurisdiction must have a provision contract on its
// latest group. Existing generations keep the schema they were built with.
type RecordedProvisionGroup = {
  [
    J in CaseLawJurisdiction
  ]: (typeof PROVISION_LINK_CAPABILITIES)[J]["type"] extends "supported"
    ? J extends RehomedJurisdiction
      ? (typeof CASE_LAW_INDEX_GROUP_REHOMES)[J]["group"]
      : (typeof CASE_LAW_INDEX_GROUP_OF)[J]
    : never;
}[CaseLawJurisdiction];

type ProvisionContractChange = {
  [
    G in
      | RecordedProvisionGroup
      | "usa" as (typeof CASE_LAW_INDEX_GROUP_CONTRACT_OF)[G] extends "provision_keys_v1"
      ? never
      : G
  ]: {
    contract: "provision_keys_v1";
    fromGeneration: number;
  };
};

/**
 * Groups created under another contract from a later generation on. The
 * generations before keep `CASE_LAW_INDEX_GROUP_CONTRACT_OF`, so their
 * configurations and effective digests never move.
 *
 * `usa` drops its court partition from v13: that manifest partitions by
 * passage kind itself, and a court partition on top would only cut each
 * kind's splits smaller. It carries provision keys instead.
 */
export const CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES = {
  usa: { contract: "provision_keys_v1", fromGeneration: 13 },
  cs_sk: { contract: "provision_keys_v1", fromGeneration: 14 },
} as const satisfies ProvisionContractChange;

type ContractOf = typeof CASE_LAW_INDEX_GROUP_CONTRACT_OF;
type ContractChanges = typeof CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES;

/** Every group under `provision_keys_v1` in some generation. */
type ProvisionKeysGroup =
  | {
      [G in keyof ContractOf]: ContractOf[G] extends "provision_keys_v1"
        ? G
        : never;
    }[keyof ContractOf]
  | {
      [
        G in keyof ContractChanges
      ]: ContractChanges[G]["contract"] extends "provision_keys_v1" ? G : never;
    }[keyof ContractChanges];

/**
 * Where a group under `provision_keys_v1` takes its decisions' keys from: the
 * provision links recorded for each decision, or the US reader over the
 * decision's own text, which needs no stored row. Total over those groups, so
 * a group that gains the field states its source.
 */
const CASE_LAW_PROVISION_KEY_SOURCE_OF = {
  cze: "recorded_links",
  cs_sk: "recorded_links",
  usa: "us_code_reader",
} as const satisfies {
  [G in ProvisionKeysGroup]: G extends RecordedProvisionGroup
    ? "recorded_links"
    : "us_code_reader";
};

type ProvisionKeySourceKind =
  (typeof CASE_LAW_PROVISION_KEY_SOURCE_OF)[ProvisionKeysGroup];

const hasProvisionKeySource = (
  group: CaseLawIndexGroup,
): group is ProvisionKeysGroup =>
  Object.hasOwn(CASE_LAW_PROVISION_KEY_SOURCE_OF, group);

/** The group's key source, or null for a group that never carries keys. */
export const caseLawIndexGroupProvisionKeySource = (
  group: CaseLawIndexGroup,
): ProvisionKeySourceKind | null =>
  hasProvisionKeySource(group) ? CASE_LAW_PROVISION_KEY_SOURCE_OF[group] : null;

const changesContract = (
  group: CaseLawIndexGroup,
): group is keyof typeof CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES =>
  Object.hasOwn(CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES, group);

/** The contract of an index group in the grouped generation of this order. */
export const caseLawIndexGroupContractAt = (
  order: number,
  group: CaseLawIndexGroup,
): "base" | CorpusIndexGroupContractVersion => {
  if (changesContract(group)) {
    const change = CASE_LAW_INDEX_GROUP_CONTRACT_CHANGES[group];
    if (order >= change.fromGeneration) {
      return change.contract;
    }
  }
  return CASE_LAW_INDEX_GROUP_CONTRACT_OF[group];
};

/** First case-law generation whose physical indexes are per group. */
export const CASE_LAW_INDEX_GROUPING_FROM_GENERATION = 3;

const isCaseLawJurisdictionKey = (
  value: string,
): value is CaseLawJurisdiction =>
  Object.hasOwn(CASE_LAW_INDEX_GROUP_OF, value);

const isRehomedJurisdiction = (
  value: CaseLawJurisdiction,
): value is RehomedJurisdiction =>
  Object.hasOwn(CASE_LAW_INDEX_GROUP_REHOMES, value);

const DECLARED_JURISDICTIONS: readonly CaseLawJurisdiction[] = Object.keys(
  CASE_LAW_INDEX_GROUP_OF,
).filter(isCaseLawJurisdictionKey);

/**
 * The group of a jurisdiction in the grouped case-law generation of this
 * order. An order below the rehome's keeps the group the generation was
 * created with.
 */
const groupOfJurisdictionAt = (
  order: number,
  jurisdiction: CaseLawJurisdiction,
): CaseLawIndexGroup => {
  if (isRehomedJurisdiction(jurisdiction)) {
    const rehome = CASE_LAW_INDEX_GROUP_REHOMES[jurisdiction];
    if (order >= rehome.fromGeneration) {
      return rehome.group;
    }
  }
  return CASE_LAW_INDEX_GROUP_OF[jurisdiction];
};

/**
 * Group names in declaration order, each once, across every generation: the
 * groups a generation was created with, then the groups jurisdictions were
 * rehomed to.
 */
export const CASE_LAW_INDEX_GROUP_NAMES: readonly CaseLawIndexGroup[] = [
  ...new Set<CaseLawIndexGroup>([
    ...DECLARED_JURISDICTIONS.map(
      (jurisdiction) => CASE_LAW_INDEX_GROUP_OF[jurisdiction],
    ),
    ...DECLARED_JURISDICTIONS.filter(isRehomedJurisdiction).map(
      (jurisdiction) => CASE_LAW_INDEX_GROUP_REHOMES[jurisdiction].group,
    ),
  ]),
];

export const isCaseLawIndexGroup = (
  value: string,
): value is CaseLawIndexGroup =>
  CASE_LAW_INDEX_GROUP_NAMES.some((group) => group === value);

/**
 * Group name to every jurisdiction that is ever in it, in declaration order.
 * Which of them a given generation holds is `caseLawIndexGroupCountriesAt`.
 */
export const CASE_LAW_INDEX_GROUPS: ReadonlyMap<
  CaseLawIndexGroup,
  readonly CaseLawJurisdiction[]
> = new Map(
  CASE_LAW_INDEX_GROUP_NAMES.map((group) => [
    group,
    DECLARED_JURISDICTIONS.filter(
      (jurisdiction) =>
        CASE_LAW_INDEX_GROUP_OF[jurisdiction] === group ||
        (isRehomedJurisdiction(jurisdiction) &&
          CASE_LAW_INDEX_GROUP_REHOMES[jurisdiction].group === group),
    ),
  ]),
);

/**
 * Lowercase index group of a country in the grouped generation of this order;
 * its own code when unlisted.
 */
export const caseLawIndexGroupAt = (order: number, country: string): string => {
  const canonical = country.toUpperCase();
  return isCaseLawJurisdictionKey(canonical)
    ? groupOfJurisdictionAt(order, canonical)
    : country.toLowerCase();
};

/** The groups the grouped generation of this order has, in declaration order. */
export const caseLawIndexGroupNamesAt = (
  order: number,
): readonly CaseLawIndexGroup[] => [
  ...new Set(
    DECLARED_JURISDICTIONS.map((jurisdiction) =>
      groupOfJurisdictionAt(order, jurisdiction),
    ),
  ),
];

/**
 * Countries an index group holds in the grouped generation of this order; the
 * group's own code when unlisted.
 */
export const caseLawIndexGroupCountriesAt = (
  order: number,
  group: string,
): readonly string[] => {
  if (!isCaseLawIndexGroup(group)) {
    return [group.toUpperCase()];
  }
  return DECLARED_JURISDICTIONS.filter(
    (jurisdiction) => groupOfJurisdictionAt(order, jurisdiction) === group,
  );
};

/**
 * Where a jurisdiction's decisions get their provision keys in the
 * generations whose group contract maps them, or null for a jurisdiction that
 * never carries any. Whether one generation maps them is its contract's
 * answer (`corpusIndexProvisionKeysField`), not this one's.
 */
export const caseLawJurisdictionProvisionKeySource = (
  jurisdiction: string,
): ProvisionKeySourceKind | null => {
  if (!isCaseLawJurisdictionKey(jurisdiction)) {
    return null;
  }
  const rehomed = isRehomedJurisdiction(jurisdiction)
    ? caseLawIndexGroupProvisionKeySource(
        CASE_LAW_INDEX_GROUP_REHOMES[jurisdiction].group,
      )
    : null;
  return (
    rehomed ??
    caseLawIndexGroupProvisionKeySource(CASE_LAW_INDEX_GROUP_OF[jurisdiction])
  );
};

/**
 * Load recorded links only where the jurisdiction supports them. Each
 * generation's contract still decides whether to fingerprint and write them.
 */
export const caseLawJurisdictionReadsProvisionLinks = (
  jurisdiction: string,
): boolean =>
  isCaseLawJurisdictionKey(jurisdiction) &&
  PROVISION_LINK_CAPABILITIES[jurisdiction].type === "supported";

/**
 * The generation-order match the backfill checkpoint's `generation_order`
 * column uses; a generation outside the canonical case-law form yields NULL,
 * and NULL never satisfies the range, so such a generation stays per
 * country.
 */
const CASE_LAW_GENERATION_ORDER_PATTERN = "^case_law_v([1-9][0-9]*)$";

/**
 * Largest generation order the checkpoint's integer column can hold. Past
 * it a digit run is not a case-law generation, for
 * `caseLawCorpusGenerationOrder` and for the fragment below alike; the
 * fragment compares in `numeric`, so a longer run is out of range rather
 * than a cast error.
 */
export const POSTGRES_INTEGER_MAX = 2_147_483_647;

/**
 * The index id as a SQL expression over a generation and a country, the same
 * mapping `corpusIndexId` applies. Constants are inlined with `sql.raw` (they
 * come from the declaration above, never from input) so the same text serves
 * as a function body in DDL, where bind parameters do not exist.
 */
export const caseLawIndexIdSql = (
  generation: SQLWrapper,
  country: SQLWrapper,
): SQL => {
  const order = sql`substring(${generation} from ${sql.raw(`'${CASE_LAW_GENERATION_ORDER_PATTERN}'`)})::numeric`;
  const groupArms = sql.join(
    DECLARED_JURISDICTIONS.map((jurisdiction) => {
      const base = sql.raw(`'${CASE_LAW_INDEX_GROUP_OF[jurisdiction]}'`);
      if (!isRehomedJurisdiction(jurisdiction)) {
        return sql`WHEN ${sql.raw(`'${jurisdiction}'`)} THEN ${base}`;
      }
      const rehome = CASE_LAW_INDEX_GROUP_REHOMES[jurisdiction];
      return sql`WHEN ${sql.raw(`'${jurisdiction}'`)} THEN CASE WHEN ${order} >= ${sql.raw(String(rehome.fromGeneration))} THEN ${sql.raw(`'${rehome.group}'`)} ELSE ${base} END`;
    }),
    sql`
    `,
  );
  return sql`CASE
  WHEN ${order}
       BETWEEN ${sql.raw(String(CASE_LAW_INDEX_GROUPING_FROM_GENERATION))}
       AND ${sql.raw(String(POSTGRES_INTEGER_MAX))}
  THEN ${generation} || '_' || CASE upper(${country})
    ${groupArms}
    ELSE lower(${country})
  END
  ELSE ${generation} || '_' || lower(${country})
END`;
};
