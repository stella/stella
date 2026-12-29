import { getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import {
  caseLawDecisionAnchorRedirects,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * A stored decision's state as Postgres prints it in JSON, and the relations
 * a statement reads such states back from.
 *
 * A state stays text between the two: read into JavaScript, a timestamp
 * would lose its microseconds and a 64-bit integer its last digits. A JSON
 * null and no value print alike, and every reader of these columns takes
 * them alike.
 */
export type SavedDecisionState = {
  decisionId: SafeId<"caseLawDecision">;
  /** One JSON object: the row's columns, and each satellite's rows. */
  state: string;
};

type SavedColumns = Readonly<Record<string, AnyPgColumn>>;

const { decisionId: _identified, ...IDENTIFIER_COLUMNS } = getColumns(
  caseLawDecisionIdentifiers,
);
const { decisionId: _judged, ...JUDGE_COLUMNS } = getColumns(
  caseLawDecisionJudges,
);
const { decisionId: _redirected, ...REDIRECT_COLUMNS } = getColumns(
  caseLawDecisionAnchorRedirects,
);

/**
 * The tables beside a decision's row that its parser also writes, each with
 * every column but the decision's id, and the columns that order its rows.
 */
const SAVED_SATELLITES = {
  identifiers: {
    table: caseLawDecisionIdentifiers,
    owner: caseLawDecisionIdentifiers.decisionId,
    columns: IDENTIFIER_COLUMNS,
    key: ["type", "normalizedValue"],
  },
  judges: {
    table: caseLawDecisionJudges,
    owner: caseLawDecisionJudges.decisionId,
    columns: JUDGE_COLUMNS,
    key: ["role", "nameKey"],
  },
  redirects: {
    table: caseLawDecisionAnchorRedirects,
    owner: caseLawDecisionAnchorRedirects.decisionId,
    columns: REDIRECT_COLUMNS,
    key: ["fromAnchor"],
  },
} as const;

export type SavedSatellite = keyof typeof SAVED_SATELLITES;

const selected = (columns: SavedColumns): SQL =>
  sql.join(
    Object.entries(columns).map(
      ([key, column]) => sql`${column} AS ${sql.identifier(key)}`,
    ),
    sql`, `,
  );

/**
 * The columns as a record's definition, each under its table column's type.
 * `getSQLType` names an array column's element type only.
 */
const defined = (columns: SavedColumns): SQL =>
  sql.join(
    Object.entries(columns).map(
      ([key, column]) =>
        sql`${sql.identifier(key)} ${sql.raw(`${column.getSQLType()}${"[]".repeat(column.dimensions)}`)}`,
    ),
    sql`, `,
  );

/** The decision's row now, as its saved state would print these columns. */
export const currentRowSql = (columns: SavedColumns): SQL =>
  sql`(SELECT to_jsonb(held) FROM (SELECT ${selected(columns)}) AS held)`;

const currentSatelliteSql = (satellite: SavedSatellite): SQL => {
  const { table, owner, columns, key } = SAVED_SATELLITES[satellite];
  return sql`coalesce((
    SELECT jsonb_agg(to_jsonb(held) ORDER BY ${sql.join(
      key.map((name) => sql`held.${sql.identifier(name)} COLLATE "C"`),
      sql`, `,
    )})
    FROM (
      SELECT ${selected(columns)} FROM ${table}
      WHERE ${owner} = ${caseLawDecisions.id}
    ) AS held
  ), '[]'::jsonb)`;
};

/** The state of one row of `case_law_decisions`, as a save writes it. */
export const decisionStateSql = (columns: SavedColumns): SQL =>
  sql`jsonb_build_object(
    'row', ${currentRowSql(columns)},
    'identifiers', ${currentSatelliteSql("identifiers")},
    'judges', ${currentSatelliteSql("judges")},
    'redirects', ${currentSatelliteSql("redirects")}
  )::text`;

/** The states as one parameter, each in the very text it was saved as. */
const statesParameter = (states: readonly SavedDecisionState[]): SQL =>
  sql`${`[${states
    .map(
      ({ decisionId, state }) =>
        `{"decisionId":${JSON.stringify(decisionId)},"state":${state}}`,
    )
    .join(",")}]`}::text::jsonb`;

/** The saved state's decision, in a statement reading any relation below. */
export const savedDecisionId = sql`(saved.entry ->> 'decisionId')::uuid`;

type SavedRelation<TColumns extends SavedColumns> = {
  /** For the statement's `FROM`: one row per saved row. */
  relation: SQL;
  column: (key: Extract<keyof TColumns, string>) => SQL;
};

/** Each saved state's row, its columns as the table types them. */
export const savedRows = <TColumns extends SavedColumns>(
  states: readonly SavedDecisionState[],
  columns: TColumns,
): SavedRelation<TColumns> => ({
  relation: sql`jsonb_array_elements(${statesParameter(states)}) AS saved(entry)
    CROSS JOIN LATERAL jsonb_to_record(saved.entry -> 'state' -> 'row')
      AS prior(${defined(columns)})`,
  column: (key) => sql`prior.${sql.identifier(key)}`,
});

type SatelliteColumn<TSatellite extends SavedSatellite> = Extract<
  keyof (typeof SAVED_SATELLITES)[TSatellite]["columns"],
  string
>;

/**
 * The two column lists of an insert that writes saved satellite rows back
 * from `savedSatelliteRows`: every column the table has, so one it gains is
 * written back with the rest. `instead` names a value to write in place of
 * the saved one. The statement names its table itself.
 */
export const savedSatelliteInsert = <TSatellite extends SavedSatellite>(
  satellite: TSatellite,
  instead?: Readonly<Partial<Record<SatelliteColumn<TSatellite>, SQL>>>,
): { columns: SQL; values: SQL } => {
  const { owner, columns }: { owner: AnyPgColumn; columns: SavedColumns } =
    SAVED_SATELLITES[satellite];
  const replaced = new Map(Object.entries<SQL | undefined>(instead ?? {}));
  const named = Object.entries(columns);
  return {
    columns: sql.join(
      [owner, ...named.map(([, column]) => column)].map(({ name }) =>
        sql.identifier(name),
      ),
      sql`, `,
    ),
    values: sql.join(
      [
        savedDecisionId,
        ...named.map(
          ([key]) => replaced.get(key) ?? sql`prior.${sql.identifier(key)}`,
        ),
      ],
      sql`, `,
    ),
  };
};

/** Each saved state's rows of one satellite table. */
export const savedSatelliteRows = <TSatellite extends SavedSatellite>(
  states: readonly SavedDecisionState[],
  satellite: TSatellite,
): SavedRelation<(typeof SAVED_SATELLITES)[TSatellite]["columns"]> => ({
  relation: sql`jsonb_array_elements(${statesParameter(states)}) AS saved(entry)
    CROSS JOIN LATERAL jsonb_to_recordset(saved.entry -> 'state' -> ${satellite}::text)
      AS prior(${defined(SAVED_SATELLITES[satellite].columns)})`,
  column: (key) => sql`prior.${sql.identifier(key)}`,
});
