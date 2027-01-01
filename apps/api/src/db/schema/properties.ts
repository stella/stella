import * as p from "drizzle-orm/pg-core";

import { PLAYBOOK_VERSION_SOURCES } from "@/api/lib/workflow/playbook-positions";
import type { PlaybookVersionSource } from "@/api/lib/workflow/playbook-positions";

import {
  isNotNull,
  jsonb,
  organization,
  orgPolicies,
  PROPERTY_ROLES,
  PROPERTY_STATUSES,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
  wsPolicies,
} from "./common";
import type {
  ConditionNode,
  EntityKind,
  PlaybookDefinitionStatus,
  PlaybookPositions,
  PlaybookScope,
  PropertyContent,
  PropertyTool,
} from "./common";
import { workspaces } from "./contacts";

export const properties = p.pgTable(
  "properties",
  {
    id: pUuid<"property">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 256 }).notNull(),
    status: p.text("status", { enum: PROPERTY_STATUSES }).notNull(),
    content: jsonb().$type<PropertyContent>().notNull(),
    tool: jsonb().$type<PropertyTool>().notNull(),
    system: p.boolean().notNull().default(false),
    kinds: p.varchar({ length: 64 }).array().$type<EntityKind>(),
    // Structural role (see PROPERTY_ROLES): identifies the document-type
    // classifier by identity rather than by the literal name "Document Type".
    // Null for ordinary properties.
    role: p.text("role", { enum: PROPERTY_ROLES }),
    // Correlates a property materialized by a playbook back to the bundle
    // column (its `sourceId`) that produced it, so re-applying matches by
    // identity rather than name: survives renames and never collides across
    // playbooks or with manually-created columns. Null for any property not
    // created by a playbook.
    playbookSourceId: p.uuid("playbook_source_id"),
    // Which playbook currently owns this column. Deleting the playbook nulls
    // this rather than cascading: a column holds extracted answers and graded
    // verdicts for every document in its workspace, and one org-level delete
    // must not erase that work across every matter the playbook ever touched.
    // An orphaned column keeps working as a plain column from the rules already
    // copied into `tool`, and re-running a playbook re-adopts it by
    // `playbookSourceId` (see `materializePlaybookRun`). Judgment itself lives
    // in `document_review_findings`, which never referenced a playbook at all.
    playbookDefinitionId: safeUuid<"playbookDefinition">(
      "playbook_definition_id",
    ).references(() => playbookDefinitions.id, { onDelete: "set null" }),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("properties_workspace_id_idx").on(table.workspaceId),
    p
      .index("properties_workspace_playbook_definition_idx")
      .on(table.workspaceId, table.playbookDefinitionId),
    p.unique("properties_id_ws_unq").on(table.id, table.workspaceId),
    // At most one document-type classifier per workspace: makes a second
    // classifier (which would make routing ambiguous) structurally impossible.
    p
      .uniqueIndex("properties_ws_document_type_classifier_unq")
      .on(table.workspaceId)
      .where(sql`${table.role} = 'document-type-classifier'`),
    ...wsPolicies({ columns: table }),
  ],
);

export const propertyDependencies = p.pgTable(
  "property_dependencies",
  {
    id: pUuid<"propertyDependency">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    propertyId: safeUuid<"property">("property_id").notNull(),
    dependsOnPropertyId: safeUuid<"property">(
      "depends_on_property_id",
    ).notNull(),
    condition: jsonb().$type<ConditionNode>(),
  },
  (table) => [
    p
      .uniqueIndex(
        "property_dependencies_property_id_depends_on_property_id_key",
      )
      .on(table.propertyId, table.dependsOnPropertyId),
    p.index("property_dependencies_property_id_idx").on(table.propertyId),
    p
      .index("property_dependencies_depends_on_property_id_idx")
      .on(table.dependsOnPropertyId),
    p.check(
      "property_dependencies_no_self_reference_check",
      sql`${table.propertyId} != ${table.dependsOnPropertyId}`,
    ),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.dependsOnPropertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("restrict"),
    p.index("property_dependencies_workspace_id_idx").on(table.workspaceId),
    ...wsPolicies({ columns: table }),
  ],
);

// -- Playbook definitions --

// The accepted `source` values, derived from the const the writers use, so the
// column and the type cannot drift apart.
const VERSION_SOURCE_SQL_VALUES = sql.join(
  PLAYBOOK_VERSION_SOURCES.map((value) => sql.raw(`'${value}'`)),
  sql`, `,
);

export const PLAYBOOK_DOCUMENT_TYPE_CONSTRAINT =
  "playbook_definitions_document_type_fk";

/**
 * An org-scoped playbook definition: a saved, reusable set of graded
 * Positions. It joins clauses and templates under the org-level
 * knowledge area; runs (materialized columns, findings, redlines) are
 * workspace-scoped and resolved separately. `positions` is the
 * version-tagged JSONB container; `scope` targets document types,
 * counterparties, and matters.
 */
