#!/usr/bin/env bun

import { panic } from "better-result";
import { getTableName } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";

import { ONLINE_LIFECYCLE } from "../apps/api/src/db/online-migration-entry";
import {
  ONLINE_MIGRATION_REPAIRS,
  SETTLED_REPAIRS_STATE,
} from "../apps/api/src/db/online-migrations";
import { onlineStepLifecycle } from "../apps/api/src/db/online-step-lifecycle";
import { databaseBackfillStates } from "../apps/api/src/db/schema/backfill-state";
import { createSqlClient } from "../apps/api/src/db/sql-client";
import { REHEARSAL_ROWS_PER_DECISION } from "../apps/api/src/scripts/seed-migration-rehearsal-plan";

type Row = Record<string, unknown>;
type Catalog = Record<string, unknown>;
type CatalogClient = { unsafe: (query: string) => Promise<Row[]> };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const SEEDED_TABLES = new Set([
  ...Object.keys(REHEARSAL_ROWS_PER_DECISION),
  "case_law_sources",
  "corpus_index_generations",
  "oauth_client",
]);
const VOLATILE_DEFAULT =
  /\b(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|gen_random_uuid|uuid_generate_v4|nextval)\s*\(/iu;
const USER_SCHEMA = "n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'";

const BACKFILL_STATES_TABLE = `public.${getTableName(databaseBackfillStates)}`;

/**
 * Columns that hold what a run measured rather than what a migration decided,
 * by `schema.table`. The adaptive backfill controller stores the batch
 * durations it observed in `batch`, so two databases migrated by the same code
 * differ there by timing alone. The column also carries the reindex repairs'
 * workset and status; a successful migrate always ends them complete, and the
 * indexes themselves are compared with the catalog. Which backfills ran and how
 * far (`name`, `cursor`) stay compared. Names come from the schema, so a rename
 * cannot leave a stale entry that hides nothing.
 */
export const MEASURED_RUNTIME_COLUMNS: ReadonlyMap<string, readonly string[]> =
  new Map([[BACKFILL_STATES_TABLE, [databaseBackfillStates.batch.name]]]);

/**
 * A volatile default produces different values in the two disposable
 * databases, and a measured runtime column of the table differs by timing.
 */
export const digestColumnNames = (
  columns: readonly { name: string; default: string | null }[],
  /** `schema.table`, so the table's measured runtime columns are left out. */
  table: string,
): string[] => {
  const measured = MEASURED_RUNTIME_COLUMNS.get(table) ?? [];
  return columns
    .filter(({ default: expression }) =>
      expression === null ? true : !VOLATILE_DEFAULT.test(expression),
    )
    .filter(({ name }) => !measured.includes(name))
    .map(({ name }) => name)
    .toSorted();
};

const quoteLiteral = (text: string): string =>
  `'${text.replaceAll("'", "''")}'`;

/** The repairs a migrate run of this checkout records as settled. */
const finalizedRepairNames = (): string[] =>
  ONLINE_MIGRATION_REPAIRS.map(({ name }) => name).filter(
    (name) =>
      onlineStepLifecycle("repair", name) === ONLINE_LIFECYCLE.finalized,
  );

/**
 * The jsonb a row `t` of `table` is digested as, without `excluded`.
 *
 * The record of settled repairs only grows: an upgraded database keeps the
 * name of a repair its base had finalized and this checkout reopened or
 * removed, and a clean one never records it. Its names are therefore compared
 * among the repairs this checkout finalizes. An entry that is no name, a
 * record that is not a list and any other row are compared as stored.
 */
export const digestRowExpression = (
  table: string,
  excluded: readonly string[],
): string => {
  const row =
    excluded.length === 0
      ? "to_jsonb(t)"
      : `to_jsonb(t) - ARRAY[${excluded.map(quoteLiteral).join(", ")}]::text[]`;
  if (table !== BACKFILL_STATES_TABLE) {
    return row;
  }
  const finalized = finalizedRepairNames().map(quoteLiteral).join(", ");
  return `CASE WHEN t.name = ${quoteLiteral(SETTLED_REPAIRS_STATE)} AND t.cursor IS JSON ARRAY
    THEN jsonb_set(${row}, '{cursor}', (
      SELECT coalesce(jsonb_agg(settled.entry ORDER BY settled.position), '[]'::jsonb)
      FROM jsonb_array_elements(t.cursor::jsonb) WITH ORDINALITY AS settled(entry, position)
      WHERE jsonb_typeof(settled.entry) <> 'string'
        OR settled.entry #>> '{}' = ANY (ARRAY[${finalized}]::text[])))
    ELSE ${row} END`;
};

export const ledgerPairs = (
  rows: readonly { name: string; hash: string }[],
): string[] =>
  [
    ...new Set(rows.map(({ name, hash }) => JSON.stringify([name, hash]))),
  ].toSorted();

const stable = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(stable);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => compareCodeUnit(left, right))
        .map(([key, nested]) => [
          key,
          Array.isArray(nested) && ["acl", "config", "roles"].includes(key)
            ? nested.toSorted((left, right) =>
                compareCodeUnit(String(left), String(right)),
              )
            : stable(nested),
        ]),
    );
  }
  return value;
};

