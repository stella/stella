/**
 * The usage counts' references to skills and style sets carry the
 * organization, as their references to templates and playbooks do, so a
 * count can never point at another organization's item. A skill's and a style
 * set's `(id, organization_id)` key is an online unique index
 * (`LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES`) the indexes phase builds; each
 * repair here then replaces the single-column reference with one that carries
 * the organization, NOT VALID in one transaction with the drop, and validates
 * it.
 */

import { panic } from "better-result";

import { isRecord } from "../lib/type-guards";
import {
  dropReplacedForeignKey,
  replaceWithOrganizationForeignKey,
  validateOnlineConstraints,
} from "./online-ddl";
import type {
  OnlineConstraintValidation,
  OrganizationForeignKeyReplacement,
} from "./online-ddl";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
} from "./online-migration-connection";
import {
  LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES,
  ONLINE_UNIQUE_INDEX_NAMES,
} from "./online-unique-indexes";

const INTRODUCED_BY = "20261207100000_library_usage_org_keys";

type LibraryUsageOrganizationKey = OrganizationForeignKeyReplacement & {
  /** The referenced table's `(id, organization_id)` unique index. */
  referencedIndex: string;
};

export const LIBRARY_USAGE_ORGANIZATION_KEYS = [
  {
    tableName: "library_usage_items",
    constraintName: "library_usage_items_skill_fk",
    column: "skill_id",
    referencedTable: "agent_skills",
    referencedIndex: ONLINE_UNIQUE_INDEX_NAMES.AGENT_SKILLS_ID_ORG_UIDX,
    legacyConstraintName: "library_usage_items_skill_id_agent_skills_id_fk",
  },
  {
    tableName: "library_usage_items",
    constraintName: "library_usage_items_style_set_fk",
    column: "style_set_id",
    referencedTable: "style_sets",
    referencedIndex: ONLINE_UNIQUE_INDEX_NAMES.STYLE_SETS_ID_ORG_UIDX,
    legacyConstraintName: "library_usage_items_style_set_id_style_sets_id_fk",
  },
] as const satisfies readonly LibraryUsageOrganizationKey[];

/** The references the repairs validate, for the online phase's census. */
export const LIBRARY_USAGE_ORGANIZATION_KEY_CONSTRAINTS =
  LIBRARY_USAGE_ORGANIZATION_KEYS.map(
    ({ tableName, constraintName }) =>
      ({ tableName, constraintName }) satisfies OnlineConstraintValidation,
  );

/**
 * The catalog identity of one key: the referenced index as declared and
 * ready, the reference by name, whether it is exactly the declared one, and
 * whether the replaced single-column reference is still there.
 */
const READ_KEY_STATE_SQL = `
WITH target AS (
  SELECT
    to_regclass('public.' || quote_ident($1)) AS table_id,
    to_regclass('public.' || quote_ident($4)) AS referenced_id,
    to_regclass('public.' || quote_ident($5)) AS index_id
),
key_columns AS (
  SELECT
    ARRAY[
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = t.table_id AND attname = $6 AND NOT attisdropped),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = t.table_id AND attname = 'organization_id' AND NOT attisdropped)
    ]::smallint[] AS source_columns,
    ARRAY[
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = t.referenced_id AND attname = 'id' AND NOT attisdropped),
      (SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid = t.referenced_id AND attname = 'organization_id' AND NOT attisdropped)
    ]::smallint[] AS referenced_columns
  FROM target t
)
SELECT
  t.table_id IS NOT NULL AND t.referenced_id IS NOT NULL AS "tablesPresent",
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    WHERE i.indexrelid = t.index_id AND i.indrelid = t.referenced_id
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
      AND substr(
        pg_catalog.pg_get_indexdef(i.indexrelid),
        strpos(pg_catalog.pg_get_indexdef(i.indexrelid), ' ON ') + 1
      ) = $7
  ) AS "indexReady",
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = t.table_id AND c.conname = $2
  ) AS "keyPresent",
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = t.table_id AND c.conname = $2
      AND c.contype = 'f' AND c.confrelid = t.referenced_id
      AND c.conindid = t.index_id
      AND c.conkey = k.source_columns AND c.confkey = k.referenced_columns
      AND c.confupdtype = 'a' AND c.confdeltype = 'c' AND c.confmatchtype = 's'
      AND NOT c.condeferrable AND NOT c.condeferred
  ) AS "keyReady",
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = t.table_id AND c.conname = $2 AND c.convalidated
  ) AS "keyValidated",
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = t.table_id AND c.conname = $3
  ) AS "legacyPresent"
FROM target t, key_columns k`;

