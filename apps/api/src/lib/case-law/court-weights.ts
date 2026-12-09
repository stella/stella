/**
 * Court weight loader with in-memory cache: the seeded per-jurisdiction rank
 * table, compiled once a minute. The cache is per source; the public corpus
 * and the local one each own an instance (`public-case-law-config.ts`,
 * `local-case-law-config.ts`).
 */
import { type SQL, sql } from "drizzle-orm";

import type { CourtTierLabel } from "@stll/api-contract/case-law-court-tiers";
import {
  DECISION_INSTANCE,
  DECISION_INSTANCE_METADATA_KEY,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";
import { Temporal } from "@stll/time";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import type { CourtWeightRow } from "@/api/lib/case-law/case-law-config-read";
import {
  type CourtRank,
  courtStanding,
  type RankField,
  UNRANKED_COURT_RANK,
  usCourtRank,
  usCourtRankByCanonicalName,
  usCourtRankSql,
} from "@/api/lib/case-law/court-ranks";
import { courtTierLabel } from "@/api/lib/case-law/court-tiers";
import {
  COURT_DIRECTORY_JURISDICTIONS,
  type CourtDirectoryJurisdiction,
  isCourtDirectoryJurisdiction,
} from "@/api/lib/case-law/decision-court-id-sql";
import { logger } from "@/api/lib/observability/logger";
import {
  SQL_NULL,
  sqlCaseExpression,
  sqlCaseFragment,
} from "@/api/lib/sql-case-expression";
import { withTimeout } from "@/api/lib/with-timeout";

// -- Types ---------------------------------------------------------------

export type CourtWeightEntry = {
  /** The jurisdiction that ranks this court; part of the precedence order. */
  country: string;
  pattern: RegExp;
  /**
   * The decision instance the entry ranks, or null for a court at any
   * instance, stated or not. A scoped entry never ranks a decision whose
   * instance is unstated.
   */
  instance: DecisionInstance | null;
  tier: number;
  tierLabel: string;
  weight: number;
};

/** Country code → compiled weight entries. */
export type CourtWeightMap = Map<string, CourtWeightEntry[]>;

/**
 * Code-unit order over a country code or a pattern source. Deliberately not a
 * collator: these are identifiers, and a locale-sensitive comparison would
 * make a decision's rank depend on the reader's language, which is the drift
 * this order exists to remove. It also matches Postgres's `ORDER BY` under
 * the C collation the ASCII country codes and patterns fall back to.
 */
const compareCode = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

/** A single-quoted SQL literal; the registry is operator-seeded, not input. */
const sqlLiteral = (value: string): string =>
  `'${value.replaceAll("'", "''")}'`;

/**
 * An instance-scoped entry before the entry for any instance, so a decision
 * that states its instance takes the scoped rank; then code-unit order.
 */
const compareInstance = (
  a: DecisionInstance | null,
  b: DecisionInstance | null,
): number => {
  if (a === b) {
    return 0;
  }
  if (a === null || b === null) {
    return a === null ? 1 : -1;
  }
  return compareCode(a, b);
};

/**
 * The order every lookup resolves in: highest rank first, then the country
 * code, then the pattern, then the instance (a scoped entry before the entry
 * for any instance). `(country, pattern, instance)` is unique in the table, so
 * the order is total — two registries holding the same rows resolve an
 * overlapping pattern the same way whatever order the rows arrived in.
 *
 * That totality is the point. A court name can match patterns from more than
 * one jurisdiction, so without a tie-break the tier a decision got would
 * depend on row order, and a cache refresh could silently re-rank it. Applied
 * to every list a lookup walks, it makes the read's own order irrelevant,
 * which is why `readCourtWeightRowsQuery` does not sort.
 */
export const compareCourtWeightPrecedence = (
  a: CourtWeightEntry,
  b: CourtWeightEntry,
): number =>
  b.tier - a.tier ||
  compareCode(a.country, b.country) ||
  compareCode(a.pattern.source, b.pattern.source) ||
  compareInstance(a.instance, b.instance);

/**
 * Whether an entry ranks a court at a decision instance: its pattern matches
 * the name, and it is the entry for any instance or for exactly this one.
 * `decisionCourtNameWeightSql` and `courtNameWeightSql` render the same test.
 */
export const courtWeightEntryMatches = (
  entry: CourtWeightEntry,
  court: string,
  instance: DecisionInstance | null,
): boolean =>
  entry.pattern.test(court) &&
  (entry.instance === null || entry.instance === instance);

/**
 * The instance a stored decision states, as SQL over its row alias: the
 * pipeline-owned metadata projection `storedDecisionInstanceOf` reads in
 * TypeScript. A code constant, never input.
 */
export const decisionInstanceSql = (decisionAlias: string): string =>
  `${decisionAlias}.metadata->>${sqlLiteral(DECISION_INSTANCE_METADATA_KEY)}`;

/** The column a relation projects a decision's stated instance as. */
export const DECISION_INSTANCE_COLUMN = "decision_instance";

/**
 * A decision's stated instance for a relation to project as
 * `DECISION_INSTANCE_COLUMN`, in place of its whole metadata. It is read only
 * for a court an instance-scoped entry names and NULL for every other, so the
 * common row reads no metadata. Every scoped entry tests its pattern before
 * the instance, so that NULL never changes a rank. A code constant, never
 * input.
 */
export const decisionInstanceProjectionSql = (
  decisionAlias: string,
  entries: readonly CourtWeightEntry[],
): string =>
  `${scopedDecisionInstanceSql(decisionAlias, entries)} AS ${DECISION_INSTANCE_COLUMN}`;

/**
 * The court patterns whose decisions read a stated instance: those of the
 * instance-scoped entries, once each, in registry order. Whatever caches a
 * projected instance keys on them, so a registry that scopes another court
 * never serves an instance read under the old set.
 */
export const scopedDecisionInstancePatterns = (
  entries: readonly CourtWeightEntry[],
): readonly string[] => [
  ...new Set(
    entries
      .filter((entry) => entry.instance !== null)
      .map((entry) => entry.pattern.source),
  ),
];

/** Every value a stated instance may take, as a SQL list. */
const STATED_INSTANCE_VALUES_SQL = Object.values(DECISION_INSTANCE)
  .map(sqlLiteral)
  .join(", ");

/** Whether the aliased decision's court is one the scoped patterns name. */
const scopedCourtTestSql = (
  decisionAlias: string,
  scopedPatterns: readonly string[],
): string =>
  `(${scopedPatterns
    .map((pattern) => `${decisionAlias}.court ~* ${sqlLiteral(pattern)}`)
    .join(" OR ")})`;

/**
 * The value `decisionInstanceProjectionSql` projects, unnamed: a
 * `DecisionInstance` or NULL. A stored value outside the enum states no
 * instance, as `storedDecisionInstanceOf` reads it.
 */
export const scopedDecisionInstanceSql = (
  decisionAlias: string,
  entries: readonly CourtWeightEntry[],
): string => {
  const scopedPatterns = scopedDecisionInstancePatterns(entries);
  const stated = decisionInstanceSql(decisionAlias);
  return scopedPatterns.length === 0
    ? `${SQL_NULL}::text`
    : `CASE WHEN ${scopedCourtTestSql(decisionAlias, scopedPatterns)} AND ${stated} IN (${STATED_INSTANCE_VALUES_SQL}) THEN ${stated} END`;
};

/** The alias the instance lookup reads its one decision under. */
const INSTANCE_LOOKUP_ALIAS = "stated_instance_decision";

/**
 * `scopedDecisionInstanceSql` for a read that must stay on the covering index
 * (`case_law_decisions_search_candidate_published_idx`): the outer row is
 * tested on its court alone, which the index holds, and only a row of a
 * scoped court looks its stated instance up in a scalar subquery: a unique
 * point read on id through the search-candidate index. A row of any other court costs nothing beyond the pattern test,
 * and the outer read never names `metadata`, so it keeps its index-only scan.
 * Same patterns, same test and same values as `scopedDecisionInstanceSql`.
 */
export const scopedDecisionInstanceLookupSql = (
  decisionAlias: string,
  entries: readonly CourtWeightEntry[],
): SQL<DecisionInstance | null> => {
  const scopedPatterns = scopedDecisionInstancePatterns(entries);
  if (scopedPatterns.length === 0) {
    return sql<null>`${sql.raw(SQL_NULL)}::text`;
  }
  const stated = decisionInstanceSql(INSTANCE_LOOKUP_ALIAS);
  return sql<DecisionInstance | null>`CASE WHEN ${sql.raw(
    scopedCourtTestSql(decisionAlias, scopedPatterns),
  )} THEN (SELECT ${sql.raw(
    `CASE WHEN ${stated} IN (${STATED_INSTANCE_VALUES_SQL}) THEN ${stated} END`,
  )} FROM ${publishedCaseLawDecisions} AS ${sql.raw(INSTANCE_LOOKUP_ALIAS)} WHERE ${sql.raw(
    `${INSTANCE_LOOKUP_ALIAS}.id = ${decisionAlias}.id`,
  )}) END`;
};

/**
 * The instance column for a reader that holds a court name and no decision
 * (a facet bucket, a catalog entry): only the entries for any instance rank
 * it, exactly as `courtWeightEntryMatches` ranks a null instance.
 */
export const NO_DECISION_INSTANCE_SQL = SQL_NULL;

/** SQL references to the decision columns a name rank reads. */
export type CourtNameColumns = {
  courtColumn: string;
  /**
   * The decision's stated instance (`decisionInstanceSql`), or
   * `NO_DECISION_INSTANCE_SQL` for a reader that holds no decision.
   */
  instanceColumn: string;
};

/**
 * The SQL test `courtWeightEntryMatches` makes: the pattern first, so a court
 * no scoped entry names never reads the instance.
 */
export const courtWeightEntryMatchSql = (
  entry: CourtWeightEntry,
  { courtColumn, instanceColumn }: CourtNameColumns,
): string => {
  const name = `${courtColumn} ~* ${sqlLiteral(entry.pattern.source)}`;
  return entry.instance === null
    ? name
    : `${name} AND ${instanceColumn} = ${sqlLiteral(entry.instance)}`;
};

/**
 * The entries a name rank can match over these columns, in the order given.
 * Without a decision no instance-scoped entry is ever true, so its branch is
 * left out rather than rendered as `NULL = '…'`; the ranks are unchanged.
 */
export const courtWeightEntriesReadableBy = (
  entries: readonly CourtWeightEntry[],
  { instanceColumn }: Pick<CourtNameColumns, "instanceColumn">,
): readonly CourtWeightEntry[] =>
  instanceColumn === NO_DECISION_INSTANCE_SQL
    ? entries.filter((entry) => entry.instance === null)
    : entries;

// -- Cache ---------------------------------------------------------------

const CACHE_TTL_MS = 60_000;

type CourtWeightRows = readonly CourtWeightRow[];

export type LoadCourtWeightsOptions = {
  /**
   * Performs the registry read, given the production one to wrap. Called only
   * when the cache misses, so a caller that times its Postgres work records
   * the query it actually made rather than one per request for a table it
   * read minutes ago. A test supplies rows of its own and never calls it.
   */
  onRead?: (read: () => Promise<CourtWeightRows>) => Promise<CourtWeightRows>;
};

const untimedRead = async (
  read: () => Promise<CourtWeightRows>,
): Promise<CourtWeightRows> => await read();

/**
 * The registry is a few dozen rows, so a read this slow is a degraded
 * database rather than a big answer. A pooled connection the server reaped
 * without an RST never settles the query promise, and a search request
 * awaiting it would hang rather than fail. Bounded, the request fails while
 * the 60 s cache keeps a healthy database to at most one read a minute.
 */
const READ_TIMEOUT_MS = 5000;

const boundedRead = async (
  read: () => Promise<CourtWeightRows>,
): Promise<CourtWeightRows> =>
  await withTimeout(read, {
    label: "court-weight-registry-read",
    timeoutMs: READ_TIMEOUT_MS,
  });

const compileCourtWeightRows = (rows: CourtWeightRows): CourtWeightMap => {
  if (rows.length === 0) {
    // The seed migration inserts the rows, so an empty table is a database
    // that was not migrated. Every court then weighs the default; this line
    // is what makes that visible.
    logger.warn("case_law.court_weights.table_empty", {
      effect: "default_weight_for_every_court",
    });
  }

  const map: CourtWeightMap = new Map();
  for (const row of rows) {
    const storedEntries = map.get(row.country);
    const entries = arrayOrEmpty(storedEntries);
    entries.push({
      country: row.country,
      pattern: new RegExp(row.courtPattern, "iu"),
      instance: row.instance,
      tier: row.tier,
      tierLabel: row.tierLabel,
      weight: row.weight,
    });
    map.set(row.country, entries);
  }

  for (const entries of map.values()) {
    entries.sort(compareCourtWeightPrecedence);
  }
  return map;
};

type CourtWeightRead = () => Promise<CourtWeightRows>;

/** One source's registry, compiled and cached for 60 s. */
export type CourtWeightCache = {
  /** The registry, read through the source's own connection on a miss. */
  load: (options?: LoadCourtWeightsOptions) => Promise<CourtWeightMap>;
  /**
   * The registry for a caller that already holds a connection to the source:
   * a miss runs `read` on it rather than asking the source's pool for a
   * second one. A caller holding a transaction on a small pool must use this;
   * waiting for another connection there can wait on itself.
   */
  loadWithin: (
    read: CourtWeightRead,
    options?: LoadCourtWeightsOptions,
  ) => Promise<CourtWeightMap>;
  /** One country's entries, in the order `load` guarantees. */
  loadForCountry: (country: string) => Promise<CourtWeightEntry[]>;
  /** Drop the cached registry (e.g. after seeding). */
  invalidate: () => void;
};

/**
 * A registry cache over one source's rows. The source decides which database
 * the registry comes from; the cache keeps it to one read a minute and never
 * answers from another source's rows.
 *
 * Concurrent misses share one read. A caller holding no connection may wait
 * on any read in flight. A caller holding one waits only on a read that
 * already has its connection (another holder's), never on one still queued
 * for the pool.
 */
export const createCourtWeightCache = (
  readRows: CourtWeightRead,
): CourtWeightCache => {
  let cached: { map: CourtWeightMap; expiresAt: number } | null = null;
  let pending: {
    promise: Promise<CourtWeightMap>;
    holdsConnection: boolean;
    token: symbol;
  } | null = null;

  const fresh = (): CourtWeightMap | null =>
    cached && Temporal.Now.instant().epochMilliseconds < cached.expiresAt
      ? cached.map
      : null;

  const readAndCache = async (
    read: CourtWeightRead,
    onRead: NonNullable<LoadCourtWeightsOptions["onRead"]>,
  ): Promise<CourtWeightMap> => {
    const map = compileCourtWeightRows(
      await onRead(async () => await boundedRead(read)),
    );
    cached = {
      map,
      expiresAt: Temporal.Now.instant().epochMilliseconds + CACHE_TTL_MS,
    };
    return map;
  };

  const startRead = async (
    read: CourtWeightRead,
    onRead: NonNullable<LoadCourtWeightsOptions["onRead"]>,
    holdsConnection: boolean,
  ): Promise<CourtWeightMap> => {
    const token = Symbol("court-weight-read");
    const promise = readAndCache(read, onRead).finally(() => {
      if (pending?.token === token) {
        pending = null;
      }
    });
    pending = { promise, holdsConnection, token };
    return await promise;
  };

  const load = async ({
    onRead = untimedRead,
  }: LoadCourtWeightsOptions = {}): Promise<CourtWeightMap> =>
    fresh() ?? (await (pending?.promise ?? startRead(readRows, onRead, false)));

  const loadWithin = async (
    read: CourtWeightRead,
    { onRead = untimedRead }: LoadCourtWeightsOptions = {},
  ): Promise<CourtWeightMap> =>
    fresh() ??
    (await (pending?.holdsConnection === true
      ? pending.promise
      : startRead(read, onRead, true)));

  return {
    load,
    loadWithin,
    loadForCountry: async (country) =>
      arrayOrEmpty((await load()).get(country)),
    invalidate: () => {
      cached = null;
      pending = null;
    },
  };
};

// -- Lookup --------------------------------------------------------------

const DEFAULT_WEIGHT = UNRANKED_COURT_RANK.weight;
/** The rank a court nobody ranked carries: the bottom of the pinned scale. */
const DEFAULT_TIER = UNRANKED_COURT_RANK.tier;

type CourtRankValue = { tier: number; weight: number };

type DirectoryCourtRank = {
  byId: (courtId: string) => CourtRankValue | null;
  byCanonicalName: (court: string) => CourtRank | null;
  sql: (courtIdColumn: string, field: RankField) => SQL;
};

/**
 * How a directory jurisdiction ranks its courts: from its court directory, by
 * the stored id, never through the name registry.
 */
const DIRECTORY_COURT_RANK = {
  USA: {
    byId: usCourtRank,
    byCanonicalName: usCourtRankByCanonicalName,
    sql: usCourtRankSql,
  },
} as const satisfies Record<CourtDirectoryJurisdiction, DirectoryCourtRank>;

/** What a name rank reads of a decision. */
export type CourtNameRankInput = {
  court: string;
  /** Omitted for a lookup across every jurisdiction's patterns. */
  country?: string | undefined;
  /**
   * The instance the decision states (`storedDecisionInstanceOf`), or null
   * when it states none or the reader holds no decision.
   */
  instance: DecisionInstance | null;
};

/**
 * Rank a court name at a decision instance: its own jurisdiction's patterns
 * first, then every jurisdiction's in precedence order, then the default for
 * a court nobody ranks. Both passes walk lists `compareCourtWeightPrecedence`
 * ordered, so the first match is a property of the registry's contents and
 * not of the order its rows arrived in.
 */
export const courtWeightFromMap = (
  map: CourtWeightMap,
  { court, country, instance }: CourtNameRankInput,
): { weight: number; tier: number } => {
  const firstMatch = (
    entries: readonly CourtWeightEntry[],
  ): CourtWeightEntry | undefined =>
    entries.find((entry) => courtWeightEntryMatches(entry, court, instance));

  // The cross-jurisdiction pass is flat, not country-by-country: a nested walk
  // takes whichever country the map happens to hold first, which is a row
  // order, not a rank.
  const matched =
    (country === undefined
      ? undefined
      : firstMatch(arrayOrEmpty(map.get(country)))) ??
    firstMatch(flattenCourtWeightEntries(map));

  return matched === undefined
    ? { weight: DEFAULT_WEIGHT, tier: DEFAULT_TIER }
    : { weight: matched.weight, tier: matched.tier };
};

export type DecisionCourt = {
  court: string;
  country: string;
  /** The directory court id, where the decision's jurisdiction stores one. */
  courtId: string | null;
  /** The instance the decision states (`storedDecisionInstanceOf`). */
  instance: DecisionInstance | null;
};

/**
 * A read's rank for a stored court. `invalid-directory-identity` is a
 * directory jurisdiction's row whose id (or, for a name-only reader, name)
 * the directory does not resolve: it holds the unranked rank the SQL ELSE
 * gives the same row, and is never ranked by name.
 */
export type DecisionCourtRank =
  | { type: "ranked"; tier: number; weight: number }
  | { type: "invalid-directory-identity"; tier: number; weight: number };

type InvalidDirectoryIdentity = {
  country: CourtDirectoryJurisdiction;
  lookup: "court_id" | "court_name";
  value: string | null;
};

/**
 * The write boundary admits only accepted ids under their canonical names,
 * but the table CHECK cannot hold a row to the directory, and the directory
 * can move under a stored row. A read meets such a row as one item among
 * valid peers, so it ranks the item unranked and reports it rather than
 * failing the page.
 */
const invalidDirectoryIdentity = ({
  country,
  lookup,
  value,
}: InvalidDirectoryIdentity): DecisionCourtRank => {
  logger.warn("case_law.court_rank.invalid_directory_identity", {
    country,
    lookup,
    "court.identity": value ?? "none",
    effect: "unranked",
  });
  return {
    type: "invalid-directory-identity",
    tier: DEFAULT_TIER,
    weight: DEFAULT_WEIGHT,
  };
};

const directoryCourtRankById = (
  country: CourtDirectoryJurisdiction,
  courtId: string | null,
): DecisionCourtRank => {
  const rank =
    courtId === null ? null : DIRECTORY_COURT_RANK[country].byId(courtId);
  return rank === null
    ? invalidDirectoryIdentity({ country, lookup: "court_id", value: courtId })
    : { type: "ranked", tier: rank.tier, weight: rank.weight };
};

/**
 * Rank a decision's court. A directory jurisdiction's decision is ranked by
 * its stored court id's directory tier, since the id and not the name is its
 * identity; every other decision is ranked by name through the registry,
 * exactly as `courtWeightFromMap` ranks it.
 */
export const decisionCourtWeight = (
  map: CourtWeightMap,
  { court, country, courtId, instance }: DecisionCourt,
): DecisionCourtRank => {
  if (isCourtDirectoryJurisdiction(country)) {
    return directoryCourtRankById(country, courtId);
  }
  const { tier, weight } = courtWeightFromMap(map, {
    court,
    country,
    instance,
  });
  return { type: "ranked", tier, weight };
};

/**
 * A decision's standing in search: `courtStanding` of its court's weight at
 * the instance it states. The TypeScript twin of `decisionCourtStandingSql`.
 */
export const decisionCourtStanding = (
  map: CourtWeightMap,
  decision: DecisionCourt,
): number => courtStanding(decisionCourtWeight(map, decision).weight);

/** Every instance a decision can state, none included. */
const EVERY_DECISION_INSTANCE: readonly (DecisionInstance | null)[] = [
  null,
  ...Object.values(DECISION_INSTANCE),
];

/**
 * The highest standing a decision of this court can hold at any instance, for
 * a bound read before its instance is known: its actual standing is one of
 * these, whatever the registry scopes.
 */
export const decisionCourtStandingAtAnyInstance = (
  map: CourtWeightMap,
  decision: Omit<DecisionCourt, "instance">,
): number =>
  Math.max(
    ...EVERY_DECISION_INSTANCE.map((instance) =>
      decisionCourtStanding(map, { ...decision, instance }),
    ),
  );

/**
 * A court's tier is the same at every instance: an instance-scoped row ranks
 * its court at the tier of the court's row for any instance, and only the
 * weight differs (`court-weight-seed.test.ts` holds the seed to this). So a
 * tier read (a label, a facet, a shelf) ranks over the entries for any
 * instance and never pays for the decision's metadata; a decision's position
 * reads its weight at its stated instance (`decisionCourtWeight`).
 */
export const COURT_TIER_INSTANCE = null;

/** `DecisionCourtRank` without the weight a tier read does not rank by. */
export type DecisionCourtTier =
  | { type: "ranked"; tier: number }
  | { type: "invalid-directory-identity"; tier: number };

/** A decision's court tier: `decisionCourtWeight` at `COURT_TIER_INSTANCE`. */
export const decisionCourtTier = (
  map: CourtWeightMap,
  decision: Omit<DecisionCourt, "instance">,
): DecisionCourtTier => {
  const rank = decisionCourtWeight(map, {
    ...decision,
    instance: COURT_TIER_INSTANCE,
  });
  return rank.type === "ranked"
    ? { type: rank.type, tier: rank.tier }
    : { type: rank.type, tier: rank.tier };
};

/**
 * The weight a citing decision's court lends a citation. A directory
 * jurisdiction's court weighs by id; any other court by name across every
 * jurisdiction's patterns, since citation graphs cross borders, exactly as
 * `courtWeightSql` renders it.
 */
export const citingCourtWeight = (
  map: CourtWeightMap,
  { court, country, courtId, instance }: DecisionCourt,
): number =>
  isCourtDirectoryJurisdiction(country)
    ? directoryCourtRankById(country, courtId).weight
    : courtWeightFromMap(map, { court, instance }).weight;

/**
 * The rank of the directory court stored under exactly this canonical name,
 * for a reader that holds only the name (a facet bucket, a shelf candidate).
 * The write boundary stores a directory court under its canonical name, and
 * canonical names are unique; a name the directory does not carry is
 * reported and has no rank.
 */
export const directoryCourtRankByName = (
  country: CourtDirectoryJurisdiction,
  court: string,
): CourtRank | null => {
  const rank = DIRECTORY_COURT_RANK[country].byCanonicalName(court);
  if (rank === null) {
    invalidDirectoryIdentity({ country, lookup: "court_name", value: court });
  }
  return rank;
};

/**
 * The tier a court name is presented under, for a reader that holds only the
 * name. A directory jurisdiction's name resolves through the directory, and
 * one it does not carry is unranked; any other name takes the registry's
 * precedence rules over the entries for any instance, since the reader holds
 * no decision, then the bucket every unranked court falls into.
 */
export const courtTierLabelFromMap = (
  map: CourtWeightMap,
  court: string,
  country: string,
): CourtTierLabel =>
  courtTierLabel(
    isCourtDirectoryJurisdiction(country)
      ? (directoryCourtRankByName(country, court)?.tier ?? DEFAULT_TIER)
      : courtWeightFromMap(map, {
          court,
          country,
          instance: COURT_TIER_INSTANCE,
        }).tier,
  );

/** SQL references to a decision's court columns. Code constants, never input. */
export type CourtRankColumns = CourtNameColumns & {
  countryColumn: string;
  courtIdColumn: string;
};

type DirectoryCourtRankSqlOptions = {
  columns: Pick<CourtRankColumns, "countryColumn" | "courtIdColumn">;
  field: RankField;
  /** The rank every other jurisdiction's row takes, rendered by name. */
  byName: string;
};

/**
 * A rank expression that sends each directory jurisdiction's rows to its
 * directory rank by id and every other row to `byName`, unchanged. A
 * directory row never reaches the name patterns, so a court name cannot rank
 * it, and no other row reaches the directory. A Drizzle fragment rather than
 * text: the directory's ids are bound parameters.
 */
export const directoryCourtRankSql = ({
  columns: { countryColumn, courtIdColumn },
  field,
  byName,
}: DirectoryCourtRankSqlOptions): SQL =>
  sqlCaseFragment({
    branches: COURT_DIRECTORY_JURISDICTIONS.map(
      (country) =>
        sql`WHEN ${sql.raw(`${countryColumn} = ${sqlLiteral(country)}`)} THEN ${DIRECTORY_COURT_RANK[country].sql(courtIdColumn, field)}`,
    ),
    fallback: sql.raw(byName),
  });

type CourtNameWeightSqlOptions = CourtNameColumns & {
  countryColumn: string;
  map: CourtWeightMap;
  /**
   * What a matched weight renders as, a constant per branch: the weight
   * itself, or its standing, so a standing needs no second pass over the
   * weight expression.
   */
  valueFor?: (weight: number) => number;
};

type DecisionCourtWeightSqlOptions = CourtRankColumns & { map: CourtWeightMap };

/**
 * `decisionCourtWeight`'s weight as SQL: a directory jurisdiction's row by its
 * court id, every other row by `decisionCourtNameWeightSql` at the instance
 * the decision states.
 */
export const decisionCourtWeightSql = ({
  map,
  ...columns
}: DecisionCourtWeightSqlOptions): SQL =>
  directoryCourtRankSql({
    columns,
    field: "weight",
    byName: decisionCourtNameWeightSql({ ...columns, map }),
  });

/**
 * `decisionCourtStanding` as SQL: `courtStandingSql` of the decision's court
 * weight, with the standing taken per branch (each name pattern's constant,
 * the directory row's own weight), so the weight lookup runs once per row.
 */
export const decisionCourtStandingSql = ({
  map,
  ...columns
}: DecisionCourtWeightSqlOptions): SQL =>
  sql`(${directoryCourtRankSql({
    columns,
    field: "standing",
    byName: decisionCourtNameWeightSql({
      ...columns,
      map,
      valueFor: courtStanding,
    }),
  })})::float8`;

/**
 * `courtWeightFromMap`'s weight lookup rendered as SQL, branch for branch:
 * the decision's own country first, then every jurisdiction's patterns, then
 * the default weight. A CASE whose ELSE is NULL evaluates to NULL when nothing
 * matches, which is what makes COALESCE the fallback chain the TypeScript
 * walks with `return`. An unseeded registry renders no branches at all, and
 * both CASEs collapse to that NULL, leaving the default weight.
 *
 * Both CASEs are emitted from the same precedence-ordered list the TypeScript
 * walks, because a CASE takes its first true branch just as the lookup takes
 * its first match: render them in a different order and the two runtimes rank
 * the same court differently.
 *
 * The Postgres ranking paths score inside the statement, because the keyset
 * cursor predicate has to be the same expression as the ORDER BY. So the
 * court-standing prior exists in both runtimes, and `authority-sql.test.ts`
 * runs the two over the same fixtures and holds them equal.
 */
export const decisionCourtNameWeightSql = ({
  courtColumn,
  countryColumn,
  instanceColumn,
  map,
  valueFor = (weight) => weight,
}: CourtNameWeightSqlOptions): string => {
  const columns = { courtColumn, instanceColumn };
  const ordered = courtWeightEntriesReadableBy(
    flattenCourtWeightEntries(map),
    columns,
  );
  const scoped = ordered.map(
    (entry) =>
      `WHEN ${countryColumn} = ${sqlLiteral(entry.country)} AND ${courtWeightEntryMatchSql(entry, columns)} THEN ${valueFor(entry.weight)}`,
  );
  const anyCountry = ordered.map(
    (entry) =>
      `WHEN ${courtWeightEntryMatchSql(entry, columns)} THEN ${valueFor(entry.weight)}`,
  );

  return `COALESCE(
      ${sqlCaseExpression({ branches: scoped, fallback: SQL_NULL })},
      ${sqlCaseExpression({ branches: anyCountry, fallback: SQL_NULL })},
      ${valueFor(DEFAULT_WEIGHT)}
    )`;
};

// -- SQL entries -----------------------------------------------------------

/**
 * Per-map-instance cache of the flattened, sorted entries. A court-weight
 * cache only ever replaces its map by swapping in a brand-new `Map` on refresh
 * (never mutating an existing instance in place), so keying on the map
 * instance gives free invalidation: once the 60 s TTL rotates in a new map,
 * this WeakMap simply misses and recomputes, and the old entry is GC'd along
 * with its map.
 */
const flattenedEntriesCache = new WeakMap<CourtWeightMap, CourtWeightEntry[]>();

/**
 * Every country's entries as one list in `compareCourtWeightPrecedence`
 * order. This is the registry's cross-jurisdiction ranking, and the only one:
 * the lookup's fallback pass, the tier CASE, and the citing-court CASE all
 * read it, so no caller can invent an order of its own.
 *
 * Cross-jurisdiction because citation graphs cross borders — the citing court
 * in `citation-authority.ts` and `decisions/search.ts` can belong to any
 * seeded country. An empty map flattens to an empty list, which renders as
 * the default weight for every court.
 */
export const flattenCourtWeightEntries = (
  map: CourtWeightMap,
): CourtWeightEntry[] => {
  const flattened = flattenedEntriesCache.get(map);
  if (flattened !== undefined) {
    return flattened;
  }

  const entries = [...map.values()]
    .flat()
    .toSorted(compareCourtWeightPrecedence);
  flattenedEntriesCache.set(map, entries);
  return entries;
};
