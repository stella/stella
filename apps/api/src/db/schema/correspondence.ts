import type { SQLWrapper } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import type { CertifiedEmailEnvelope } from "@stll/api-contract/certified-email";
import {
  CORRESPONDENCE_AUTH_RESULTS,
  CORRESPONDENCE_CHANNELS,
  CORRESPONDENCE_DIRECTIONS,
  CORRESPONDENCE_DROP_REASONS,
  CORRESPONDENCE_HANDLING_STATES,
  CORRESPONDENCE_INTAKES,
  CORRESPONDENCE_SCAN_VERDICTS,
  CORRESPONDENCE_SENDER_KINDS,
  CORRESPONDENCE_SENDER_SCOPES,
  CORRESPONDENCE_SOURCES,
  type CorrespondenceActorDisplay,
  type CorrespondenceAddress,
  type CorrespondenceOriginalSignature,
} from "@stll/api-contract/correspondence";
import type { DataBoxStatedEnvelope } from "@stll/api-contract/data-box";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import {
  importProvenanceColumns,
  importProvenanceConstraints,
} from "../import-provenance-columns";
import {
  REVIEW_RESET_ORGANIZATION_SETTING,
  reviewResetOwnerPolicies,
} from "../review-reset-policies";
import {
  jsonb,
  organization,
  orgPolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
  wsOrganizationPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

const FORWARDED_INTAKES = CORRESPONDENCE_INTAKES.filter(
  (intake) => intake !== "direct",
);

const valuesSql = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

export const CORRESPONDENCE_OFFBOARDING_SETTING = {
  userId: "app.correspondence_offboarding_user_id",
  organizationId: "app.correspondence_offboarding_organization_id",
  scope: "app.correspondence_offboarding_scope",
  recordIds: "app.correspondence_offboarding_record_ids",
} as const;

export const CORRESPONDENCE_ERASURE_SETTING = {
  userId: "app.correspondence_erasure_user_id",
  recordIds: "app.correspondence_erasure_record_ids",
} as const;

export const CORRESPONDENCE_REVIEW_RESET_SETTING = {
  organizationId: REVIEW_RESET_ORGANIZATION_SETTING,
} as const;

// Resolve the owner through the catalog because deployment login names differ.
const currentUserOwnsCorrespondence = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence'::regclass)`;

const correspondenceSourceMaintenance = p
  .pgRole("stella_correspondence_source")
  .existing();

type SourceMaintenanceScopeColumns = {
  organizationId: SQLWrapper;
  workspaceId: SQLWrapper;
  recordId: SQLWrapper;
};

const sourceMaintenanceScope = ({
  organizationId,
  workspaceId,
  recordId,
}: SourceMaintenanceScopeColumns) => sql`
  ${organizationId} = nullif(current_setting('app.correspondence_source_organization_id', true), '')
  AND ${workspaceId} = nullif(current_setting('app.correspondence_source_workspace_id', true), '')::uuid
  AND ${recordId} = nullif(current_setting('app.correspondence_source_record_id', true), '')::uuid
`;

type SourceEntityMaintenanceScopeColumns = {
  workspaceId: SQLWrapper;
  entityId: SQLWrapper;
};

// The trigger supplies both identifiers from the entity row being deleted.
const sourceEntityMaintenanceScope = ({
  workspaceId,
  entityId,
}: SourceEntityMaintenanceScopeColumns) => sql`
  ${workspaceId} = nullif(current_setting('app.correspondence_source_workspace_id', true), '')::uuid
  AND ${entityId} = nullif(current_setting('app.correspondence_source_entity_id', true), '')::uuid
`;

const offboardingScopeCheck = sql`(
  current_setting(${sql.raw(`'${CORRESPONDENCE_OFFBOARDING_SETTING.scope}'`)}, true) = 'account'
  or (current_setting(${sql.raw(`'${CORRESPONDENCE_OFFBOARDING_SETTING.scope}'`)}, true) = 'organization'
    and organization_id = current_setting(${sql.raw(`'${CORRESPONDENCE_OFFBOARDING_SETTING.organizationId}'`)}, true))
)`;
const offboardingAssigneeCheck = sql`assignee_id = nullif(current_setting(${sql.raw(`'${CORRESPONDENCE_OFFBOARDING_SETTING.userId}'`)}, true), '')`;

export const correspondence = p.pgTable.withRLS(
  "correspondence",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"correspondence">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    direction: p.text("direction", { enum: CORRESPONDENCE_DIRECTIONS }),
    channel: p.text("channel", { enum: CORRESPONDENCE_CHANNELS }).notNull(),
    source: p
      .text("source", { enum: CORRESPONDENCE_SOURCES })
      .notNull()
      .default("delivery"),
    // The current uploaded source file; correspondence_sources owns its lifetime.
    // Removing a copy switches this pointer, deleting the record at its last source.
    sourceEntityId: safeUuid<"entity">("source_entity_id"),
    // Delivery provenance; correspondence_provenance_check binds these
    // columns to the source.
    intake: p.text("intake", { enum: CORRESPONDENCE_INTAKES }),
    authenticatedSenderAddress: p.text("authenticated_sender_address"),
    originalSignature:
      jsonb("original_signature").$type<CorrespondenceOriginalSignature>(),
    // The data-box message ID on the data-box channel.
    messageId: p.text("message_id"),
    // A data-box message's envelope as stated in its file; null for email.
    dataBox: jsonb("data_box_envelope").$type<DataBoxStatedEnvelope>(),
    // A certified email's certification data as stated in its file; null
    // on the other channels.
    certifiedEmail: jsonb(
      "certified_email_envelope",
    ).$type<CertifiedEmailEnvelope>(),
    contentHash: p.varchar("content_hash", { length: 64 }).notNull(),
    dedupKey: p.varchar("dedup_key", { length: 64 }).notNull(),
    from: jsonb("sender").$type<CorrespondenceAddress>().notNull(),
    to: jsonb("recipients_to").$type<CorrespondenceAddress[]>().notNull(),
    cc: jsonb("recipients_cc").$type<CorrespondenceAddress[]>().notNull(),
    subject: p.text("subject").notNull(),
    sentAt: timestamptz("sent_at"),
    receivedAt: timestamptz("received_at").notNull(),
    inReplyTo: p.text("in_reply_to"),
    references: jsonb("references").$type<string[]>().notNull(),
    bodyText: p.text("body_text").notNull(),
    bodyHtml: p.text("body_html"),
    spf: p.text("spf", { enum: CORRESPONDENCE_AUTH_RESULTS }),
    dkim: p.text("dkim", { enum: CORRESPONDENCE_AUTH_RESULTS }),
    dmarc: p.text("dmarc", { enum: CORRESPONDENCE_AUTH_RESULTS }),
    alignedIdentifier: p.text("aligned_identifier"),
    handlingState: p
      .text("handling_state", { enum: CORRESPONDENCE_HANDLING_STATES })
      .notNull()
      .default("new"),
    assigneeId: p
      .text("assignee_id")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...importProvenanceConstraints("correspondence", table),
    ...reviewResetOwnerPolicies("correspondence"),
    p.pgPolicy("correspondence_source_entity_maintenance", {
      for: "all",
      to: correspondenceSourceMaintenance,
      using: sourceEntityMaintenanceScope({
        workspaceId: table.workspaceId,
        entityId: table.sourceEntityId,
      }),
      withCheck: sql`false`,
    }),
    p.pgPolicy("correspondence_source_maintenance", {
      for: "all",
      to: correspondenceSourceMaintenance,
      using: sourceMaintenanceScope({
        organizationId: table.organizationId,
        workspaceId: table.workspaceId,
        recordId: table.id,
      }),
      withCheck: sourceMaintenanceScope({
        organizationId: table.organizationId,
        workspaceId: table.workspaceId,
        recordId: table.id,
      }),
    }),
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "correspondence_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_source_entity_workspace_fk",
        columns: [table.sourceEntityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("restrict"),
    p.unique("correspondence_id_ws_unq").on(table.id, table.workspaceId),
    p
      .uniqueIndex("correspondence_ws_dedup_uidx")
      .on(table.workspaceId, table.dedupKey),
    p
      .uniqueIndex("correspondence_ws_source_entity_uidx")
      .on(table.workspaceId, table.sourceEntityId),
    p
      .index("correspondence_ws_received_idx")
      .on(table.workspaceId, table.receivedAt.desc(), table.id.desc()),
    p
      .index("correspondence_ws_assignee_idx")
      .on(table.workspaceId, table.assigneeId, table.handlingState),
    p
      .index("correspondence_assignee_org_idx")
      .on(table.assigneeId, table.organizationId, table.id)
      .where(sql`${table.assigneeId} is not null`),
    p.check(
      "correspondence_intake_check",
      sql`${table.intake} in (${valuesSql(CORRESPONDENCE_INTAKES)})`,
    ),
    p.check(
      "correspondence_source_check",
      sql`${table.source} in (${valuesSql(CORRESPONDENCE_SOURCES)})`,
    ),
    p.check(
      "correspondence_provenance_check",
      sql`((${table.source} = 'delivery' and ${table.intake} is not null and ${table.authenticatedSenderAddress} is not null and ${table.spf} is not null and ${table.dkim} is not null and ${table.dmarc} is not null and ${table.sourceEntityId} is null) or (${table.source} = 'upload' and ${table.intake} is null and ${table.authenticatedSenderAddress} is null and ${table.spf} is null and ${table.dkim} is null and ${table.dmarc} is null and ${table.alignedIdentifier} is null and ${table.sourceEntityId} is not null)) is true`,
    ),
    p.check(
      "correspondence_original_signature_check",
      sql`((${table.intake} = 'direct' and ${table.originalSignature} is null) or (${table.intake} in (${valuesSql(FORWARDED_INTAKES)}) and ${table.originalSignature} = '{"status":"unverified"}'::jsonb) or (${table.source} = 'upload' and ${table.originalSignature} = '{"status":"unverified"}'::jsonb) or ((${table.intake} = 'forwarded_attachment' or ${table.source} = 'upload') and ${table.originalSignature}->>'status' = 'verified' and jsonb_typeof(${table.originalSignature}->'domain') = 'string' and length(${table.originalSignature}->>'domain') > 0)) is true`,
    ),
    p.check(
      "correspondence_direction_check",
      sql`((${table.channel} <> 'data_box' and ${table.direction} in (${valuesSql(CORRESPONDENCE_DIRECTIONS)})) or (${table.channel} = 'data_box' and ${table.direction} is null)) is true`,
    ),
    p.check(
      "correspondence_channel_check",
      sql`${table.channel} in (${valuesSql(CORRESPONDENCE_CHANNELS)})`,
    ),
    p.check(
      "correspondence_data_box_check",
      sql`((${table.channel} = 'data_box') = (${table.dataBox} is not null) and (${table.channel} <> 'data_box' or (${table.source} = 'upload' and ${table.messageId} is not null and jsonb_typeof(${table.dataBox}) = 'object' and ${table.dataBox}->>'messageId' = ${table.messageId} and not (${table.dataBox} ? 'directionBasis')))) is true`,
    ),
    // A certified email is only ever read from an uploaded file.
    p.check(
      "correspondence_certified_email_check",
      sql`((${table.channel} = 'pec') = (${table.certifiedEmail} is not null) and (${table.channel} <> 'pec' or (${table.source} = 'upload' and jsonb_typeof(${table.certifiedEmail}) = 'object' and ${table.certifiedEmail}->>'system' = 'pec'))) is true`,
    ),
    p.check(
      "correspondence_handling_check",
      sql`${table.handlingState} in (${valuesSql(CORRESPONDENCE_HANDLING_STATES)})`,
    ),
    p.check(
      "correspondence_hash_check",
      sql`${table.contentHash} ~ '^[0-9a-f]{64}$' and ${table.dedupKey} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "correspondence_auth_check",
      sql`${table.spf} in (${valuesSql(CORRESPONDENCE_AUTH_RESULTS)}) and ${table.dkim} in (${valuesSql(CORRESPONDENCE_AUTH_RESULTS)}) and ${table.dmarc} in (${valuesSql(CORRESPONDENCE_AUTH_RESULTS)})`,
    ),
    p.pgPolicy("correspondence_owner_offboarding_select", {
      for: "select",
      to: "public",
      // UPDATE also checks SELECT visibility of the cleared row. Admit only
      // the current bounded batch, never all unassigned correspondence.
      using: sql`${currentUserOwnsCorrespondence} and (${offboardingAssigneeCheck} or (${table.assigneeId} is null and ${table.id} = any(nullif(current_setting(${sql.raw(`'${CORRESPONDENCE_OFFBOARDING_SETTING.recordIds}'`)}, true), '')::uuid[]))) and ${offboardingScopeCheck}`,
    }),
    p.pgPolicy("correspondence_owner_offboarding_update", {
      for: "update",
      to: "public",
      using: sql`${currentUserOwnsCorrespondence} and ${offboardingAssigneeCheck} and ${offboardingScopeCheck}`,
      withCheck: sql`${currentUserOwnsCorrespondence} and ${table.assigneeId} is null and ${offboardingScopeCheck}`,
    }),
    ...wsOrganizationPolicies(
      "correspondence",
      {
        columns: table,
        references: new Map([
          [table.sourceEntityId, { target: "entities", kind: "owned-content" }],
        ]),
      },
      "or",
    ),
  ],
);

// Each uploaded file belongs to one record in its matter, across both channels.
export const correspondenceSources = p.pgTable.withRLS(
  "correspondence_sources",
  {
    ...entityFeatureGateColumns(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    correspondenceId: safeUuid<"correspondence">("correspondence_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("correspondence_sources"),
    p.pgPolicy("correspondence_source_entity_maintenance", {
      for: "all",
      to: correspondenceSourceMaintenance,
      using: sourceEntityMaintenanceScope({
        workspaceId: table.workspaceId,
        entityId: table.entityId,
      }),
      withCheck: sql`false`,
    }),
    p.pgPolicy("correspondence_source_maintenance", {
      for: "select",
      to: correspondenceSourceMaintenance,
      using: sourceMaintenanceScope({
        organizationId: table.organizationId,
        workspaceId: table.workspaceId,
        recordId: table.correspondenceId,
      }),
    }),
    // The registration trigger inserts exactly the uploaded record's own
    // source, scoped from the inserted record.
    p.pgPolicy("correspondence_source_registration", {
      for: "insert",
      to: correspondenceSourceMaintenance,
      withCheck: sql`${sourceMaintenanceScope({
        organizationId: table.organizationId,
        workspaceId: table.workspaceId,
        recordId: table.correspondenceId,
      })} AND ${table.entityId} = nullif(current_setting('app.correspondence_source_entity_id', true), '')::uuid`,
    }),
    ...entityFeatureGateChecks(table),
    p.primaryKey({
      name: "correspondence_sources_pkey",
      columns: [table.workspaceId, table.entityId],
    }),
    p
      .foreignKey({
        name: "correspondence_sources_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_sources_record_workspace_fk",
        columns: [table.correspondenceId, table.workspaceId],
        foreignColumns: [correspondence.id, correspondence.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_sources_entity_workspace_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("correspondence_sources_ws_record_entity_idx")
      .on(table.workspaceId, table.correspondenceId, table.entityId),
    ...wsOrganizationPolicies("correspondence_sources", {
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.correspondenceId,
          { kind: "owned-by-parent", parent: correspondence },
        ],
      ]),
    }),
  ],
);

/**
 * What a forwarder sent with an original, filed as a record of its own and
 * listed under that original. Removing either record removes only the link.
 */
export const correspondenceCoverings = p.pgTable.withRLS(
  "correspondence_coverings",
  {
    ...entityFeatureGateColumns(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    // The forwarder's own message, always a direct delivery, so an original,
    // which is always an extracted one, is never a covering itself.
    coveringId: safeUuid<"correspondence">("covering_id").primaryKey(),
    // The extracted original the message was sent with.
    originalId: safeUuid<"correspondence">("original_id").notNull(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("correspondence_coverings"),
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "correspondence_coverings_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_coverings_covering_workspace_fk",
        columns: [table.coveringId, table.workspaceId],
        foreignColumns: [correspondence.id, correspondence.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_coverings_original_workspace_fk",
        columns: [table.originalId, table.workspaceId],
        foreignColumns: [correspondence.id, correspondence.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("correspondence_coverings_ws_original_idx")
      .on(table.workspaceId, table.originalId, table.coveringId),
    p.check(
      "correspondence_coverings_distinct_check",
      sql`${table.coveringId} <> ${table.originalId}`,
    ),
    ...wsOrganizationPolicies("correspondence_coverings", {
      columns: table,
      references: new Map([
        [table.coveringId, { kind: "owned-by-parent", parent: correspondence }],
        [table.originalId, { kind: "owned-by-parent", parent: correspondence }],
      ]),
    }),
  ],
);

export const correspondenceFilers = p.pgTable.withRLS(
  "correspondence_filers",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"correspondenceFiler">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    correspondenceId: safeUuid<"correspondence">("correspondence_id").notNull(),
    filedByUserId: p
      .text("filed_by_user_id")
      .references(() => user.id, { onDelete: "restrict" }),
    filedByAllowedSenderId: safeUuid<"correspondenceAllowedSender">(
      "filed_by_allowed_sender_id",
    ),
    filedByDisplay:
      jsonb("filed_by_display").$type<CorrespondenceActorDisplay>(),
    filedAt: timestamptz("filed_at").notNull().defaultNow(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("correspondence_filers"),
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "correspondence_filers_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_filers_record_workspace_fk",
        columns: [table.correspondenceId, table.workspaceId],
        foreignColumns: [correspondence.id, correspondence.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_filers_sender_organization_fk",
        columns: [table.filedByAllowedSenderId, table.organizationId],
        foreignColumns: [
          correspondenceAllowedSenders.id,
          correspondenceAllowedSenders.organizationId,
        ],
      })
      .onDelete("restrict"),
    p
      .uniqueIndex("correspondence_filers_record_user_uidx")
      .on(table.correspondenceId, table.filedByUserId)
      .where(sql`${table.filedByUserId} is not null`),
    p
      .uniqueIndex("correspondence_filers_record_sender_uidx")
      .on(table.correspondenceId, table.filedByAllowedSenderId)
      .where(sql`${table.filedByAllowedSenderId} is not null`),
    p
      .index("correspondence_filers_ws_record_idx")
      .on(table.workspaceId, table.correspondenceId),
    p
      .index("correspondence_filers_user_history_idx")
      .on(table.filedByUserId, table.id)
      .where(sql`${table.filedByUserId} is not null`),
    p
      .index("correspondence_filers_sender_history_idx")
      .on(table.filedByAllowedSenderId, table.organizationId, table.workspaceId)
      .where(sql`${table.filedByAllowedSenderId} is not null`),
    p.check(
      "correspondence_filers_actor_check",
      sql`(${table.filedByUserId} is null) <> (${table.filedByAllowedSenderId} is null)`,
    ),
    p.check(
      "correspondence_filers_display_check",
      sql`((filed_by_user_id is null) = (filed_by_display is null)) and (filed_by_display is null or (filed_by_display = '{"status":"deleted"}'::jsonb or (jsonb_typeof(filed_by_display) = 'object' and filed_by_display->>'status' = 'active' and jsonb_typeof(filed_by_display->'name') = 'string' and jsonb_typeof(filed_by_display->'email') = 'string' and filed_by_display - ARRAY['status', 'name', 'email']::text[] = '{}'::jsonb)) is true)`,
    ),
    p.pgPolicy("correspondence_filers_owner_erasure_select", {
      for: "select",
      to: "public",
      using: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_filers'::regclass) AND filed_by_user_id = nullif(current_setting('app.correspondence_erasure_user_id', true), ''))`,
    }),
    p.pgPolicy("correspondence_filers_owner_erasure_update", {
      for: "update",
      to: "public",
      using: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_filers'::regclass) AND filed_by_user_id = nullif(current_setting('app.correspondence_erasure_user_id', true), ''))`,
      withCheck: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_filers'::regclass) AND filed_by_user_id = nullif(current_setting('app.correspondence_erasure_user_id', true), '') AND id = ANY(COALESCE(NULLIF(current_setting('app.correspondence_erasure_record_ids', true), '')::uuid[], ARRAY[]::uuid[])) AND filed_by_display = '{"status":"deleted"}'::jsonb)`,
    }),
    ...wsOrganizationPolicies(
      "correspondence_filers",
      {
        columns: table,
        references: new Map([
          [
            table.correspondenceId,
            { kind: "owned-by-parent", parent: correspondence },
          ],
        ]),
      },
      "or",
    ),
  ],
);