export const playbookDefinitions = p.pgTable(
  "playbook_definitions",
  {
    id: pUuid<"playbookDefinition">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 256 }).notNull(),
    // Stable bundled-starter provenance. Null for authored/imported playbooks;
    // unique per organization so retries and repeated card clicks converge on
    // the same editable definition even after the user renames it.
    starterId: p.varchar("starter_id", { length: 64 }),
    description: p.text(),
    scope: jsonb().$type<PlaybookScope>(),
    // Derived from `scope.documentTypeKey` by the
    // `playbook_definitions_derive_document_type_key` trigger on every
    // insert and update; a value a writer supplies is replaced.
    documentTypeKey: p.text("document_type_key"),
    positions: jsonb().$type<PlaybookPositions>().notNull(),
    // Advisory approval status (v1): "draft" | "approved". Editing
    // (`update-by-id.ts`) always reverts this to "draft"; approving
    // (`approve.ts`) snapshots the current definition into
    // `playbookDefinitionVersions` and flips it to "approved". Nothing in
    // the run/review path hard-blocks on this — see
    // `PlaybookDefinitionStatus`.
    status: p
      .text("status")
      .notNull()
      .default("draft")
      .$type<PlaybookDefinitionStatus>(),
    approvedAt: timestamptz("approved_at"),
    approvedBy: p.text("approved_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Who last changed the playbook, written with `updated_at` by every
    // person's edit (`libraryEdit` in lib/library/last-editor.ts). Null when
    // no person is known, as for older rows history cannot attribute.
    updatedBy: p.text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("playbook_definitions_organization_id_idx")
      .on(table.organizationId),
    p
      .index("playbook_definitions_org_document_type_idx")
      .on(table.organizationId, table.documentTypeKey),
    p.foreignKey({
      name: PLAYBOOK_DOCUMENT_TYPE_CONSTRAINT,
      columns: [table.organizationId, table.documentTypeKey],
      foreignColumns: [documentTypes.organizationId, documentTypes.key],
    }),
    p
      .index("playbook_definitions_org_created_at_idx")
      .on(table.organizationId, table.createdAt),
    p
      .uniqueIndex("playbook_definitions_org_starter_id_uidx")
      .on(table.organizationId, table.starterId)
      .where(isNotNull(table.starterId)),
    p
      .unique("playbook_definitions_id_org_unq")
      .on(table.id, table.organizationId),
    ...orgPolicies(),
  ],
);

/**
 * Immutable snapshot of a `playbookDefinitions` row taken on each approval
 * (`approve.ts`). Mirrors `clauseVersions`/`templateVersions`: append-only,
 * one row per `(playbookDefinitionId, version)`, never updated in place.
 * `entities/versions/restore.ts` reads a row here and copies it back onto the
 * definition as a new draft; it never rewrites this table.
 *
 * Every row names why it was written (`source`). A review run pins "the
 * playbook's latest approved version", which is a filter on that column, not
 * the newest row: a snapshot taken for any other reason must not become the
 * standard a document was judged against. The column has no default, so a new
 * writer has to decide, and `PLAYBOOK_VERSION_SOURCES` has to grow before it
 * can write anything but an approval.
 */
export const playbookDefinitionVersions = p.pgTable(
  "playbook_definition_versions",
  {
    id: pUuid<"playbookDefinitionVersion">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    playbookDefinitionId: safeUuid<"playbookDefinition">(
      "playbook_definition_id",
    ).notNull(),
    version: p.integer().notNull(),
    source: p.text("source").notNull().$type<PlaybookVersionSource>(),
    name: p.varchar({ length: 256 }).notNull(),
    description: p.text(),
    scope: jsonb().$type<PlaybookScope>(),
    positions: jsonb().$type<PlaybookPositions>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
  },
  (table) => [
    p
      .uniqueIndex("playbook_def_versions_def_version_uidx")
      .on(table.playbookDefinitionId, table.version),
    p
      .foreignKey({
        name: "playbook_def_versions_def_fk",
        columns: [table.playbookDefinitionId, table.organizationId],
        foreignColumns: [
          playbookDefinitions.id,
          playbookDefinitions.organizationId,
        ],
      })
      .onDelete("cascade"),
    p
      .index("playbook_def_versions_organization_id_idx")
      .on(table.organizationId),
    p.check(
      "playbook_def_versions_source_values_check",
      sql`${table.source} IN (${VERSION_SOURCE_SQL_VALUES})`,
    ),
    ...orgPolicies(),
  ],
);

// -- Document types --

/**
 * An org-owned, editable taxonomy of document TYPES (e.g. "Share
 * Purchase Agreement"). `key` is a stable slug that playbook scopes and
 * run-time gating reference; `label` is the human-facing name shown in
 * the workspace "Document Type" classifier. Seeded from
 * `DEFAULT_DOCUMENT_TYPES` and editable per org. RLS mirrors
 * `playbookDefinitions`.
 */
export const documentTypes = p.pgTable(
  "document_types",
  {
    id: pUuid<"documentType">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    key: p.varchar({ length: 128 }).notNull(),
    label: p.varchar({ length: 256 }).notNull(),
    /**
     * The names the type had before, oldest first. Documents and playbook
     * columns keep the name they were given, so these still lead to the type
     * (`@stll/api-contract/document-type-names`). They go with the type.
     */
    formerNames: jsonb("former_names").$type<string[]>().notNull().default([]),
    sortOrder: p.integer("sort_order").notNull().default(0),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("document_types_org_sort_idx")
      .on(table.organizationId, table.sortOrder),
    p.unique("document_types_org_key_unq").on(table.organizationId, table.key),
    ...orgPolicies(),
  ],
);

// -- Entities --
