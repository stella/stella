import type { SQLWrapper } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  CONTACT_TYPES,
  INVOICE_LANGUAGES,
  WORKSPACE_CONTACT_ROLES,
} from "@stll/api-contract";
import { MATTER_VISIBILITIES } from "@stll/api-contract/matter-visibility";
import {
  SANCTIONS_CONTACT_MODES,
  TIME_BILLING_FORMATS,
} from "@stll/api-contract/workspace-contacts";
import {
  WORKSPACE_STATUS,
  WORKSPACE_STATUSES,
} from "@stll/api-contract/workspace-status";

import { workspaceInsertCheck } from "@/api/db/rls";
import {
  ACCOUNT_AUDIT_EVENT_TYPES,
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/audit-log.constants";
import type { AuditAction } from "@/api/lib/audit-log.constants";
import { NARRATIVE_LANGUAGE_MAX_LENGTH } from "@/api/lib/billing/narrative-language";
import type { SafeId } from "@/api/lib/branded-types";
import { SCHEDULER_JOB_PARK_REASONS } from "@/api/lib/scheduler/parking-consts";

import {
  EU_VAT_ID_SQL_COMPACT,
  EU_VAT_ID_SQL_PATTERN,
} from "../eu-vat-id-format";
import { fieldsSetTogetherCheck } from "../field-groups";
import {
  importProvenanceColumns,
  importProvenanceConstraints,
} from "../import-provenance-columns";
import {
  centsColumn,
  isNotNull,
  jsonb,
  organization,
  organizationCheck,
  orgPolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stella,
  timestamptz,
  user,
  workspaceIdCheck,
  wsOrganizationPolicies,
  wsPolicies,
} from "./common";
import type {
  BankAccount,
  BillingAddress,
  ContactAddress,
  ContactEmail,
  ContactPersistedMetadata,
  ContactPhone,
  SchedulerPayload,
  SchedulerSchedule,
} from "./common";

const contactsOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.contacts'::regclass)`;

export const contacts = p.pgTable(
  "contacts",
  {
    id: pUuid<"contact">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    type: p.text({ enum: CONTACT_TYPES }).notNull(),

    // Person fields (null for organizations)
    prefix: p.varchar({ length: 32 }),
    firstName: p.varchar("first_name", { length: 256 }),
    middleName: p.varchar("middle_name", { length: 256 }),
    lastName: p.varchar("last_name", { length: 256 }),
    suffix: p.varchar({ length: 32 }),
    dateOfBirthYear: p.integer("date_of_birth_year"),
    dateOfBirthMonth: p.integer("date_of_birth_month"),
    dateOfBirthDay: p.integer("date_of_birth_day"),
    nationalityCodes: p.text("nationality_codes").array().notNull().default([]),

    // Organization fields (null for persons)
    organizationName: p.varchar("organization_name", {
      length: 512,
    }),

    sanctionsMonitoringMode: p
      .text("sanctions_monitoring_mode", { enum: SANCTIONS_CONTACT_MODES })
      .notNull()
      .default("included"),

    // Shared fields
    displayName: p.varchar("display_name", { length: 512 }).notNull(),
    notes: p.text(),
    emails: jsonb().$type<ContactEmail[]>(),
    phones: jsonb().$type<ContactPhone[]>(),
    addresses: jsonb().$type<ContactAddress[]>(),
    tags: p.text().array(),
    metadata: jsonb().$type<ContactPersistedMetadata | null>(),
    color: p.varchar({ length: 32 }),

    timeBillingFormat: p
      .text("time_billing_format", { enum: TIME_BILLING_FORMATS })
      .notNull()
      .default("categories"),
    // Billing fields
    registrationNumber: p.varchar("registration_number", {
      length: 64,
    }),
    taxId: p.varchar("tax_id", { length: 64 }),
    vatId: p.varchar("vat_id", { length: 64 }),
    // Null means the payer status has not been established.
    vatPayer: p.boolean("vat_payer"),
    bankAccounts: jsonb("bank_accounts").$type<BankAccount[]>(),
    billingAddress: jsonb("billing_address").$type<BillingAddress>(),
    defaultHourlyRate: centsColumn("default_hourly_rate"),
    currency: p.varchar({ length: 3 }),
    paymentTermDays: p.integer("payment_term_days"),
    /** Language preferred for invoices sent to this contact; null uses the issuer default. */
    invoiceLanguage: p.text("invoice_language", { enum: INVOICE_LANGUAGES }),

    // Attorney responsibility
    originatingAttorneyId: p
      .text("originating_attorney_id")
      .references(() => user.id, { onDelete: "set null" }),
    responsibleAttorneyId: p
      .text("responsible_attorney_id")
      .references(() => user.id, { onDelete: "set null" }),

    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),

    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p.check(
      "contacts_time_billing_format_check",
      sql`${table.timeBillingFormat} IN (${sql.join(
        TIME_BILLING_FORMATS.map((format) => sql`${format}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "contacts_invoice_language_check",
      sql`${table.invoiceLanguage} IS NULL OR ${table.invoiceLanguage} IN (${sql.join(
        INVOICE_LANGUAGES.map((value) => sql`${value}`),
        sql`, `,
      )})`,
    ),
    // An EU VAT number lives in vat_id: tax_id holds one only beside a vat_id
    // (migration 20261103061500_contact_vat_id_check, validated online).
    p.check(
      "contacts_vat_id_check",
      sql`${table.vatId} IS NOT NULL OR ${table.taxId} IS NULL OR ${sql.raw(
        EU_VAT_ID_SQL_COMPACT('"tax_id"'),
      )} !~ ${sql.raw(`'${EU_VAT_ID_SQL_PATTERN}'`)}`,
    ),
    p.unique("contacts_org_id_unique").on(table.organizationId, table.id),
    ...importProvenanceConstraints("contacts", table),
    p.index("contacts_organization_id_idx").on(table.organizationId),
    p.index("contacts_org_type_idx").on(table.organizationId, table.type),
    p
      .index("contacts_org_display_name_idx")
      .on(table.organizationId, table.displayName),
    p
      .index("contacts_org_first_name_idx")
      .on(table.organizationId, table.firstName),
    p
      .index("contacts_org_last_name_idx")
      .on(table.organizationId, table.lastName),
    p
      .index("contacts_org_org_name_idx")
      .on(table.organizationId, table.organizationName),
    p
      .index("contacts_display_name_arabic_norm_trgm_idx")
      .using("gin", sql`arabic_normalize(${table.displayName}) gin_trgm_ops`),
    p
      .index("contacts_first_name_arabic_norm_trgm_idx")
      .using("gin", sql`arabic_normalize(${table.firstName}) gin_trgm_ops`),
    p
      .index("contacts_last_name_arabic_norm_trgm_idx")
      .using("gin", sql`arabic_normalize(${table.lastName}) gin_trgm_ops`),
    p
      .index("contacts_organization_name_arabic_norm_trgm_idx")
      .using(
        "gin",
        sql`arabic_normalize(${table.organizationName}) gin_trgm_ops`,
      ),
    // Matches a data-box message's box IDs to contacts.
    p
      .index("contacts_data_box_ids_idx")
      .using("gin", sql`(${table.metadata} -> 'dataBoxes') jsonb_path_ops`),
    p.check(
      "contacts_person_details_check",
      sql`(${table.type} = 'person' OR (${table.dateOfBirthYear} IS NULL AND ${table.dateOfBirthMonth} IS NULL AND ${table.dateOfBirthDay} IS NULL AND cardinality(${table.nationalityCodes}) = 0))`,
    ),
    p.check(
      "contacts_date_of_birth_check",
      sql`(${table.dateOfBirthYear} IS NULL AND ${table.dateOfBirthMonth} IS NULL AND ${table.dateOfBirthDay} IS NULL) OR (${table.dateOfBirthYear} IS NOT NULL AND ${table.dateOfBirthYear} BETWEEN 1000 AND 9999 AND (${table.dateOfBirthMonth} IS NULL AND ${table.dateOfBirthDay} IS NULL OR ${table.dateOfBirthMonth} IS NOT NULL AND ${table.dateOfBirthMonth} BETWEEN 1 AND 12 AND (${table.dateOfBirthDay} IS NULL OR ${table.dateOfBirthDay} BETWEEN 1 AND CASE WHEN ${table.dateOfBirthMonth} = 2 THEN CASE WHEN mod(${table.dateOfBirthYear}, 400) = 0 OR (mod(${table.dateOfBirthYear}, 4) = 0 AND mod(${table.dateOfBirthYear}, 100) <> 0) THEN 29 ELSE 28 END WHEN ${table.dateOfBirthMonth} IN (4, 6, 9, 11) THEN 30 ELSE 31 END)))`,
    ),
    p.check(
      "contacts_nationality_codes_check",
      sql`array_position(${table.nationalityCodes}, NULL) IS NULL AND (cardinality(${table.nationalityCodes}) = 0 OR (array_to_string(${table.nationalityCodes}, ',') ~ '^([A-Z]{2})(,[A-Z]{2})*$' AND char_length(array_to_string(${table.nationalityCodes}, '')) = 2 * cardinality(${table.nationalityCodes})))`,
    ),
    p.check(
      "contacts_sanctions_monitoring_mode_check",
      sql`${table.sanctionsMonitoringMode} IN (${sql.join(
        SANCTIONS_CONTACT_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    ...orgPolicies(),
    p.pgPolicy("contacts_owner_organization_access", {
      for: "all",
      to: "public",
      using: sql`${contactsOwner} AND ${organizationCheck}`,
      withCheck: sql`${contactsOwner} AND ${organizationCheck}`,
    }),
  ],
);

export type ContactType = (typeof contacts.type)["enumValues"][number];

export type ContactImportReceiptResult = {
  results: (
    | { index: number; status: "created"; contactId: SafeId<"contact"> }
    /** The row's external ref matched a contact an earlier import created. */
    | {
        index: number;
        status: "updated" | "unchanged";
        contactId: SafeId<"contact">;
      }
    | {
        index: number;
        status: "skipped";
        reason:
          | "contacts_limit_reached"
          | "duplicate_contact_id"
          | "duplicate_external_ref"
          | "duplicate_tax_id"
          | "in_file_duplicate"
          | "invalid_row"
          | "invalid_tax_id";
      }
  )[];
};

export const contactImportRequests = p.pgTable(
  "contact_import_requests",
  {
    id: pUuid<"contactImportRequest">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    idempotencyKey: p.varchar("idempotency_key", { length: 128 }).notNull(),
    requestFingerprint: p
      .varchar("request_fingerprint", { length: 64 })
      .notNull(),
    result: jsonb().$type<ContactImportReceiptResult>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("contact_import_requests_org_user_key_uidx")
      .on(table.organizationId, table.userId, table.idempotencyKey),
    p.check(
      "contact_import_requests_key_nonempty_check",
      sql`length(${table.idempotencyKey}) > 0`,
    ),
    p.check(
      "contact_import_requests_fingerprint_check",
      sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    ...orgPolicies(),
  ],
);

export const contactExtractionUploads = p.pgTable(
  "contact_extraction_uploads",
  {
    id: pUuid<"contactExtractionUpload">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    declaredName: p.varchar("declared_name", { length: 255 }).notNull(),
    declaredMime: p.varchar("declared_mime", { length: 255 }).notNull(),
    declaredSize: p.bigint("declared_size", { mode: "number" }).notNull(),
    declaredSha256: p.varchar("declared_sha256", { length: 64 }).notNull(),
    status: p
      .text({ enum: ["pending", "processing", "used"] })
      .notNull()
      .default("pending"),
    claimToken: p.uuid("claim_token"),
    processingStartedAt: timestamptz("processing_started_at"),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    usedAt: timestamptz("used_at"),
  },
  (table) => [
    p
      .index("contact_extraction_uploads_org_user_expiry_idx")
      .on(table.organizationId, table.userId, table.expiresAt),
    // The expiry sweep walks the oldest uploads first, across organizations.
    p
      .index("contact_extraction_uploads_expiry_idx")
      .on(table.expiresAt, table.id),
    p.check(
      "contact_extraction_uploads_sha256_check",
      sql`${table.declaredSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "contact_extraction_uploads_lifecycle_check",
      sql`(
        (${table.status} = 'pending' AND ${table.claimToken} IS NULL AND ${table.processingStartedAt} IS NULL AND ${table.usedAt} IS NULL)
        OR (${table.status} = 'processing' AND ${table.claimToken} IS NOT NULL AND ${table.processingStartedAt} IS NOT NULL AND ${table.usedAt} IS NULL)
        OR (${table.status} = 'used' AND ${table.claimToken} IS NULL AND ${table.processingStartedAt} IS NULL AND ${table.usedAt} IS NOT NULL)
      )`,
    ),
    ...orgPolicies(),
  ],
);

export const contactRelationships = p.pgTable(
  "contact_relationships",
  {
    id: pUuid<"contactRelationship">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    personId: safeUuid<"contact">("person_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    relatedContactId: safeUuid<"contact">("related_contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    relationshipType: p
      .text("relationship_type", {
        enum: ["employee", "partner", "director", "counsel", "other"],
      })
      .notNull(),
    title: p.varchar({ length: 256 }),
    isPrimary: p.boolean("is_primary").notNull().default(false),
    startDate: p.date("start_date"),
    endDate: p.date("end_date"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("contact_relationships_person_id_idx").on(table.personId),
    p
      .index("contact_relationships_related_contact_id_idx")
      .on(table.relatedContactId),
    p.index("contact_relationships_org_id_idx").on(table.organizationId),
    p.check(
      "contact_relationships_no_self_reference_check",
      sql`${table.personId} != ${table.relatedContactId}`,
    ),
    ...orgPolicies(),
  ],
);

// -- Workspaces --

export const workspaces = p.pgTable(
  "workspaces",
  {
    id: pUuid<"workspace">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),
    name: p.varchar({ length: 256 }).notNull(),
    reference: p.varchar({ length: 64 }).notNull(),
    // The matter's client, if it has one. Who can see the matter is
    // `visibility`, not the client; a matter without a stored visibility
    // falls back to the client rule (see `visibility`).
    clientId: safeUuid<"contact">("client_id").references(() => contacts.id, {
      onDelete: "restrict",
    }),
    // Optional per-matter lead. Decouples the lead from the client's
    // responsible attorney so co-counsels can split matters under a
    // shared client. ON DELETE SET NULL: removing the user must not
    // cascade-delete the matter.
    leadUserId: p
      .text("lead_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    billingNarrativeLanguage: p.varchar("billing_narrative_language", {
      length: NARRATIVE_LANGUAGE_MAX_LENGTH,
    }),
    billingReference: p.varchar("billing_reference", {
      length: 128,
    }),
    color: p.varchar({ length: 32 }),
    /**
     * Who can see the matter without an assignment: `all_members` (every
     * internal member), `admins_and_assigned` (owners and admins) or
     * `assigned_only` (nobody). Null for a matter saved before the setting
     * existed, which keeps the client rule: `admins_and_assigned` with a
     * client, `assigned_only` without. Read it through
     * `effectiveMatterVisibility`; the database rule is
     * `stella_authorized_workspace_ids`.
     */
    visibility: p.text("visibility", { enum: MATTER_VISIBILITIES }),
    /** Rename new uploads to the organization's document name pattern. */
    documentNamingEnabled: p
      .boolean("document_naming_enabled")
      .notNull()
      .default(false),
    status: p
      .text({ enum: WORKSPACE_STATUSES })
      .notNull()
      .default(WORKSPACE_STATUS.active),
    lastActivityAt: timestamptz("last_activity_at").notNull().defaultNow(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("workspaces_organization_id_idx").on(table.organizationId),
    // Readable-workspace queries test `<> 'deleting'`, so a value outside the
    // domain must be unwritable rather than silently readable.
    p.check(
      "workspaces_status_values_check",
      sql`${table.status} IN (${sql.join(
        WORKSPACE_STATUSES.map((status) => sql.raw(`'${status}'`)),
        sql`, `,
      )})`,
    ),
    ...importProvenanceConstraints("workspaces", table),
    p.check(
      "workspaces_visibility_check",
      sql`${table.visibility} IN (${sql.join(
        MATTER_VISIBILITIES.map((visibility) => sql.raw(`'${visibility}'`)),
        sql`, `,
      )})`,
    ),
    // Members and interns reach all_members matters through their role.
    p
      .index("workspaces_org_all_members_idx")
      .on(table.organizationId)
      .where(sql`${table.visibility} = 'all_members'`),
    p
      .unique("workspaces_org_reference_uidx")
      .on(table.organizationId, table.reference),
    // Composite tenant key for child tables that carry both workspace and
    // organization IDs. This makes a cross-tenant pair impossible even on
    // root/background write paths that bypass RLS.
    p.unique("workspaces_id_org_unq").on(table.id, table.organizationId),
    p
      .index("workspaces_org_client_id_idx")
      .on(table.organizationId, table.clientId)
      .where(isNotNull(table.clientId)),
    p
      .index("workspaces_org_activity_id_non_deleting_idx")
      .on(table.organizationId, table.lastActivityAt.desc(), table.id.desc())
      .where(sql`${table.status} <> 'deleting'`),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceIdCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceInsertCheck,
    }),
    p.pgPolicy("workspace_update", {
      for: "update",
      to: stella,
      using: workspaceIdCheck,
    }),
    p.pgPolicy("workspace_delete", {
      for: "delete",
      to: stella,
      using: workspaceIdCheck,
    }),
  ],
);