/** Report the first observable difference; object insertion and row order do not matter. */
export const compareCatalogs = (
  left: Catalog,
  right: Catalog,
  excludedDataTables: ReadonlySet<string> = new Set(),
): string[] => {
  const differences: string[] = [];
  const visit = (a: unknown, b: unknown, path: string): void => {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) {
        differences.push(`${path}.length: ${a.length} != ${b.length}`);
      }
      for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
        visit(a[index], b[index], `${path}[${index}]`);
      }
      return;
    }
    if (isRecord(a) && isRecord(b)) {
      for (const key of new Set(
        [...Object.keys(a), ...Object.keys(b)].toSorted(),
      )) {
        if (path === "data" && excludedDataTables.has(key)) {
          continue;
        }
        visit(a[key], b[key], path ? `${path}.${key}` : key);
      }
      return;
    }
    if (a !== b) {
      differences.push(`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
    }
  };
  visit(stable(left), stable(right), "");
  return differences;
};

/** Tables changed by the base checkout's seed, including trigger and function effects. */
export const seedFootprint = (before: Catalog, after: Catalog): string[] => {
  const beforeData = before["data"];
  const afterData = after["data"];
  if (!isRecord(beforeData) || !isRecord(afterData)) {
    panic("Both snapshots must contain data digests");
  }
  return [...new Set([...Object.keys(beforeData), ...Object.keys(afterData)])]
    .filter((table) => beforeData[table] !== afterData[table])
    .toSorted();
};

export const rowsByKey = (
  rows: readonly Row[],
  fields: readonly string[],
): Record<string, Row> =>
  Object.fromEntries(
    rows.map((row) => [
      fields.map((field) => String(row[field])).join("."),
      row,
    ]),
  );

const serializeCatalogValue = (value: unknown): unknown => {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(serializeCatalogValue);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        serializeCatalogValue(nested),
      ]),
    );
  }
  return value;
};

export const queryRows = async (
  client: CatalogClient,
  query: string,
): Promise<Row[]> =>
  (await client.unsafe(query)).map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        serializeCatalogValue(value),
      ]),
    ),
  );

const quoteIdentifier = (name: string): string =>
  `"${name.replaceAll('"', '""')}"`;

const snapshotData = async (
  client: CatalogClient,
  tables: readonly Row[],
  columns: readonly Row[],
): Promise<Record<string, string>> => {
  const data = new Map<string, string>();
  for (const table of tables) {
    const schema = String(table["schema"]);
    const name = String(table["name"]);
    if (
      schema === "drizzle" ||
      (schema === "public" && SEEDED_TABLES.has(name)) ||
      table["kind"] === "f"
    ) {
      continue;
    }
    const selected = digestColumnNames(
      columns
        .filter(
          (column) => column["schema"] === schema && column["table"] === name,
        )
        .map((column) => {
          const expression = column["default"];
          if (expression !== null && typeof expression !== "string") {
            panic("Catalog column default must be text or null");
          }
          return { name: String(column["name"]), default: expression };
        }),
      `${schema}.${name}`,
    );
    const excluded = columns
      .filter(
        (column) =>
          column["schema"] === schema &&
          column["table"] === name &&
          !selected.includes(String(column["name"])),
      )
      .map((column) => String(column["name"]));
    const expression = digestRowExpression(`${schema}.${name}`, excluded);
    const digest = await queryRows(
      client,
      `
      SELECT count(*)::text AS count,
             md5(coalesce(string_agg(row_hash, ',' ORDER BY row_hash), '')) AS digest
      FROM (SELECT md5((${expression})::text) AS row_hash
            FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)} t) rows`,
    );
    data.set(
      `${schema}.${name}`,
      `${String(digest.at(0)?.["count"])}:${String(digest.at(0)?.["digest"])}`,
    );
  }
  return Object.fromEntries(data);
};

/** Catalog only non-system objects. Database-local names are stable across both paths. */
export const snapshotCatalog = async (
  client: CatalogClient,
): Promise<Catalog> => {
  const schemas = await queryRows(
    client,
    `
    SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner,
           coalesce(n.nspacl::text[], '{}'::text[]) AS acl
    FROM pg_namespace n WHERE ${USER_SCHEMA} ORDER BY n.nspname`,
  );
  const extensions = await queryRows(
    client,
    `
    SELECT e.extname AS name, n.nspname AS schema, e.extversion AS version,
           pg_get_userbyid(e.extowner) AS owner
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY e.extname`,
  );
  const tables = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
           c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
           pg_get_userbyid(c.relowner) AS owner,
           coalesce(c.relacl::text[], '{}'::text[]) AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMA} AND c.relkind IN ('r', 'p', 'f')
    ORDER BY n.nspname, c.relname`,
  );
  const columns = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, c.relname AS "table", a.attname AS name,
           format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
           pg_get_expr(d.adbin, d.adrelid) AS "default", a.attidentity AS identity,
           a.attgenerated AS generated,
           coalesce(a.attacl::text[], '{}'::text[]) AS acl
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ${USER_SCHEMA} AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY n.nspname, c.relname, a.attname`,
  );
  const constraints = await queryRows(
    client,
    `
    SELECT n.nspname AS schema,
           coalesce(c.relname, 'domain ' || format_type(con.contypid, NULL)) AS "table",
           con.conname AS name,
           pg_get_constraintdef(con.oid, true) AS definition,
           con.convalidated AS valid
    FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
    LEFT JOIN pg_class c ON c.oid = con.conrelid
    WHERE ${USER_SCHEMA} ORDER BY n.nspname, c.relname, con.conname`,
  );
  const indexes = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, t.relname AS "table", i.relname AS name,
           pg_get_indexdef(i.oid) AS definition, x.indisvalid AS valid,
           x.indisready AS ready
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${USER_SCHEMA} ORDER BY n.nspname, t.relname, i.relname`,
  );
  const policies = await queryRows(
    client,
    `
    SELECT schemaname AS schema, tablename AS "table", policyname AS name,
           permissive, roles, cmd, qual, with_check
    FROM pg_policies WHERE schemaname !~ '^pg_' AND schemaname <> 'information_schema'
    ORDER BY schemaname, tablename, policyname`,
  );
  const functions = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, p.proname AS name,
           pg_get_function_identity_arguments(p.oid) AS arguments,
           md5(pg_get_functiondef(p.oid)) AS definition_md5,
           pg_get_userbyid(p.proowner) AS owner,
           p.prosecdef AS security_definer, p.proconfig AS config,
           coalesce(p.proacl::text[], '{}'::text[]) AS acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${USER_SCHEMA} ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)`,
  );
  const triggers = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, c.relname AS "table", t.tgname AS name,
           pg_get_triggerdef(t.oid, true) AS definition, t.tgenabled AS enabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMA} AND NOT t.tgisinternal
    ORDER BY n.nspname, c.relname, t.tgname`,
  );
  const views = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
           pg_get_viewdef(c.oid, true) AS definition,
           pg_get_userbyid(c.relowner) AS owner,
           coalesce(c.relacl::text[], '{}'::text[]) AS acl
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMA} AND c.relkind IN ('v', 'm')
    ORDER BY n.nspname, c.relname`,
  );
  const sequences = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, c.relname AS name, s.seqtypid::regtype::text AS type,
           s.seqstart::text AS start, s.seqincrement::text AS increment,
           s.seqmin::text AS minimum, s.seqmax::text AS maximum,
           s.seqcache::text AS cache, s.seqcycle AS cycle,
           pg_get_userbyid(c.relowner) AS owner,
           coalesce(c.relacl::text[], '{}'::text[]) AS acl
    FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMA} ORDER BY n.nspname, c.relname`,
  );
  const enumRows = await queryRows(
    client,
    `
    SELECT n.nspname AS schema, t.typname AS name, e.enumlabel AS label
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${USER_SCHEMA} ORDER BY n.nspname, t.typname, e.enumsortorder`,
  );
  const types = await queryRows(
    client,
    `SELECT n.nspname AS schema, t.typname AS name, t.typtype AS kind,
            pg_get_userbyid(t.typowner) AS owner,
            coalesce(t.typacl::text[], '{}'::text[]) AS acl
     FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE ${USER_SCHEMA} AND t.typtype IN ('c', 'd', 'e', 'r', 'm')
     ORDER BY n.nspname, t.typname`,
  );
  const defaultAcls = await queryRows(
    client,
    `SELECT coalesce(n.nspname, '') AS schema, r.rolname AS owner,
            d.defaclobjtype AS kind, coalesce(d.defaclacl::text[], '{}'::text[]) AS acl
     FROM pg_default_acl d JOIN pg_roles r ON r.oid = d.defaclrole
     LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     WHERE n.oid IS NULL OR (${USER_SCHEMA})
     ORDER BY n.nspname, r.rolname, d.defaclobjtype`,
  );
  const memberships = await queryRows(
    client,
    `
    SELECT member.rolname AS member, role.rolname AS role,
           grantor.rolname AS grantor, m.admin_option AS admin,
           m.inherit_option AS inherit, m.set_option AS can_set
    FROM pg_auth_members m JOIN pg_roles member ON member.oid = m.member
    JOIN pg_roles role ON role.oid = m.roleid
    JOIN pg_roles grantor ON grantor.oid = m.grantor
    WHERE member.rolname LIKE 'stella%' OR role.rolname LIKE 'stella%'
    ORDER BY member.rolname, role.rolname, grantor.rolname`,
  );
  const ledgerRows = await queryRows(
    client,
    `
    SELECT name, hash FROM drizzle.__drizzle_migrations ORDER BY name, hash`,
  );

  const data = await snapshotData(client, tables, columns);

  const enums = new Map<string, string[]>();
  for (const row of enumRows) {
    const key = `${String(row["schema"])}.${String(row["name"])}`;
    const labels = enums.get(key) ?? [];
    labels.push(String(row["label"]));
    enums.set(key, labels);
  }
  return {
    schemas: rowsByKey(schemas, ["name"]),
    extensions: rowsByKey(extensions, ["name"]),
    tables: rowsByKey(tables, ["schema", "name"]),
    columns: rowsByKey(columns, ["schema", "table", "name"]),
    constraints: rowsByKey(constraints, ["schema", "table", "name"]),
    indexes: rowsByKey(indexes, ["schema", "table", "name"]),
    policies: rowsByKey(policies, ["schema", "table", "name"]),
    functions: rowsByKey(functions, ["schema", "name", "arguments"]),
    triggers: rowsByKey(triggers, ["schema", "table", "name"]),
    views: rowsByKey(views, ["schema", "name"]),
    sequences: rowsByKey(sequences, ["schema", "name"]),
    types: rowsByKey(types, ["schema", "name"]),
    defaultAcls: rowsByKey(defaultAcls, ["schema", "owner", "kind"]),
    enums: Object.fromEntries(enums),
    memberships,
    ledger: ledgerPairs(
      ledgerRows.map((row) => ({
        name: String(row["name"]),
        hash: String(row["hash"]),
      })),
    ),
    data,
  };
};

if (import.meta.main) {
  const [command, first, second, third, fourth] = process.argv.slice(2);
  if (command === "snapshot" && first === undefined && second === undefined) {
    const url = process.env["DATABASE_URL"];
    if (!url) {
      panic("DATABASE_URL is required");
    }
    const client = createSqlClient({ url, max: 1, connectionTimeout: 30 });
    try {
      console.log(JSON.stringify(await snapshotCatalog(client)));
    } finally {
      await client.end();
    }
  } else if (
    command === "seed-footprint" &&
    first &&
    second &&
    third === undefined
  ) {
    console.log(
      seedFootprint(
        await Bun.file(first).json(),
        await Bun.file(second).json(),
      ).join("\n"),
    );
  } else if (
    command === "compare" &&
    first &&
    second &&
    (third === undefined || (third === "--exclude-data-tables" && fourth))
  ) {
    const excluded =
      third === "--exclude-data-tables" && fourth !== undefined
        ? new Set((await Bun.file(fourth).text()).split("\n").filter(Boolean))
        : new Set<string>();
    const differences = compareCatalogs(
      await Bun.file(first).json(),
      await Bun.file(second).json(),
      excluded,
    );
    if (differences.length > 0) {
      console.error(differences.join("\n"));
      process.exitCode = 2;
    } else {
      console.log("catalogs match");
    }
  } else {
    console.error(
      "Usage: bun scripts/migration-catalog.ts snapshot | seed-footprint <before.json> <after.json> | compare <a.json> <b.json> [--exclude-data-tables <path>]",
    );
    process.exitCode = 1;
  }
}
