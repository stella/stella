import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  PDF_HIDDEN_TEXT_STATUS,
  PDF_HIDDEN_TEXT_STATUSES,
  PDF_NOT_CHECKED_REASONS,
} from "@/api/lib/files/pdf-hidden-text-check-domain";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import {
  bytea,
  organization,
  ownerPolicy,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  wsOrganizationPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";

const literal = (value: string) => sql.raw(`'${value}'`);
const literals = (values: readonly string[]) =>
  sql.join(values.map(literal), sql.raw(","));

/**
 * What the last reading of a PDF version found of text its pages do not show.
 * A version without a row has not been checked.
 */
export const pdfHiddenTextChecks = p.pgTable(
  "pdf_hidden_text_checks",
  {
    ...entityFeatureGateColumns(),
    entityVersionId:
      safeUuid<"entityVersion">("entity_version_id").primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** Digest of the file that was read. */
    sourceSha256Hex: p.varchar("source_sha256_hex", { length: 64 }).notNull(),
    outcome: p.text("outcome", { enum: PDF_HIDDEN_TEXT_STATUSES }).notNull(),
    notCheckedReason: p.text("not_checked_reason", {
      enum: PDF_NOT_CHECKED_REASONS,
    }),
    /** Pages that hold text they do not show; counted without decrypting. */
    hiddenPageCount: p.integer("hidden_page_count").notNull(),
    /** The hidden text with its places, encrypted JSON. */
    findingsCiphertext: bytea("findings_ciphertext"),
    findingsIv: bytea("findings_iv"),
    checkedAt: timestamptz("checked_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        columns: [table.entityVersionId, table.entityId, table.workspaceId],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
        name: "pdf_hidden_text_checks_version_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "pdf_hidden_text_checks_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "pdf_hidden_text_checks_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "pdf_hidden_text_checks_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "pdf_hidden_text_checks_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .index("pdf_hidden_text_checks_entity_workspace_idx")
      .on(table.entityId, table.workspaceId),
    p
      .index("pdf_hidden_text_checks_workspace_organization_outcome_idx")
      .on(table.workspaceId, table.organizationId, table.outcome),
    p.check(
      "pdf_hidden_text_checks_source_hash_check",
      sql`${table.sourceSha256Hex} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "pdf_hidden_text_checks_state_check",
      sql`(
        ${table.outcome} = ${literal(PDF_HIDDEN_TEXT_STATUS.found)}
        AND ${table.hiddenPageCount} > 0
        AND ${table.findingsCiphertext} IS NOT NULL
        AND ${table.findingsIv} IS NOT NULL
        AND ${table.notCheckedReason} IS NULL
      ) OR (
        ${table.outcome} = ${literal(PDF_HIDDEN_TEXT_STATUS.noneFound)}
        AND ${table.hiddenPageCount} = 0
        AND ${table.findingsCiphertext} IS NULL
        AND ${table.findingsIv} IS NULL
        AND ${table.notCheckedReason} IS NULL
      ) OR (
        ${table.outcome} = ${literal(PDF_HIDDEN_TEXT_STATUS.notChecked)}
        AND ${table.hiddenPageCount} = 0
        AND ${table.findingsCiphertext} IS NULL
        AND ${table.findingsIv} IS NULL
        AND ${table.notCheckedReason} IS NOT NULL
        AND ${table.notCheckedReason} IN (${literals(PDF_NOT_CHECKED_REASONS)})
      )`,
    ),
    ownerPolicy("pdf_hidden_text_checks"),
    ...wsOrganizationPolicies("pdf_hidden_text_checks", {
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);