export const workspaceMembers = p.pgTable(
  "workspace_members",
  {
    id: pUuid<"workspaceMember">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: p
      .varchar("user_id", { length: 128 })
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("workspace_members_workspace_user_uidx")
      .on(table.workspaceId, table.userId),
    p.index("workspace_members_user_id_idx").on(table.userId),
    ...wsPolicies({ columns: table }),
  ],
);

export const workspaceContacts = p.pgTable(
  "workspace_contacts",
  {
    id: pUuid<"workspaceContact">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    contactId: safeUuid<"contact">("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    role: p
      .text({
        enum: WORKSPACE_CONTACT_ROLES,
      })
      .notNull(),
    isPrimary: p.boolean("is_primary").notNull().default(false),
    notes: p.text(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "workspace_contacts_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p.index("workspace_contacts_workspace_id_idx").on(table.workspaceId),
    p.index("workspace_contacts_contact_id_idx").on(table.contactId),
    p
      .index("workspace_contacts_org_workspace_idx")
      .on(table.organizationId, table.workspaceId),
    p
      .uniqueIndex("workspace_contacts_ws_contact_role_uidx")
      .on(table.workspaceId, table.contactId, table.role),
    ...wsOrganizationPolicies("workspace_contacts", { columns: table }),
  ],
);

// -- Audit Logs --

export const AUDIT_PERFORMER_TYPES = ["user", "agent", "service"] as const;
export const AUDIT_TRIGGER_TYPES = [
  "direct",
  "user_dispatch",
  "agent_delegation",
  "schedule",
  "webhook",
  "credential",
  "system",
] as const;
export const AUDIT_APPROVAL_STATUSES = [
  "not_required",
  "pending",
  "approved",
  "rejected",
] as const;
export const AUDIT_ACTIVITY_CATEGORIES = [
  "documents",
  "tasks",
  "matter",
  "team",
  "court",
  "automation",
  "correspondence",
  "other",
] as const;

const AUDIT_PERFORMER_TYPE_SQL_VALUES = AUDIT_PERFORMER_TYPES.map(
  (performerType) => sql.raw(`'${performerType}'`),
);

const AUDIT_TRIGGER_TYPE_SQL_VALUES = AUDIT_TRIGGER_TYPES.map((triggerType) =>
  sql.raw(`'${triggerType}'`),
);

const AUDIT_APPROVAL_STATUS_SQL_VALUES = AUDIT_APPROVAL_STATUSES.map(
  (approvalStatus) => sql.raw(`'${approvalStatus}'`),
);

const AUDIT_ACTIVITY_CATEGORY_SQL_VALUES = AUDIT_ACTIVITY_CATEGORIES.map(
  (activityCategory) => sql.raw(`'${activityCategory}'`),
);

type AuditActivityColumns = {
  action: SQLWrapper;
  changes: SQLWrapper;
  resourceType: SQLWrapper;
};

const WORKSPACE_RESOURCE_SQL = sql.raw(`'${AUDIT_RESOURCE_TYPE.WORKSPACE}'`);
const WORKSPACE_MEMBER_RESOURCE_SQL = sql.raw(
  `'${AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER}'`,
);
const WORKSPACE_CONTACT_RESOURCE_SQL = sql.raw(
  `'${AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT}'`,
);
const CASE_LAW_MATTER_LINK_RESOURCE_SQL = sql.raw(
  `'${AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK}'`,
);
const CREATE_ACTION_SQL = sql.raw(`'${AUDIT_ACTION.CREATE}'`);
const DELETE_ACTION_SQL = sql.raw(`'${AUDIT_ACTION.DELETE}'`);

export const auditRelationshipChangeSql = ({
  action,
  changes,
  resourceType,
}: AuditActivityColumns) => sql<"add" | "remove" | null>`case
  when ${resourceType} = ${WORKSPACE_RESOURCE_SQL}
    and ${changes} ? 'membersAdded'
    then 'add'
  when ${resourceType} = ${WORKSPACE_RESOURCE_SQL}
    and ${changes} ? 'membersRemoved'
    then 'remove'
  when ${resourceType} in (
    ${WORKSPACE_MEMBER_RESOURCE_SQL},
    ${WORKSPACE_CONTACT_RESOURCE_SQL},
    ${CASE_LAW_MATTER_LINK_RESOURCE_SQL}
  ) and ${action} = ${CREATE_ACTION_SQL}
    then 'add'
  when ${resourceType} in (
    ${WORKSPACE_MEMBER_RESOURCE_SQL},
    ${WORKSPACE_CONTACT_RESOURCE_SQL},
    ${CASE_LAW_MATTER_LINK_RESOURCE_SQL}
  ) and ${action} = ${DELETE_ACTION_SQL}
    then 'remove'
  else null
end`;

export const auditActivityActionSql = (columns: AuditActivityColumns) =>
  sql<AuditAction | "add" | "remove">`coalesce(
    ${auditRelationshipChangeSql(columns)},
    ${columns.action}
  )`;

const SERVICE_PERFORMER_SQL = sql.raw(`'service'`);

/**
 * Rows a person (or an agent acting for one) performed. A literal, never a
 * bound parameter, so the planner can match the partial index that serves the
 * default activity-log view.
 */
export const auditPeoplePerformerSql = (performerType: SQLWrapper) =>
  sql`${performerType} <> ${SERVICE_PERFORMER_SQL}`;

export const auditLogs = p.pgTable(
  "audit_logs",
  {
    id: pUuid<"auditLog">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id"),
    userId: p.text("user_id").notNull(),
    action: p.text().notNull(),
    resourceType: p.text("resource_type").notNull(),
    resourceId: p.text("resource_id").notNull(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    changes: jsonb().$type<Record<string, unknown>>(),
    performerType: p
      .text("performer_type", { enum: AUDIT_PERFORMER_TYPES })
      .notNull()
      .default("user"),
    performerId: p.text("performer_id"),
    performerName: p.text("performer_name"),
    triggerType: p
      .text("trigger_type", { enum: AUDIT_TRIGGER_TYPES })
      .notNull()
      .default("direct"),
    triggerUserId: p.text("trigger_user_id"),
    triggerSource: p.text("trigger_source"),
    triggerSourceId: p.text("trigger_source_id"),
    runId: p.text("run_id"),
    groupId: p.uuid("group_id"),
    approvalStatus: p
      .text("approval_status", { enum: AUDIT_APPROVAL_STATUSES })
      .notNull()
      .default("not_required"),
    approvedByUserId: p.text("approved_by_user_id"),
    activityCategory: p.text("activity_category", {
      enum: AUDIT_ACTIVITY_CATEGORIES,
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "audit_logs_performer_type_check",
      sql`${table.performerType} in (${sql.join(AUDIT_PERFORMER_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "audit_logs_trigger_type_check",
      sql`${table.triggerType} in (${sql.join(AUDIT_TRIGGER_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "audit_logs_approval_status_check",
      sql`${table.approvalStatus} in (${sql.join(AUDIT_APPROVAL_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "audit_logs_activity_category_check",
      sql`${table.activityCategory} is null or ${table.activityCategory} in (${sql.join(AUDIT_ACTIVITY_CATEGORY_SQL_VALUES, sql`, `)})`,
    ),
    p
      .index("audit_logs_org_created_id_idx")
      .on(table.organizationId, table.createdAt, table.id),
    p.index("audit_logs_created_at_brin_idx").using("brin", table.createdAt),
    p
      .index("audit_logs_org_workspace_created_id_idx")
      .on(table.organizationId, table.workspaceId, table.createdAt, table.id),
    p
      .index("audit_logs_org_workspace_category_created_id_idx")
      .on(
        table.organizationId,
        table.workspaceId,
        table.activityCategory,
        table.createdAt,
        table.id,
      ),
    // Entries from before the category was stored, newest first.
    p
      .index("audit_logs_org_workspace_uncategorized_created_id_idx")
      .on(table.organizationId, table.workspaceId, table.createdAt, table.id)
      .where(sql`${table.activityCategory} IS NULL`),
    p
      .index("audit_logs_org_workspace_performer_created_id_idx")
      .on(
        table.organizationId,
        table.workspaceId,
        table.performerType,
        table.createdAt,
        table.id,
      ),
    p
      .index("audit_logs_org_workspace_user_actor_created_id_idx")
      .on(
        table.organizationId,
        table.workspaceId,
        sql`coalesce(${table.performerId}, ${table.userId})`,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.performerType} = 'user'`),
    p
      .index("audit_logs_org_workspace_activity_action_created_id_idx")
      .on(
        table.organizationId,
        table.workspaceId,
        auditActivityActionSql(table),
        table.createdAt,
        table.id,
      ),
    p
      .index("audit_logs_org_resource_created_id_idx")
      .on(
        table.organizationId,
        table.resourceType,
        table.resourceId,
        table.createdAt,
        table.id,
      ),
    p
      .index("audit_logs_org_user_created_id_idx")
      .on(table.organizationId, table.userId, table.createdAt, table.id),
    // The activity log hides background services by default; without this
    // the newest-first page walks every service row to find people's.
    p
      .index("audit_logs_org_people_created_id_idx")
      .on(table.organizationId, table.createdAt, table.id)
      .where(auditPeoplePerformerSql(table.performerType)),
    p.pgPolicy("audit_logs_select", {
      for: "select",
      to: stella,
      using: organizationCheck,
    }),
    p.pgPolicy("audit_logs_insert", {
      for: "insert",
      to: stella,
      withCheck: organizationCheck,
    }),
    // Audit logs are append-only: SELECT + INSERT above are the only
    // operations `stella` ever needs. UPDATE/DELETE are denied today
    // purely by Postgres' default-deny (no matching policy). These
    // RESTRICTIVE `false` policies make that immutability explicit and
    // durable — a RESTRICTIVE policy is AND-ed with every permissive
    // one, so a future migration adding a permissive UPDATE/DELETE
    // policy cannot silently unlock mutation of the audit trail.
    p.pgPolicy("audit_logs_no_update", {
      as: "restrictive",
      for: "update",
      to: stella,
      using: sql`false`,
    }),
    p.pgPolicy("audit_logs_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
  ],
);

/** Account audit history belongs to its user, independently of organization membership. */
export const accountAuditLogs = p.pgTable.withRLS(
  "account_audit_logs",
  {
    id: p.uuid().primaryKey(),
    userId: p
      .text("user_id")
      .$type<SafeId<"user">>()
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    eventType: p
      .text("event_type", { enum: ACCOUNT_AUDIT_EVENT_TYPES })
      .notNull(),
    resourceId: p.text("resource_id").notNull(),
    requestMetadata: jsonb("request_metadata").$type<{
      ipAddress: string | null;
      forwardedFor: string | null;
      userAgent: string | null;
    }>(),
    groupId: p.uuid("group_id").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "account_audit_logs_event_type_check",
      sql`${table.eventType} IN (${sql.join(
        ACCOUNT_AUDIT_EVENT_TYPES.map((type) => sql`${type}`),
        sql`, `,
      )})`,
    ),
    p
      .index("account_audit_logs_user_event_idx")
      .on(table.userId, table.eventType),
    p
      .index("account_audit_logs_user_created_id_idx")
      .on(table.userId, table.createdAt, table.id),
    p.pgPolicy("account_audit_logs_select", {
      for: "select",
      to: "public",
      using: sql`${table.userId} = (SELECT current_setting('app.user_id', true))`,
    }),
    p.pgPolicy("account_audit_logs_insert", {
      for: "insert",
      to: stella,
      withCheck: sql`${table.userId} = (SELECT current_setting('app.user_id', true))`,
    }),
    // Background jobs receive the owning connection; its insert cannot grant a read.
    p.pgPolicy("account_audit_logs_owner_insert", {
      for: "insert",
      to: "public",
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.account_audit_logs'::regclass)`,
    }),
    p.pgPolicy("account_audit_logs_no_update", {
      as: "restrictive",
      for: "update",
      to: "public",
      using: sql`false`,
    }),
    p.pgPolicy("account_audit_logs_no_delete", {
      as: "restrictive",
      for: "delete",
      to: "public",
      using: sql`false`,
    }),
  ],
);

// -- Scheduler --

export const schedulerJobs = p.pgTable(
  "scheduler_jobs",
  {
    id: p.varchar({ length: 128 }).primaryKey(),
    task: p.varchar({ length: 128 }).notNull(),
    description: p.text(),
    schedule: jsonb().$type<SchedulerSchedule>().notNull(),
    payload: jsonb().$type<SchedulerPayload | null>(),
    enabled: p.boolean().notNull().default(true),
    pausedBy: p.text("paused_by"),
    pausedSince: timestamptz("paused_since"),
    pausedUntil: timestamptz("paused_until"),
    pauseReason: p.text("pause_reason"),
    nextRunAt: timestamptz("next_run_at").notNull(),
    lastRunAt: timestamptz("last_run_at"),
    lastSuccessAt: timestamptz("last_success_at"),
    lastFailureAt: timestamptz("last_failure_at"),
    lastError: p.text("last_error"),
    /** Runs in a row that ended on a statement timeout; any other outcome resets it. */
    consecutiveStatementTimeouts: p
      .smallint("consecutive_statement_timeouts")
      .notNull()
      .default(0),
    /** Set when the job parked: it does not run again until another release claims it. */
    parkedReason: p.text("parked_reason", { enum: SCHEDULER_JOB_PARK_REASONS }),
    parkedRelease: p.text("parked_release"),
    lockedAt: timestamptz("locked_at"),
    lockedUntil: timestamptz("locked_until"),
    lockedBy: p.varchar("locked_by", { length: 128 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .index("scheduler_jobs_enabled_next_run_idx")
      .on(table.enabled, table.nextRunAt),
    p.index("scheduler_jobs_task_idx").on(table.task),
    p.index("scheduler_jobs_locked_until_idx").on(table.lockedUntil),
    // A lease is its token, claim time and expiry; a row never holds part of one.
    fieldsSetTogetherCheck({
      name: "scheduler_jobs_lease_fields_check",
      columns: [table.lockedBy, table.lockedAt, table.lockedUntil],
    }),
    p
      .index("scheduler_jobs_paused_until_idx")
      .on(table.pausedUntil)
      .where(sql`${table.pausedUntil} IS NOT NULL`),
    p.check(
      "scheduler_jobs_pause_attribution_check",
      sql`${table.pausedUntil} IS NULL OR (${table.pausedBy} IS NOT NULL AND length(btrim(${table.pausedBy})) > 0 AND ${table.pauseReason} IS NOT NULL AND length(btrim(${table.pauseReason})) >= 8)`,
    ),
    p.check(
      "scheduler_jobs_pause_finite_check",
      sql`${table.pausedUntil} IS NULL OR isfinite(${table.pausedUntil})`,
    ),
    // The pause audit watches every pause, so it can never be paused itself.
    p.check(
      "scheduler_jobs_pause_audit_unpausable_check",
      sql`${table.id} <> 'scheduler.pauseAudit.hourly' OR ${table.pausedUntil} IS NULL`,
    ),
    // A parked job names its reason and the release that parked it, together.
    p.check(
      "scheduler_jobs_parking_check",
      sql`${table.consecutiveStatementTimeouts} >= 0 AND (${table.parkedReason} IS NULL) = (${table.parkedRelease} IS NULL) AND (${table.parkedReason} IS NULL OR ${table.parkedReason} IN (${sql.join(
        SCHEDULER_JOB_PARK_REASONS.map((reason) => sql`${reason}`),
        sql`, `,
      )}))`,
    ),
    p.pgPolicy("scheduler_jobs_no_stella_access", {
      for: "all",
      to: stella,
      using: sql`false`,
      withCheck: sql`false`,
    }),
  ],
);

export const schedulerJobRuns = p.pgTable(
  "scheduler_job_runs",
  {
    id: pUuid<"schedulerJobRun">().primaryKey(),
    jobId: p
      .varchar("job_id", { length: 128 })
      .notNull()
      .references(() => schedulerJobs.id, { onDelete: "cascade" }),
    task: p.varchar({ length: 128 }).notNull(),
    runnerId: p.varchar("runner_id", { length: 128 }).notNull(),
    status: p
      .text({ enum: ["running", "success", "failed", "skipped"] })
      .notNull()
      .default("running"),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    finishedAt: timestamptz("finished_at"),
    durationMs: p.integer("duration_ms"),
    error: p.text(),
  },
  (table) => [
    p
      .index("scheduler_job_runs_job_started_idx")
      .on(table.jobId, table.startedAt),
    p
      .index("scheduler_job_runs_status_started_idx")
      .on(table.status, table.startedAt),
    p.pgPolicy("scheduler_job_runs_no_stella_access", {
      for: "all",
      to: stella,
      using: sql`false`,
      withCheck: sql`false`,
    }),
  ],
);

// -- InfoSoud Tracking --

export const infoSoudTrackedCases = p.pgTable(
  "infosoud_tracked_cases",
  {
    id: pUuid<"infoSoudTrackedCase">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    courtCode: p.varchar("court_code", { length: 16 }).notNull(),
    spisZn: p.varchar("spis_zn", { length: 64 }).notNull(),
    enabled: p.boolean().notNull().default(true),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    lastSyncAttemptAt: timestamptz("last_sync_attempt_at"),
    lastSyncedAt: timestamptz("last_synced_at"),
    lastSyncError: p.text("last_sync_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p.index("infosoud_tracked_cases_workspace_idx").on(table.workspaceId),
    p
      .index("infosoud_tracked_cases_enabled_sync_idx")
      .on(table.enabled, table.lastSyncAttemptAt, table.id),
    p
      .uniqueIndex("infosoud_tracked_cases_workspace_case_uidx")
      .on(table.workspaceId, table.courtCode, table.spisZn),
    ...wsPolicies({ columns: table }),
  ],
);

// -- Properties --
