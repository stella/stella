import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

/**
 * Whether each SECURITY DEFINER function reaches the rows of the tables it
 * names. The function's text only says which tables, statements and settings
 * it uses; the database answers for each by running such a statement as the
 * function's owner on a seeded row, so every policy that applies counts.
 */

type Tx = Pick<TransactionOf<GatedTestDb>, "execute">;

const STATEMENT = {
  delete: "delete",
  insert: "insert",
  lock: "lock",
  read: "read",
  update: "update",
} as const;

type Statement = (typeof STATEMENT)[keyof typeof STATEMENT];

/** A word an update looks for in a column, and the one it writes there. */
type WordChange = { column: string; from: string; to: string };

type TableUse = {
  /** What an update moves from one word to another; none where it moves none. */
  changes: readonly WordChange[];
  statement: Statement;
  table: string;
};

type SourceUses = {
  /** Statement forms this reader does not know, so a person has to. */
  unread: string[];
  uses: TableUse[];
};

const KEYWORDS = [
  { keyword: "(?:from|join|using)", statement: STATEMENT.read },
  { keyword: "update", statement: STATEMENT.update },
  { keyword: "insert\\s+into", statement: STATEMENT.insert },
  { keyword: "delete\\s+from", statement: STATEMENT.delete },
] as const;

const NAME = '(?:"?public"?\\.)?("[^"]+"|\\w+)';
/** The alias is only looked at: the word after a table can start the next use. */
const TABLE = `(?:only\\s+)?${NAME}(?=(?:\\s+(?:as\\s+)?"?(\\w+)"?)?)`;