type KeyState = {
  indexReady: boolean;
  keyPresent: boolean;
  keyValidated: boolean;
  legacyPresent: boolean;
};

const STATE_FIELDS = [
  "tablesPresent",
  "indexReady",
  "keyPresent",
  "keyReady",
  "keyValidated",
  "legacyPresent",
] as const;

const expectedIndexBody = (key: LibraryUsageOrganizationKey): string => {
  const index = LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES.find(
    ({ name }) => name === key.referencedIndex,
  );
  if (index === undefined || index.tableName !== key.referencedTable) {
    return panic(
      `${key.constraintName}: ${key.referencedIndex} is not the declared key of ${key.referencedTable}`,
    );
  }
  return index.definitionBody;
};

const readKeyState = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  key: LibraryUsageOrganizationKey,
): Promise<KeyState> => {
  const row = (
    await connection.query(READ_KEY_STATE_SQL, [
      key.tableName,
      key.constraintName,
      key.legacyConstraintName,
      key.referencedTable,
      key.referencedIndex,
      key.column,
      expectedIndexBody(key),
    ])
  ).at(0);
  if (
    !isRecord(row) ||
    STATE_FIELDS.some((field) => typeof row[field] !== "boolean")
  ) {
    return panic(`${key.constraintName}: catalog state has an invalid shape`);
  }
  // The schema migrations create both tables before the online phase runs.
  if (row["tablesPresent"] !== true) {
    return panic(`${key.constraintName}: a table it joins is missing`);
  }
  // A constraint of this name that is not the declared reference was made by
  // hand; replacing it is an operator's decision, not the repair's.
  if (row["keyPresent"] === true && row["keyReady"] !== true) {
    return panic(
      `${key.constraintName} exists but is not the declared organization reference`,
    );
  }
  return {
    indexReady: row["indexReady"] === true,
    keyPresent: row["keyPresent"] === true,
    keyValidated: row["keyValidated"] === true,
    legacyPresent: row["legacyPresent"] === true,
  };
};

const organizationKeyRepair = (
  key: LibraryUsageOrganizationKey,
): OnlineRepair => ({
  name: key.constraintName,
  introducedBy: INTRODUCED_BY,
  readCompletion: async (connection) => {
    const state = await readKeyState(connection, key);
    if (!state.keyPresent || state.legacyPresent) {
      return {
        type: "incomplete",
        reason: `${key.constraintName} has not replaced ${key.legacyConstraintName}`,
      };
    }
    return state.keyValidated
      ? { type: "complete" }
      : {
          type: "incomplete",
          reason: `${key.constraintName} is not validated`,
        };
  },
  repair: async (connection, tables) => {
    const state = await readKeyState(connection, key);
    if (!state.keyPresent || state.legacyPresent) {
      if (!state.keyPresent && !state.indexReady) {
        return panic(
          `${key.constraintName}: ${key.referencedIndex} is missing, stale or not ready`,
        );
      }
      const installed = await tables.run({
        target: { tableName: key.tableName, name: key.constraintName },
        kind: "index_repair",
        work: async (session) => {
          await session.run(
            state.keyPresent
              ? dropReplacedForeignKey(key)
              : replaceWithOrganizationForeignKey(key),
          );
        },
      });
      if (installed.type === "deferred") {
        return installed;
      }
    }
    return await validateOnlineConstraints({
      connection,
      tables,
      constraints: [key],
    });
  },
});

export const LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS =
  LIBRARY_USAGE_ORGANIZATION_KEYS.map(organizationKeyRepair);
