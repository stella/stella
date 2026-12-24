import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import type { DecisionIdentifier } from "@stll/legal-ast/decision-identifier";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import { entityFeaturePolicies } from "../entity-feature-policies";
import {
  jsonb,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  wsOrganizationReadOnlyPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";

const WITHOUT_TARGET = ["unresolved", "ambiguous", "not_checked"] as const;

const isOwner = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.document_citations'::regclass)`,
);

/** A typed occurrence in one extraction. Equal spans may cite several authorities. */
export const documentCitations = p.pgTable(
  "document_citations",
  {
    ...entityFeatureGateColumns(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    extractedAt: timestamptz("extracted_at").notNull(),
    ordinal: p.integer().notNull(),
    start: p.integer("start_offset").notNull(),
    end: p.integer("end_offset").notNull(),
    rawText: p.text("raw_text").notNull(),
    page: p.integer(),
    jurisdiction: p.text(),
    kind: p.text({ enum: ["decision", "provision"] }).notNull(),
    identifier: jsonb("decision_identifier").$type<DecisionIdentifier>(),
    reference: jsonb("provision_reference").$type<ProvisionReference>(),
    eli: p.text(),
    anchor: p.text(),
    resolution: p.text({ enum: ["resolved", ...WITHOUT_TARGET] }).notNull(),
    // Resolution is a snapshot. Rebuilding a public corpus must not delete
    // historical occurrences or block maintenance on that corpus.
    decisionId: safeUuid<"caseLawDecision">("decision_id"),
    legislationDocumentId: safeUuid<"legislationDocument">(
      "legislation_document_id",
    ),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.primaryKey({
      name: "document_citations_pk",
      columns: [table.entityVersionId, table.ordinal],
    }),
    p
      .foreignKey({
        name: "document_citations_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "document_citations_entity_workspace_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "document_citations_version_entity_workspace_fk",
        columns: [table.entityVersionId, table.entityId, table.workspaceId],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .index("document_citations_workspace_entity_idx")
      .on(table.workspaceId, table.entityId, table.extractedAt, table.ordinal),
    p
      .index("document_citations_workspace_decision_idx")
      .on(table.workspaceId, table.decisionId)
      .where(sql`${table.decisionId} IS NOT NULL`),
    p
      .index("document_citations_workspace_legislation_idx")
      .on(table.workspaceId, table.legislationDocumentId)
      .where(sql`${table.legislationDocumentId} IS NOT NULL`),
    p.check(
      "document_citations_location_check",
      sql`${table.ordinal} >= 0 AND ${table.start} >= 0 AND ${table.end} > ${table.start} AND ${table.rawText} <> '' AND char_length(${table.rawText}) <= 500 AND (${table.page} IS NULL OR ${table.page} > 0)`,
    ),
    p.check(
      "document_citations_reference_check",
      sql`(
    ${table.kind} = 'decision' AND ${table.identifier} IS NOT NULL AND jsonb_typeof(${table.identifier}) = 'object'
    AND ${table.reference} IS NULL AND ${table.eli} IS NULL AND ${table.anchor} IS NULL
  ) OR (
    ${table.kind} = 'provision' AND ${table.identifier} IS NULL
    AND ${table.reference} IS NOT NULL AND jsonb_typeof(${table.reference}) = 'object'
    AND (
      (${table.eli} IS NOT NULL AND ${table.eli} <> '' AND ${table.anchor} IS NOT NULL AND ${table.anchor} <> '')
      OR (${table.resolution} = 'ambiguous' AND ${table.eli} IS NULL AND ${table.anchor} IS NULL)
    )
  )`,
    ),
    p.check(
      "document_citations_resolution_check",
      sql`(
    ${table.resolution} IN (${sql
      .join(
        WITHOUT_TARGET.map((status) => sql`${status}`),
        sql`, `,
      )
      .inlineParams()}) AND ${table.decisionId} IS NULL AND ${table.legislationDocumentId} IS NULL
  ) OR (
    ${table.resolution} = 'resolved' AND
    ((${table.kind} = 'decision') = (${table.decisionId} IS NOT NULL)) AND
    ((${table.kind} = 'provision') = (${table.legislationDocumentId} IS NOT NULL))
  )`,
    ),
    p.pgPolicy("document_citations_owner", {
      for: "all",
      to: "public",
      using: isOwner,
      withCheck: isOwner,
    }),
    ...wsOrganizationReadOnlyPolicies("document_citations"),
    ...entityFeaturePolicies(
      table,
      new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
  ],
);