const UNREAD_FORMS = [
  { form: "MERGE", pattern: /\bmerge\s+into\b/iu },
  { form: "TRUNCATE", pattern: /\btruncate\b/iu },
  { form: "COPY", pattern: /\bcopy\s+(?:"|\w|\()/iu },
  { form: "LOCK TABLE", pattern: /\block\s+table\b/iu },
  {
    form: "a table named at run time",
    pattern:
      /\b(?:from|join|update|into|using)\s+(?:only\s+)?(?:(?:"?\w+"?|%\w*(?:\$\w)?)\.)?%/iu,
  },
  {
    form: "a statement built elsewhere",
    pattern: /\bexecute\s+(?!format\s*\(|'|on\b|function\b)/iu,
  },
] as const;

/** An unquoted name folds to lower case, as Postgres reads it. */
const foldName = (name: string) =>
  name.startsWith('"') ? name.slice(1, -1) : name.toLowerCase();

const withoutComments = (source: string) =>
  source.replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\//gu, "");

const lockedTables = (
  statement: string,
  read: readonly { alias: string; table: string }[],
) => {
  const locks = [
    ...statement.matchAll(
      /\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b(?:\s+of\s+([\w",\s]+?)(?=\s*(?:$|\)|nowait|skip|for\b|loop\b)))?/giu,
    ),
  ];
  return locks.flatMap((lock) => {
    const only = lock[1]?.split(",").map((name) => foldName(name.trim()));
    return read
      .filter(
        ({ alias, table }) =>
          only === undefined || only.includes(alias) || only.includes(table),
      )
      .map(({ table }) => ({ changes: [], statement: STATEMENT.lock, table }));
  });
};

const IDENTIFIER = '(?:"[^"]+"|\\w+)';
const WORD = "'(?:[^']|'')*'";
const ASSIGNMENT = `(?<column>${IDENTIFIER})\\s*=\\s*(?<word>${WORD})`;
const CONDITION = `(?:(?<of>${IDENTIFIER})\\.)?(?<column>${IDENTIFIER})\\s*=\\s*(?:(?<word>${WORD})|(?:${IDENTIFIER}\\.)?${IDENTIFIER})`;
const unnamed = (pattern: string) => pattern.replaceAll(/\?<\w+>/gu, "?:");
const listOf = (item: string, separator: string) =>
  `${unnamed(item)}(?:${separator}${unnamed(item)})*`;
/** A whole statement, from where a block starts it to its end. */
const PLAIN_UPDATE = new RegExp(
  `^(?:[\\s\\S]*\\b(?:begin|then|else|loop)\\b)?\\s*update\\s+(?:only\\s+)?(?:"?public"?\\.)?(?<table>${IDENTIFIER})(?:\\s+(?:as\\s+)?(?!set\\b)(?<alias>${IDENTIFIER}))?\\s+set\\s+(?<written>${listOf(ASSIGNMENT, "\\s*,\\s*")})\\s*\\bwhere\\s+(?<sought>${listOf(CONDITION, "\\s*\\band\\s+")})\\s*$`,
  "iu",
);

/**
 * The columns an update moves from one word to another: a policy may admit
 * only that step. It is read from one closed form, matched as a whole:
 * `UPDATE t [AS a] SET c = 'done', … WHERE a.c = 'open' AND a.id = given …`.
 * An update of any other form is probed without a step, and so is one that
 * writes a column it does not look for.
 */
const wordChangesOf = (
  statement: string,
  updated: string,
): readonly WordChange[] => {
  const update = PLAIN_UPDATE.exec(statement)?.groups;
  if (update === undefined) {
    return [];
  }
  const { alias, sought = "", table = "", written = "" } = update;
  if (foldName(table) !== updated) {
    return [];
  }
  const itemsOf = (list: string, item: string) =>
    [...list.matchAll(new RegExp(item, "giu"))].map(({ groups }) => ({
      column: foldName(groups?.["column"] ?? panic("An item has a column")),
      of: groups?.["of"],
      word: groups?.["word"]?.slice(1, -1),
    }));
  const conditions = itemsOf(sought, CONDITION);
  const assignments = itemsOf(written, ASSIGNMENT);
  const only = <Item extends { column: string }>(
    items: readonly Item[],
    column: string,
  ) => {
    const [item, ...others] = items.filter((one) => one.column === column);
    return others.length === 0 ? item : undefined;
  };
  const changes = assignments.flatMap(({ column }) => {
    const to = only(assignments, column)?.word;
    const from = only(conditions, column);
    return to === undefined ||
      from?.word === undefined ||
      (from.of !== undefined && foldName(from.of) !== foldName(alias ?? table))
      ? []
      : [{ column, from: from.word, to }];
  });
  return changes.length === assignments.length ? changes : [];
};

/** What one statement of a function needs of the tables it names. */
const statementUses = (statement: string): TableUse[] => {
  const matches = KEYWORDS.flatMap(({ keyword, statement: kind }) =>
    [...statement.matchAll(new RegExp(`\\b${keyword}\\s+${TABLE}`, "giu"))].map(
      (match) => ({
        alias: match[2]?.toLowerCase() ?? "",
        kind,
        table: foldName(match[1] ?? panic("A named table was matched")),
      }),
    ),
  );
  const answersConflict = /\bon\s+conflict\b/iu.test(statement);
  const rewrites = answersConflict && /\bdo\s+update\b/iu.test(statement);
  const readsBack = answersConflict || /\breturning\b/iu.test(statement);
  return [
    ...matches.flatMap(({ kind, table }) => [
      {
        changes:
          kind === STATEMENT.update ? wordChangesOf(statement, table) : [],
        statement: kind,
        table,
      },
      ...(kind === STATEMENT.insert && readsBack
        ? [{ changes: [], statement: STATEMENT.read, table }]
        : []),
      ...(kind === STATEMENT.insert && rewrites
        ? [{ changes: [], statement: STATEMENT.update, table }]
        : []),
    ]),
    ...lockedTables(
      statement,
      matches.filter(({ kind }) => kind === STATEMENT.read),
    ),
  ];
};

/**
 * Defining a policy reads none of its table's rows, and what the policy looks
 * into is read by whoever queries the table, not by the function.
 */
const POLICY_DEFINITION = /^\s*(?:create|drop)\s+policy\b/iu;

/**
 * The tables a function's text uses, out of `tables`. A table it names in no
 * form known here (a comma join, a type) counts as read.
 */
export const tableUsesOf = (
  source: string,
  tables: ReadonlySet<string>,
): SourceUses => {
  const statements = withoutComments(source)
    .split(";")
    .filter((statement) => !POLICY_DEFINITION.test(statement));
  const body = statements.join(";");
  const known = statements
    .flatMap(statementUses)
    .filter(({ table }) => tables.has(table));
  const used = new Set(known.map(({ table }) => table));
  const mentioned = [
    ...body.replaceAll(/'(?:[^']|'')*'/gu, "''").matchAll(/"[^"]+"|\w+/gu),
  ]
    .map(([name]) => foldName(name))
    .filter((name) => tables.has(name) && !used.has(name));
  const uses = [
    ...known,
    ...mentioned.map((table) => ({
      changes: [],
      statement: STATEMENT.read,
      table,
    })),
  ];
  return {
    unread: UNREAD_FORMS.filter(({ pattern }) => pattern.test(body)).map(
      ({ form }) => form,
    ),
    uses: [...new Map(uses.map((use) => [JSON.stringify(use), use])).values()],
  };
};

/** Every id and text of the seeded rows, so rows and settings match. */
const SEEDED_VALUE = "0b5e0000-0000-4000-8000-000000000001";

/** Columns whose value a policy compares with a word of its own. */
const SEEDED_WORDS = { entity_feature_gate: "open", scope: "team" } as const;

const SETTING_VALUES: ReadonlyMap<string, string> = new Map([
  ["enabled_features", "[]"],
  ["workspace_ids", `{${SEEDED_VALUE}}`],
]);

/** The `app.` settings a function names: it sets them or needs its caller to. */
const settingsOf = (source: string) =>
  Object.fromEntries(
    [...withoutComments(source).matchAll(/'app\.([\w.]+)'/gu)].map((match) => {
      const setting = match[1] ?? panic("A setting has a name");
      return [setting, SETTING_VALUES.get(setting) ?? SEEDED_VALUE];
    }),
  );

const rowsOf = async <TSchema extends v.GenericSchema>(
  tx: Tx,
  schema: TSchema,
  query: SQL,
) => v.parse(v.array(schema), executedRows(await tx.execute(query)));

const ownerFunctionSchema = v.object({
  fires: v.boolean(),
  name: v.string(),
  owner: v.string(),
  source: v.string(),
  unrestricted: v.boolean(),
});

const guardedTableSchema = v.object({
  forced: v.boolean(),
  gated: v.boolean(),
  owner: v.string(),
  table: v.string(),
  tree: v.boolean(),
});

const columnSchema = v.object({
  insertable: v.boolean(),
  literal: v.string(),
  name: v.string(),
  owner: v.string(),
  readable: v.boolean(),
  table: v.string(),
  updatable: v.boolean(),
});

type OwnerFunction = v.InferOutput<typeof ownerFunctionSchema>;
type GuardedTable = v.InferOutput<typeof guardedTableSchema>;
type Column = v.InferOutput<typeof columnSchema>;

type RunTimeTables = {
  covers: (table: GuardedTable) => boolean;
  statements: readonly Statement[];
};

const TREE_TABLES: RunTimeTables = {
  covers: ({ tree }) => tree,
  statements: [STATEMENT.read],
};

const GATED_TABLES: RunTimeTables = {
  covers: ({ gated }) => gated,
  statements: [STATEMENT.read, STATEMENT.lock, STATEMENT.update],
};

/** The tables of functions that name them at run time. */
const RUN_TIME_TABLES: ReadonlyMap<string, RunTimeTables> = new Map([
  ["guard_tree_parent", TREE_TABLES],
  ["entity_feature_gate_backfill", GATED_TABLES],
  ["entity_feature_gate_repair_missing", GATED_TABLES],
  ["entity_feature_gate_value", GATED_TABLES],
]);

const readOwnerFunctions = async (tx: Tx) =>
  await rowsOf(
    tx,
    ownerFunctionSchema,
    sql`
      SELECT routine.proname AS name, owner.rolname AS owner,
        owner.rolsuper OR owner.rolbypassrls AS unrestricted,
        routine.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype AS fires,
        coalesce(pg_catalog.pg_get_function_sqlbody(routine.oid), routine.prosrc) AS source
      FROM pg_catalog.pg_proc AS routine
      JOIN pg_catalog.pg_roles AS owner ON owner.oid = routine.proowner
      JOIN pg_catalog.pg_namespace AS space ON space.oid = routine.pronamespace
      WHERE routine.prosecdef
        AND space.nspname NOT LIKE 'pg\\_%' AND space.nspname <> 'information_schema'
      ORDER BY routine.proname, routine.oid
    `,
  );

const readGuardedTables = async (tx: Tx) =>
  await rowsOf(
    tx,
    guardedTableSchema,
    sql`
      SELECT relation.relname AS table, relation.relforcerowsecurity AS forced,
        pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
        EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS gate
          WHERE gate.attrelid = relation.oid AND gate.attname = 'entity_feature_gate'
            AND NOT gate.attisdropped) AS gated,
        EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS guard
          JOIN pg_catalog.pg_proc AS routine ON routine.oid = guard.tgfoid
          WHERE guard.tgrelid = relation.oid AND routine.proname = 'guard_tree_parent') AS tree
      FROM pg_catalog.pg_class AS relation
      WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
        AND relation.relrowsecurity
    `,
  );

const nameList = (names: readonly string[]) =>
  sql.join(
    names.map((name) => sql`${name}`),
    sql`, `,
  );

/** The probed tables and every table their policies look into. */
const readSeededTables = async (tx: Tx, probed: readonly string[]) =>
  (
    await rowsOf(
      tx,
      v.object({ table: v.string() }),
      sql`
        WITH RECURSIVE seeded(oid) AS (
          SELECT relation.oid FROM pg_catalog.pg_class AS relation
          WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
            AND relation.relname IN (${nameList(probed)})
          UNION
          SELECT named.oid FROM seeded
          JOIN pg_catalog.pg_policy AS policy ON policy.polrelid = seeded.oid
          JOIN pg_catalog.pg_depend AS link
            ON link.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass
            AND link.objid = policy.oid
            AND link.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
          JOIN pg_catalog.pg_class AS named ON named.oid = link.refobjid
            AND named.relkind IN ('r', 'p')
            AND named.relnamespace = 'public'::pg_catalog.regnamespace
        )
        SELECT relation.relname AS table FROM seeded
        JOIN pg_catalog.pg_class AS relation ON relation.oid = seeded.oid
        ORDER BY relation.relname
      `,
    )
  ).map(({ table }) => table);

const readColumns = async (
  tx: Tx,
  tables: readonly string[],
  owners: readonly string[],
) =>
  await rowsOf(
    tx,
    columnSchema,
    sql`
      SELECT relation.relname AS table, field.attname AS name, owner.rolname AS owner,
        has_column_privilege(owner.oid, relation.oid, field.attnum, 'SELECT') AS readable,
        has_column_privilege(owner.oid, relation.oid, field.attnum, 'INSERT') AS insertable,
        has_column_privilege(owner.oid, relation.oid, field.attnum, 'UPDATE')
          AND field.attidentity <> 'a' AS updatable,
        CASE
          WHEN type.typtype = 'e' THEN (SELECT quote_literal(label.enumlabel)
            FROM pg_catalog.pg_enum AS label WHERE label.enumtypid = type.oid
            ORDER BY label.enumsortorder LIMIT 1)
          WHEN type.typcategory = 'A' OR type.typname IN ('json', 'jsonb') THEN quote_literal('{}')
          WHEN type.typname = 'uuid' THEN quote_literal(${SEEDED_VALUE}::text)
          WHEN type.typname IN ('bpchar', 'varchar') AND field.atttypmod > 4
            THEN quote_literal(left(${SEEDED_VALUE}::text, field.atttypmod - 4))
          WHEN type.typcategory = 'S' THEN quote_literal(${SEEDED_VALUE}::text)
          WHEN type.typcategory = 'N' THEN '1'
          WHEN type.typcategory = 'B' THEN 'true'
          WHEN type.typcategory = 'D' THEN quote_literal('2026-01-15 00:00:00+00')
          WHEN type.typcategory = 'T' THEN quote_literal('1 day')
          WHEN type.typname IN ('bytea', 'tsvector') THEN quote_literal('')
          WHEN type.typname = 'xid8' THEN quote_literal('1')
          ELSE 'NULL'
        END AS literal
      FROM pg_catalog.pg_attribute AS field
      JOIN pg_catalog.pg_class AS relation ON relation.oid = field.attrelid
        AND relation.relnamespace = 'public'::pg_catalog.regnamespace
      JOIN pg_catalog.pg_type AS type ON type.oid = field.atttypid
      JOIN pg_catalog.pg_roles AS owner ON owner.rolname IN (${nameList(owners)})
      WHERE relation.relname IN (${nameList(tables)})
        AND field.attnum > 0 AND NOT field.attisdropped AND field.attgenerated = ''
      ORDER BY relation.relname, field.attnum
    `,
  );

/** The value of an array or JSON column, which holds no word. */
const EMPTY_LITERAL = "'{}'";

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quotedTable = (table: string) => `public.${quoted(table)}`;

const literalOf = ({ literal, name }: Column) =>
  Object.entries(SEEDED_WORDS)
    .filter(([column]) => column === name && literal !== EMPTY_LITERAL)
    .map(([, word]) => `'${word}'`)
    .at(0) ?? literal;

const insertRow = (table: string, columns: readonly Column[]) =>
  `INSERT INTO ${quotedTable(table)} (${columns
    .map(({ name }) => quoted(name))
    .join(", ")}) OVERRIDING SYSTEM VALUE VALUES (${columns
    .map(literalOf)
    .join(", ")})`;

type SeedRowsOptions = {
  columnsOf: (table: string) => readonly Column[];
  forced: ReadonlySet<string>;
  tables: readonly string[];
};

/**
 * One row in each table, whatever its links, checks and triggers would ask of
 * a real one: only its row security is under test.
 */
const seedRows = async (
  tx: Tx,
  { columnsOf, forced, tables }: SeedRowsOptions,
) => {
  const constraints = await rowsOf(
    tx,
    v.object({ drop: v.string() }),
    sql`
      SELECT format('ALTER TABLE %s DROP CONSTRAINT %I',
        link.conrelid::pg_catalog.regclass, link.conname) AS drop
      FROM pg_catalog.pg_constraint AS link
      JOIN pg_catalog.pg_class AS relation
        ON relation.oid IN (link.conrelid, link.confrelid)
        AND relation.relnamespace = 'public'::pg_catalog.regnamespace
        AND relation.relname IN (${nameList(tables)})
      WHERE link.contype IN ('c', 'f') AND link.conparentid = 0 AND link.coninhcount = 0
      GROUP BY link.oid, link.conrelid, link.conname
    `,
  );
  const guarded = tables.filter((table) => forced.has(table));
  const steps = [
    ...constraints.map(({ drop }) => drop),
    ...tables.map(
      (table) => `ALTER TABLE ${quotedTable(table)} DISABLE TRIGGER USER`,
    ),
    ...guarded.map(
      (table) =>
        `ALTER TABLE ${quotedTable(table)} NO FORCE ROW LEVEL SECURITY`,
    ),
    `TRUNCATE ${tables.map(quotedTable).join(", ")}`,
    ...tables.map((table) => insertRow(table, columnsOf(table))),
    ...guarded.map(
      (table) => `ALTER TABLE ${quotedTable(table)} FORCE ROW LEVEL SECURITY`,
    ),
  ];
  await tx.execute(sql.raw(`DO $seed$ BEGIN ${steps.join(";\n")}; END $seed$`));
};

const REACHED = "reached";

/**
 * Runs one statement as a function's owner and undoes it. A trigger function's
 * statement runs inside a trigger, which some policies ask for.
 */
const installProbe = async (tx: Tx) => {
  await tx.execute(
    sql.raw(`
    CREATE FUNCTION pg_temp.reach(p_owner text, p_settings jsonb, p_prepare text, p_statement text)
    RETURNS text LANGUAGE plpgsql AS $reach$
    DECLARE
      setting record;
      touched bigint;
    BEGIN
      EXECUTE p_prepare;
      FOR setting IN SELECT key, value FROM jsonb_each_text(p_settings) LOOP
        PERFORM set_config('app.' || setting.key, setting.value, true);
      END LOOP;
      EXECUTE format('SET LOCAL ROLE %I', p_owner);
      EXECUTE p_statement;
      GET DIAGNOSTICS touched = ROW_COUNT;
      RAISE EXCEPTION USING ERRCODE = 'PROBE',
        MESSAGE = CASE touched WHEN 1 THEN '${REACHED}' ELSE 'no row' END;
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLERRM;
    END $reach$`),
  );
  await tx.execute(
    sql`CREATE TEMP TABLE reach_call (owner text, settings jsonb, prepare text, statement text, outcome text) ON COMMIT DROP`,
  );
  await tx.execute(sql`
    CREATE FUNCTION pg_temp.reach_in_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.outcome := pg_temp.reach(NEW.owner, NEW.settings, NEW.prepare, NEW.statement);
      RETURN NEW;
    END $$`);
  await tx.execute(sql`
    CREATE TRIGGER reach_call_runs BEFORE INSERT ON pg_temp.reach_call
    FOR EACH ROW EXECUTE FUNCTION pg_temp.reach_in_trigger()`);
};

const wordsOf = (
  changes: readonly WordChange[],
  word: "from" | "to",
  separator: string,
) =>
  changes
    .map((change) => `${quoted(change.column)} = '${change[word]}'`)
    .join(separator);

const probeStatement = (
  { changes, statement, table }: TableUse,
  columns: readonly Column[],
): string | null => {
  const target = quotedTable(table);
  if (statement === STATEMENT.insert) {
    const insertable = columns.filter((column) => column.insertable);
    return insertable.length === 0 ? null : insertRow(table, insertable);
  }
  if (changes.length > 0) {
    return `UPDATE ${target} SET ${wordsOf(changes, "to", ", ")} WHERE ${wordsOf(changes, "from", " AND ")}`;
  }
  const column = columns.find(
    ({ readable, updatable }) =>
      readable && (statement !== STATEMENT.update || updatable),
  );
  if (column === undefined) {
    return null;
  }
  const name = quoted(column.name);
  switch (statement) {
    case STATEMENT.read:
      return `SELECT ${name} FROM ${target}`;
    case STATEMENT.lock:
      return `SELECT ${name} FROM ${target} FOR KEY SHARE`;
    case STATEMENT.update:
      return `UPDATE ${target} SET ${name} = ${name}`;
    case STATEMENT.delete:
      return `DELETE FROM ${target} WHERE ${name} IS NOT DISTINCT FROM ${name}`;
    default:
      statement satisfies never;
      return panic("Unknown statement");
  }
};

/** What the seeded row has to be before `use` can apply to it. */
const prepareFor = (
  { changes, statement, table }: TableUse,
  forced: ReadonlySet<string>,
) => {
  const target = quotedTable(table);
  if (statement === STATEMENT.insert) {
    return `TRUNCATE ${target}`;
  }
  if (changes.length === 0) {
    return "SELECT 1";
  }
  const seed = `UPDATE ${target} SET ${wordsOf(changes, "from", ", ")}`;
  return forced.has(table)
    ? `ALTER TABLE ${target} NO FORCE ROW LEVEL SECURITY; ${seed}; ALTER TABLE ${target} FORCE ROW LEVEL SECURITY`
    : seed;
};

const runProbe = async (
  tx: Tx,
  { fires, owner, source }: OwnerFunction,
  { prepare, statement }: { prepare: string; statement: string },
) => {
  const settings = JSON.stringify(settingsOf(source));
  const call = sql`${owner}::text, ${settings}::text::jsonb, ${prepare}::text, ${statement}::text`;
  const answers = await rowsOf(
    tx,
    v.object({ outcome: v.string() }),
    fires
      ? sql`INSERT INTO pg_temp.reach_call (owner, settings, prepare, statement) VALUES (${call}) RETURNING outcome`
      : sql`SELECT pg_temp.reach(${call}) AS outcome`,
  );
  return answers.at(0)?.outcome ?? panic("A probe answers");
};

const columnKey = (owner: string, table: string) => `${owner} ${table}`;

const usesOfFunction = (
  { name, owner, source }: OwnerFunction,
  tables: readonly GuardedTable[],
): SourceUses => {
  // Row security passes over the owner of a table that does not force it.
  const applied = tables.filter(
    (table) => table.forced || table.owner !== owner,
  );
  const written = tableUsesOf(
    source,
    new Set(applied.map(({ table }) => table)),
  );
  const atRunTime = RUN_TIME_TABLES.get(name);
  if (atRunTime === undefined) {
    return written;
  }
  return {
    unread: [],
    uses: [
      ...written.uses,
      ...applied.filter(atRunTime.covers).flatMap(({ table }) =>
        atRunTime.statements.map((statement) => ({
          changes: [],
          statement,
          table,
        })),
      ),
    ],
  };
};

/**
 * Runs every statement form of every SECURITY DEFINER function as its owner.
 * Seeds and rewrites tables, so only call it in a transaction rolled back.
 */
export const readOwnerFunctionReach = async (tx: Tx) => {
  const functions = await readOwnerFunctions(tx);
  const tables = await readGuardedTables(tx);
  const read = functions.map((routine) => ({
    routine,
    ...usesOfFunction(routine, tables),
  }));
  const probed = [
    ...new Set(read.flatMap(({ uses }) => uses.map(({ table }) => table))),
  ];
  const owners = [...new Set(functions.map(({ owner }) => owner))];
  const seeded = await readSeededTables(tx, probed);
  const columns = Map.groupBy(
    await readColumns(tx, seeded, owners),
    ({ owner, table }) => columnKey(owner, table),
  );
  const columnsOf = (owner: string, table: string) =>
    columns.get(columnKey(owner, table)) ?? panic(`${table} has no columns`);
  const anyOwner = owners.at(0) ?? panic("A database has owner functions");
  const forced = new Set(
    tables.filter((table) => table.forced).map(({ table }) => table),
  );
  await seedRows(tx, {
    columnsOf: (table) => columnsOf(anyOwner, table),
    forced,
    tables: seeded,
  });
  for (const owner of owners) {
    // As a migration does before it acts as a role it created.
    await tx.execute(
      sql.raw(`DO $grant$ BEGIN
        IF CURRENT_USER <> '${owner}' THEN
          EXECUTE format('GRANT %I TO CURRENT_USER WITH SET TRUE', '${owner}');
        END IF; END $grant$`),
    );
  }
  await installProbe(tx);
  const gaps: string[] = [];
  const reached: string[] = [];
  for (const { routine, uses } of read) {
    for (const use of uses) {
      const statement = probeStatement(
        use,
        columnsOf(routine.owner, use.table),
      );
      const outcome =
        statement === null
          ? "no permitted column"
          : await runProbe(tx, routine, {
              prepare: prepareFor(use, forced),
              statement,
            });
      const label = `${routine.name}: ${use.statement} ${use.table}`;
      if (outcome === REACHED) {
        reached.push(label);
      } else {
        gaps.push(`${label}: ${outcome}`);
      }
    }
  }
  return {
    gaps: gaps.toSorted(),
    reached,
    unread: read.flatMap(({ routine, unread }) =>
      unread.map((form) => `${routine.name}: ${form}`),
    ),
    unrestricted: functions
      .filter(({ unrestricted }) => unrestricted)
      .map(({ name }) => name),
  };
};
