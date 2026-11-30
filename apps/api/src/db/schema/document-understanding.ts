import { sql } from "drizzle-orm";

import { DOCUMENT_STRUCTURE_SOURCES } from "@/api/lib/document-understanding/layers";
import type {
  DocumentStructure,
  DocumentStructureSource,
} from "@/api/lib/document-understanding/layers";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  jsonb,
  organization,
  p,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  wsOrganizationPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions, fields } from "./entities";

const STRUCTURE_SOURCE_SQL_VALUES = sql.raw(
  DOCUMENT_STRUCTURE_SOURCES.map((source) => `'${source}'`).join(", "),
);

// The document-processing worker writes through the owner connection.
const OWNER_CONDITION = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_understanding_records'::regclass)`,
);

/**
 * What stella knows about one file of one entity version, built in layers:
 * structure (pages, sheets, headings, block ids and readability; no model),
 * description and facts. Each layer carries its own builder
 * version, so a version bump rebuilds only that layer. A layer is a
 * projection with no lifecycle: its content, builder version and build time
 * are set together, and `documentUnderstandingLayerState` derives whether it
 * is missing, stale or ready. An index into the
 * source, never evidence: consumers re-read and cite the source span.
 */
export const documentUnderstandingRecords = p.pgTable(
  "document_understanding_records",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"documentUnderstandingRecord">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    fieldId: safeUuid<"field">("field_id").notNull(),
    /** UUIDv7 stored in `fields.content.id`; deliberately not a table FK. */
    sourceFileId: p.uuid("source_file_id").notNull(),
    sourceSha256Hex: p.varchar("source_sha256_hex", { length: 64 }).notNull(),
    /** Builder version of `structure`; a lower one is rebuilt lazily. */
    structureVersion: p.smallint("structure_version"),
    /** Which reading built `structure`; an OCR reading outranks the native one. */
    structureSource: p
      .text("structure_source", { enum: DOCUMENT_STRUCTURE_SOURCES })
      .$type<DocumentStructureSource>(),
    /** Pages, sheets, headings, block ids and per-unit readability. */
    structure: jsonb("structure").$type<DocumentStructure>(),
    structureBuiltAt: timestamptz("structure_built_at"),
    /** Builder version of `description`; unset until that layer has a builder. */
    descriptionVersion: p.smallint("description_version"),
    /** What the file is, with one line per section and its locator. */
    description: jsonb("description").$type<Record<string, unknown>>(),
    descriptionBuiltAt: timestamptz("description_built_at"),
    /** Builder version of `facts`; unset until that layer has a builder. */
    factsVersion: p.smallint("facts_version"),
    /** Typed facts, each with its locator and verbatim quote. */
    facts: jsonb("facts").$type<Record<string, unknown>>(),
    factsBuiltAt: timestamptz("facts_built_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("document_understanding_records_source_uidx")
      .on(table.organizationId, table.entityVersionId, table.fieldId),
    p
      .index("document_understanding_records_workspace_version_idx")
      .on(table.workspaceId, table.entityVersionId),
    p
      .index("document_understanding_records_entity_workspace_idx")
      .on(table.entityId, table.workspaceId),
    p
      .index("document_understanding_records_field_workspace_idx")
      .on(table.fieldId, table.workspaceId),
    p
      .foreignKey({
        columns: [table.entityVersionId, table.entityId, table.workspaceId],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
        name: "document_understanding_records_version_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "document_understanding_records_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.fieldId, table.workspaceId],
        foreignColumns: [fields.id, fields.workspaceId],
        name: "document_understanding_records_field_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "document_understanding_records_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "document_understanding_records_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p.check(
      "document_understanding_records_source_sha256_hex_check",
      sql`${table.sourceSha256Hex} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "document_understanding_records_structure_source_values_check",
      sql`${table.structureSource} IS NULL OR ${table.structureSource} IN (${STRUCTURE_SOURCE_SQL_VALUES})`,
    ),
    // A layer's content, builder version and build time are set together.
    p.check(
      "document_understanding_records_structure_together_check",
      sql`(${table.structure} IS NULL) = (${table.structureVersion} IS NULL)
        AND (${table.structure} IS NULL) = (${table.structureSource} IS NULL)
        AND (${table.structure} IS NULL) = (${table.structureBuiltAt} IS NULL)
        AND (${table.structureVersion} IS NULL OR ${table.structureVersion} > 0)`,
    ),
    p.check(
      "document_understanding_records_description_together_check",
      sql`(${table.description} IS NULL) = (${table.descriptionVersion} IS NULL)
        AND (${table.description} IS NULL) = (${table.descriptionBuiltAt} IS NULL)
        AND (${table.descriptionVersion} IS NULL OR ${table.descriptionVersion} > 0)`,
    ),
    p.check(
      "document_understanding_records_facts_together_check",
      sql`(${table.facts} IS NULL) = (${table.factsVersion} IS NULL)
        AND (${table.facts} IS NULL) = (${table.factsBuiltAt} IS NULL)
        AND (${table.factsVersion} IS NULL OR ${table.factsVersion} > 0)`,
    ),
    p.pgPolicy("document_understanding_records_owner", {
      for: "all",
      to: "public",
      using: OWNER_CONDITION,
      withCheck: OWNER_CONDITION,
    }),
    ...wsOrganizationPolicies("document_understanding_records", {
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [table.fieldId, { target: "fields", kind: "owned-content" }],
      ]),
    }),
  ],
);
