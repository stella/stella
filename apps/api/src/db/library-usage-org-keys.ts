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

import { organizationKeyRepair } from "./online-ddl";
import type { OnlineConstraintValidation, TenantKey } from "./online-ddl";
import {
  LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES,
  ONLINE_UNIQUE_INDEX_NAMES,
} from "./online-unique-indexes";

const INTRODUCED_BY = "20261207120001_library_usage_org_keys";

const organizationKeyOf = (name: string) =>
  LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES.find(
    (index) => index.name === name,
  ) ?? panic(`${name} is not a declared library item organization key`);

export const LIBRARY_USAGE_ORGANIZATION_KEYS = [
  {
    tableName: "library_usage_items",
    index: organizationKeyOf(
      ONLINE_UNIQUE_INDEX_NAMES.AGENT_SKILLS_ID_ORG_UIDX,
    ),
    attachUnique: false,
    foreignKey: {
      name: "library_usage_items_skill_fk",
      column: "skill_id",
      onDelete: "cascade",
    },
    replaces: "library_usage_items_skill_id_agent_skills_id_fk",
    whenBlocked: "report",
  },
  {
    tableName: "library_usage_items",
    index: organizationKeyOf(ONLINE_UNIQUE_INDEX_NAMES.STYLE_SETS_ID_ORG_UIDX),
    attachUnique: false,
    foreignKey: {
      name: "library_usage_items_style_set_fk",
      column: "style_set_id",
      onDelete: "cascade",
    },
    replaces: "library_usage_items_style_set_id_style_sets_id_fk",
    whenBlocked: "report",
  },
] as const satisfies readonly TenantKey[];

/** The references the repairs validate, for the online phase's census. */
export const LIBRARY_USAGE_ORGANIZATION_KEY_CONSTRAINTS =
  LIBRARY_USAGE_ORGANIZATION_KEYS.map(
    ({ tableName, foreignKey }) =>
      ({
        tableName,
        constraintName: foreignKey.name,
      }) satisfies OnlineConstraintValidation,
  );

export const LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS =
  LIBRARY_USAGE_ORGANIZATION_KEYS.map((key) =>
    organizationKeyRepair(key, INTRODUCED_BY, {
      none: "Each key reads its own constraints and its index, and writes no row.",
    }),
  );