export const correspondenceAttachments = p.pgTable.withRLS(
  "correspondence_attachments",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"correspondenceAttachment">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    correspondenceId: safeUuid<"correspondence">("correspondence_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    ordinal: p.integer("ordinal").notNull(),
    filename: p.text("filename").notNull(),
    mediaType: p.text("media_type").notNull(),
    byteSize: p.integer("byte_size").notNull(),
    scanVerdict: p
      .text("scan_verdict", { enum: CORRESPONDENCE_SCAN_VERDICTS })
      .notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("correspondence_attachments"),
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "correspondence_attachments_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_attachments_record_workspace_fk",
        columns: [table.correspondenceId, table.workspaceId],
        foreignColumns: [correspondence.id, correspondence.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_attachments_entity_workspace_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("correspondence_attachments_record_ordinal_uidx")
      .on(table.correspondenceId, table.ordinal),
    p
      .index("correspondence_attachments_ws_record_idx")
      .on(table.workspaceId, table.correspondenceId),
    p
      .index("correspondence_attachments_ws_entity_idx")
      .on(table.workspaceId, table.entityId),
    p.check(
      "correspondence_attachments_size_check",
      sql`${table.byteSize} >= 0 and ${table.ordinal} >= 0`,
    ),
    p.check(
      "correspondence_attachments_scan_check",
      sql`${table.scanVerdict} in (${valuesSql(CORRESPONDENCE_SCAN_VERDICTS)})`,
    ),
    ...wsOrganizationPolicies(
      "correspondence_attachments",
      {
        columns: table,
        references: new Map([
          [table.entityId, { target: "entities", kind: "owned-content" }],
          [
            table.correspondenceId,
            { kind: "owned-by-parent", parent: correspondence },
          ],
        ]),
      },
      "or",
    ),
  ],
);

export const matterInboundAddresses = p.pgTable.withRLS(
  "matter_inbound_addresses",
  {
    id: pUuid<"matterInboundAddress">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    token: p.varchar("token", { length: 128 }).notNull(),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    revokedAt: timestamptz("revoked_at"),
    revokedBy: p
      .text("revoked_by")
      .references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    p
      .foreignKey({
        name: "matter_inbound_addresses_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p.pgPolicy("matter_inbound_addresses_owner_token_lookup", {
      for: "select",
      to: "public",
      using: sql`current_user = pg_catalog.pg_get_userbyid((SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.matter_inbound_addresses'::regclass)) AND ${table.token} = current_setting('app.inbound_token', true)`,
    }),
    p.uniqueIndex("matter_inbound_addresses_token_uidx").on(table.token),
    p
      .uniqueIndex("matter_inbound_addresses_active_uidx")
      .on(table.workspaceId)
      .where(sql`${table.revokedAt} is null`),
    p
      .index("matter_inbound_addresses_ws_created_idx")
      .on(table.workspaceId, table.createdAt.desc()),
    ...wsOrganizationPolicies(
      "matter_inbound_addresses",
      { columns: table },
      "or",
    ),
  ],
);

export const correspondenceAllowedSenders = p.pgTable.withRLS(
  "correspondence_allowed_senders",
  {
    id: pUuid<"correspondenceAllowedSender">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    address: p.text("address").notNull(),
    kind: p.text("kind", { enum: CORRESPONDENCE_SENDER_KINDS }).notNull(),
    scope: p.text("scope", { enum: CORRESPONDENCE_SENDER_SCOPES }).notNull(),
    ownerUserId: p
      .text("owner_user_id")
      .references(() => user.id, { onDelete: "cascade" }),
    approvedBy: p
      .text("approved_by")
      .references(() => user.id, { onDelete: "restrict" }),
    approvedByDisplay: jsonb(
      "approved_by_display",
    ).$type<CorrespondenceActorDisplay>(),
    approvedAt: timestamptz("approved_at").notNull().defaultNow(),
    revokedAt: timestamptz("revoked_at"),
  },
  (table) => [
    p
      .foreignKey({
        name: "correspondence_allowed_senders_organization_fk",
        columns: [table.organizationId],
        foreignColumns: [organization.id],
      })
      .onDelete("cascade"),
    p
      .unique("correspondence_allowed_senders_id_org_unq")
      .on(table.id, table.organizationId),
    p
      .uniqueIndex("correspondence_allowed_senders_active_uidx")
      .on(table.organizationId, table.address)
      .where(sql`${table.revokedAt} is null`),
    p
      .index("correspondence_allowed_senders_org_kind_idx")
      .on(table.organizationId, table.kind),
    p
      .index("correspondence_allowed_senders_approver_idx")
      .on(table.approvedBy, table.id)
      .where(sql`${table.approvedBy} is not null`),
    p.check(
      "correspondence_allowed_senders_kind_check",
      sql`${table.kind} in (${valuesSql(CORRESPONDENCE_SENDER_KINDS)})`,
    ),
    p.check(
      "correspondence_allowed_senders_scope_check",
      sql`${table.scope} in (${valuesSql(CORRESPONDENCE_SENDER_SCOPES)})`,
    ),
    p.check(
      "correspondence_allowed_senders_owner_check",
      sql`(${table.kind} = 'verified_alias') = (${table.ownerUserId} is not null)`,
    ),
    p.check(
      "correspondence_allowed_senders_approval_check",
      sql`${table.kind} <> 'shared_mailbox' or ${table.approvedBy} is not null`,
    ),
    p.check(
      "correspondence_allowed_senders_display_check",
      sql`((approved_by is null) = (approved_by_display is null)) and (approved_by_display is null or (approved_by_display = '{"status":"deleted"}'::jsonb or (jsonb_typeof(approved_by_display) = 'object' and approved_by_display->>'status' = 'active' and jsonb_typeof(approved_by_display->'name') = 'string' and jsonb_typeof(approved_by_display->'email') = 'string' and approved_by_display - ARRAY['status', 'name', 'email']::text[] = '{}'::jsonb)) is true)`,
    ),
    p.pgPolicy("correspondence_allowed_senders_owner_erasure_update", {
      for: "update",
      to: "public",
      using: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_allowed_senders'::regclass) AND approved_by = nullif(current_setting('app.correspondence_erasure_user_id', true), ''))`,
      withCheck: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_allowed_senders'::regclass) AND approved_by = nullif(current_setting('app.correspondence_erasure_user_id', true), '') AND id = ANY(COALESCE(NULLIF(current_setting('app.correspondence_erasure_record_ids', true), '')::uuid[], ARRAY[]::uuid[])) AND approved_by_display = '{"status":"deleted"}'::jsonb)`,
    }),
    // Remove this legacy owner read only after context-writing reset callers have drained old tasks.
    p.pgPolicy("correspondence_allowed_senders_owner_lookup", {
      for: "select",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_allowed_senders'::regclass)`,
    }),
    p.pgPolicy("correspondence_allowed_senders_owner_lifecycle_lookup", {
      for: "select",
      to: "public",
      using: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_allowed_senders'::regclass) AND (approved_by = nullif(current_setting('app.correspondence_erasure_user_id', true), '') OR organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), '')))`,
    }),
    p.pgPolicy("correspondence_allowed_senders_owner_review_reset_delete", {
      for: "delete",
      to: "public",
      using: sql`(current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.correspondence_allowed_senders'::regclass) AND organization_id = nullif(current_setting('app.correspondence_review_reset_organization_id', true), ''))`,
    }),
    ...orgPolicies(),
  ],
);

export const correspondenceAllowedSenderMatters = p.pgTable.withRLS(
  "correspondence_allowed_sender_matters",
  {
    id: pUuid<"correspondenceAllowedSenderMatter">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    allowedSenderId:
      safeUuid<"correspondenceAllowedSender">("allowed_sender_id").notNull(),
  },
  (table) => [
    p
      .foreignKey({
        name: "correspondence_allowed_sender_matters_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "correspondence_allowed_sender_matters_sender_organization_fk",
        columns: [table.allowedSenderId, table.organizationId],
        foreignColumns: [
          correspondenceAllowedSenders.id,
          correspondenceAllowedSenders.organizationId,
        ],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("correspondence_allowed_sender_matters_sender_ws_uidx")
      .on(table.allowedSenderId, table.workspaceId),
    p
      .index("correspondence_allowed_sender_matters_ws_sender_idx")
      .on(table.workspaceId, table.allowedSenderId),
    ...reviewResetOwnerPolicies("correspondence_allowed_sender_matters"),
    ...wsOrganizationPolicies(
      "correspondence_allowed_sender_matters",
      { columns: table },
      "or",
    ),
  ],
);

export const correspondenceDropLogs = p.pgTable.withRLS(
  "correspondence_drop_logs",
  {
    id: pUuid<"correspondenceDropLog">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    senderAddress: p.text("sender_address").notNull(),
    reason: p.text("reason", { enum: CORRESPONDENCE_DROP_REASONS }).notNull(),
    /**
     * The attachment that caused the refusal, only for a sender who may file
     * into the matter; null where none did, or the sender is not known.
     */
    attachmentName: p.text("attachment_name"),
    /**
     * Idempotency key of the notification that covers this row, so filing the
     * email later can withdraw it; null where nobody may be told.
     */
    noticeKey: p.text("notice_key"),
    receivedAt: timestamptz("received_at").notNull(),
  },
  (table) => [
    p
      .foreignKey({
        name: "correspondence_drop_logs_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .index("correspondence_drop_logs_ws_received_idx")
      .on(table.workspaceId, table.receivedAt.desc(), table.id.desc()),
    p.check(
      "correspondence_drop_logs_reason_check",
      sql`${table.reason} in (${valuesSql(CORRESPONDENCE_DROP_REASONS)})`,
    ),
    ...reviewResetOwnerPolicies("correspondence_drop_logs"),
    ...wsOrganizationPolicies(
      "correspondence_drop_logs",
      { columns: table },
      "or",
    ),
  ],
);
