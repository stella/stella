import * as p from "drizzle-orm/pg-core";

import {
  DEFAULT_INVOICE_LAYOUT,
  INVOICE_LANGUAGES,
  INVOICE_LAYOUTS,
  INVOICE_LINE_INPUT_LIMITS,
  INVOICE_LINE_SOURCES,
  INVOICE_PAYMENT_INPUT_LIMITS,
  INVOICE_PAYMENT_METHODS,
  INVOICE_SEND_LIMITS,
  INVOICE_STATUS,
  INVOICE_STATUSES,
  type InvoiceLayout,
  type InvoiceStatus,
  NUMBER_SERIES_DOCUMENT_TYPES,
  TIME_ENTRY_ACTIVITY_GROUP,
  TIME_ENTRY_ACTIVITY_GROUPS,
  TIME_ENTRY_SUGGESTION_STATUSES,
} from "@stll/api-contract";
import {
  BILLING_CODE_MAX_LENGTH,
  BILLING_CODE_SCOPES,
  BILLING_CODE_TYPES,
  INVOICE_PAYMENT_INSTRUCTIONS,
  RATE_TABLE_SCOPES,
  SETTLEMENT_ACCOUNT_SCHEMES,
  TIME_ENTRY_BILLABLE_DEFAULT,
  US_BANK_ACCOUNT_TYPES,
} from "@stll/api-contract/billing";
import {
  DESKTOP_TIME_ENTRY_BATCH_STATUSES,
  type DesktopTimeEntryBatchResponse,
} from "@stll/api-contract/desktop-time-entries";
import {
  SELLER_LOGO_FORMATS,
  type SellerLogoFormat,
} from "@stll/api-contract/seller-logo";
import type { TimeEntrySuggestionEvidence } from "@stll/api-contract/time-entry-types";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { VAT_TREATMENTS } from "@stll/invoicing";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";
import {
  completeInvoiceVisibilityPolicy,
  invoiceAdvanceDeductionOwnerReadPolicy,
  invoiceLineOwnerReadPolicy,
  invoicePaymentNoDeletePolicy,
  invoicePaymentOwnerBackfillPolicies,
  invoicePolicies,
  numberAllocationOwnerBackfillPolicies,
  organizationCheck,
  organizationOwnedRowPolicies,
  rateTableOwnedEntryPolicies,
  sellerProfileOwnerReadPolicy,
  settlementAccountOwnerBackfillPolicies,
  timeEntryPolicies,
  timeTimerOwnerReadPolicy,
} from "@/api/db/rls";
import { UNPRICED_TIME_ENTRY_CURRENCY } from "@/api/lib/billing-constants";
import type { SafeId } from "@/api/lib/branded-types";

import { accountErasureUserOwnerPolicies } from "../account-erasure-policies";
import {
  importProvenanceColumns,
  importProvenanceConstraints,
} from "../import-provenance-columns";
import { reviewResetOwnerPolicies } from "../review-reset-policies";
import { BILLING_ARRANGEMENT_MODES } from "./billing-arrangements";
import {
  centsColumn,
  EXPENSE_CATEGORIES,
  jsonb,
  member,
  organization,
  orgPolicies,
  pUuid,
  rowVersion,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stella,
  TIME_ENTRY_SOURCES,
  TIME_ENTRY_STATUSES,
  timestamptz,
  unsafeCents,
  user,
  userOrganizationPolicies,
  wsOrganizationPolicies,
  wsOrganizationUserPolicies,
  wsPolicies,
} from "./common";
import { contacts, workspaces } from "./contacts";
import { entities } from "./entities";

export const ACTIVE_TIMER_INDEX_NAME =
  "time_entries_one_active_timer_per_user_idx";

const DAILY_TARGET_ADMIN_ROLES = ORGANIZATION_MANAGEMENT_ROLES.map((role) =>
  sql.raw(`'${role}'`),
);
const DAILY_TARGET_ACCESS = sql`(
  "time_daily_targets"."organization_id" = (SELECT current_setting('app.organization_id', true))
  AND (
    "time_daily_targets"."user_id" = (SELECT current_setting('app.user_id', true))
    OR EXISTS (
      SELECT 1 FROM ${member}
      WHERE ${member.organizationId} = (SELECT current_setting('app.organization_id', true))
        AND ${member.userId} = (SELECT current_setting('app.user_id', true))
        AND ${member.role} IN (${sql.join(DAILY_TARGET_ADMIN_ROLES, sql`, `)})
    )
  )
)`;

export const timeDailyTargets = p.pgTable(
  "time_daily_targets",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    userId: p.text("user_id").notNull(),
    minutes: p.integer("minutes"),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("time_daily_targets"),
    p.primaryKey({ columns: [table.organizationId, table.userId] }),
    p
      .foreignKey({
        columns: [table.organizationId, table.userId],
        foreignColumns: [member.organizationId, member.userId],
        name: "time_daily_targets_member_fk",
      })
      .onDelete("cascade"),
    p.check(
      "time_daily_targets_minutes_check",
      sql`${table.minutes} IS NULL OR (${table.minutes} > 0 AND ${table.minutes} <= 1440)`,
    ),
    p.pgPolicy("member_target_access", {
      for: "all",
      to: stella,
      using: DAILY_TARGET_ACCESS,
      withCheck: DAILY_TARGET_ACCESS,
    }),
  ],
);

const TIME_ENTRY_SUGGESTION_STATUS_SQL_VALUES =
  TIME_ENTRY_SUGGESTION_STATUSES.map((status) => sql.raw(`'${status}'`));

const TIME_ENTRY_APPROVAL_PROVENANCE_STATUSES = [
  "approved",
  "billed",
  "written_off",
] as const satisfies readonly (typeof TIME_ENTRY_STATUSES)[number][];
const INTERNAL_TIME_ENTRY_STATUSES = [
  "draft",
  "submitted",
  "approved",
] as const satisfies readonly (typeof TIME_ENTRY_STATUSES)[number][];

export const INVOICE_ATTACHMENT = {
  CHARGED: "charged",
  COVERED: "covered",
} as const;
export const INVOICE_BILLING_PURPOSE = {
  ORDINARY: "ordinary",
  FLAT_FEE: "flat_fee",
} as const;

const INVOICE_ATTACHMENT_VALUES = [
  INVOICE_ATTACHMENT.CHARGED,
  INVOICE_ATTACHMENT.COVERED,
] as const;
const INVOICE_BILLING_PURPOSE_VALUES = [
  INVOICE_BILLING_PURPOSE.ORDINARY,
  INVOICE_BILLING_PURPOSE.FLAT_FEE,
] as const;

export const timeEntries = p.pgTable(
  "time_entries",
  {
    id: pUuid<"timeEntry">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),
    activityGroup: p
      .text("activity_group", { enum: TIME_ENTRY_ACTIVITY_GROUPS })
      .notNull()
      .default(TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
    // The matter this work bills; null for internal time. A matter with
    // entries cannot be deleted (`WORKSPACE_DELETION_RETAINED_TABLES`).
    workspaceId: safeWorkspaceId("workspace_id"),
    userId: p
      .text("user_id")
      .references(() => user.id, { onDelete: "set null" }),
    approverUserId: p
      .text("approver_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    // Retain historical actor identifiers after account records are removed.
    approvedByUserId: p.text("approved_by_user_id").$type<SafeId<"user">>(),
    approvedAt: timestamptz("approved_at"),
    returnedByUserId: p.text("returned_by_user_id").$type<SafeId<"user">>(),
    returnedAt: timestamptz("returned_at"),
    returnComment: p.text("return_comment"),
    // A workspace is the legal matter. This optional foreign key records only
    // the document, folder, task, or other work item that provided context.
    workItemId: safeUuid<"entity">("work_item_id"),
    dateWorked: p.date("date_worked").notNull(),
    timezoneId: p.text("timezone_id").notNull(),
    durationMinutes: p.integer("duration_minutes").notNull(),
    billedMinutes: p.integer("billed_minutes").notNull(),
    rateAtEntry: centsColumn("rate_at_entry").notNull(),
    currency: p.varchar({ length: 3 }).notNull(),
    narrative: p.text().notNull(),
    narrativeLanguage: p.varchar("narrative_language", { length: 64 }),
    invoiceNarrative: p.text("invoice_narrative"),
    billable: p.boolean().notNull().default(TIME_ENTRY_BILLABLE_DEFAULT),
    noCharge: p.boolean("no_charge").notNull().default(false),
    status: p
      .text("status", { enum: TIME_ENTRY_STATUSES })
      .notNull()
      .default("draft"),
    source: p
      .text("source", { enum: TIME_ENTRY_SOURCES })
      .notNull()
      .default("manual"),
    taskCode: p.varchar("task_code", { length: BILLING_CODE_MAX_LENGTH }),
    activityCode: p.varchar("activity_code", {
      length: BILLING_CODE_MAX_LENGTH,
    }),
    invoiceId: safeUuid<"invoice">("invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    invoiceAttachment: p
      .text("invoice_attachment", {
        enum: INVOICE_ATTACHMENT_VALUES,
      })
      .notNull()
      .default(INVOICE_ATTACHMENT.CHARGED),
    splitGroupId: safeUuid<"timeEntry">("split_group_id"),
    timerStartedAt: timestamptz("timer_started_at"),
    timerStoppedAt: timestamptz("timer_stopped_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: rowVersion("time_entries", "updated_at"),
  },
  (table) => [
    ...importProvenanceConstraints("time_entries", table),
    ...entityFeaturePolicies(
      table,
      new Map([[table.workItemId, { target: "entities", kind: "context" }]]),
    ),
    p.check(
      "time_entries_invoice_attachment_check",
      sql`${table.invoiceAttachment} IN (${sql.join(
        INVOICE_ATTACHMENT_VALUES.map((value) => sql`${value}`),
        sql`, `,
      )})`,
    ),
    p
      .foreignKey({
        columns: [table.workItemId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "time_entries_work_item_workspace_fk",
      })
      .onDelete("restrict"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "time_entries_workspace_organization_fk",
      })
      .onDelete("no action"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "time_entries_workspace_id_workspaces_id_fkey",
      })
      .onDelete("no action"),
    p
      .index("time_entries_ws_user_date_idx")
      .on(table.workspaceId, table.userId, table.dateWorked),
    p
      .index("time_entries_org_user_date_id_idx")
      .on(table.organizationId, table.userId, table.dateWorked, table.id),
    p
      .index("time_entries_org_status_date_id_idx")
      .on(table.organizationId, table.status, table.dateWorked, table.id),
    p
      .index("time_entries_ws_work_item_status_idx")
      .on(table.workspaceId, table.workItemId, table.status),
    p.index("time_entries_ws_status_idx").on(table.workspaceId, table.status),
    p.index("time_entries_invoice_idx").on(table.invoiceId),
    p
      .index("time_entries_approval_queue_idx")
      .on(
        table.organizationId,
        table.approverUserId,
        table.status,
        table.dateWorked,
        table.id,
      )
      .where(sql`${table.status} = 'draft'`),
    // The approval queue reads submitted entries only, per approver and date.
    p
      .index("time_entries_submitted_queue_idx")
      .on(
        table.organizationId,
        table.approverUserId,
        table.dateWorked,
        table.id,
      )
      .where(sql`${table.status} = 'submitted'`),
    p
      .uniqueIndex(ACTIVE_TIMER_INDEX_NAME)
      .on(table.userId)
      .where(sql`${table.timerStartedAt} IS NOT NULL`),
    p.check(
      "time_entries_duration_or_timer_check",
      sql`${table.durationMinutes} > 0 OR ${table.timerStartedAt} IS NOT NULL`,
    ),
    p.check(
      "time_entries_billed_minutes_check",
      sql`${table.billedMinutes} >= 0`,
    ),
    p.check(
      "time_entries_approval_provenance_check",
      sql`(${table.approvedByUserId} IS NULL AND ${table.approvedAt} IS NULL) OR (${table.approvedByUserId} IS NOT NULL AND ${table.approvedAt} IS NOT NULL AND ${table.status} IN (${sql.join(
        TIME_ENTRY_APPROVAL_PROVENANCE_STATUSES.map((status) =>
          sql.raw(`'${status}'`),
        ),
        sql`, `,
      )}))`,
    ),
    p.check(
      "time_entries_return_metadata_check",
      sql`(${table.returnedByUserId} IS NULL AND ${table.returnedAt} IS NULL AND ${table.returnComment} IS NULL) OR (${table.returnedByUserId} IS NOT NULL AND ${table.returnedAt} IS NOT NULL AND ${table.returnComment} IS NOT NULL AND char_length(btrim(${table.returnComment})) BETWEEN 1 AND 2000 AND char_length(${table.returnComment}) <= 2000)`,
    ),
    p.check(
      "time_entries_activity_group_check",
      sql`${table.activityGroup} IN (${sql.join(
        TIME_ENTRY_ACTIVITY_GROUPS.map((group) => sql.raw(`'${group}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "time_entries_client_workspace_check",
      sql`${table.activityGroup} <> 'client' OR ${table.workspaceId} IS NOT NULL`,
    ),
    p.check(
      "time_entries_internal_shape_check",
      sql`${table.activityGroup} <> 'internal' OR (
      ${table.workspaceId} IS NULL AND ${table.billable} = false AND ${table.noCharge} = false
      AND ${table.billedMinutes} = 0 AND ${table.rateAtEntry} = 0 AND ${table.currency} = '${sql.raw(UNPRICED_TIME_ENTRY_CURRENCY)}'
      AND ${table.invoiceId} IS NULL AND ${table.workItemId} IS NULL
      AND ${table.taskCode} IS NULL AND ${table.activityCode} IS NULL AND ${table.invoiceNarrative} IS NULL
      AND ${table.status} IN (${sql.join(
        INTERNAL_TIME_ENTRY_STATUSES.map((status) => sql.raw(`'${status}'`)),
        sql`, `,
      )}))`,
    ),
    ...timeEntryPolicies(),
  ],
);

export const TIME_TIMER_STATES = ["running", "paused"] as const;
export const RUNNING_TIME_TIMER_INDEX_NAME =
  "time_timers_one_running_owner_idx";
const TIME_TIMER_STATE_SQL_VALUES = TIME_TIMER_STATES.map((state) =>
  sql.raw(`'${state}'`),
);

const TIME_TIMER_CURRENT_MEMBER_CHECK = sql`EXISTS (
  SELECT 1 FROM ${member}
  WHERE ${member.organizationId} = "time_timers"."organization_id"
    AND ${member.userId} = "time_timers"."user_id"
)`;

const TIME_TIMER_ADMIN_ROLE_SQL_VALUES = ORGANIZATION_MANAGEMENT_ROLES.map(
  (role) => sql.raw(`'${role}'`),
);

const timerOrganizationAdminCheck = (
  tableName: "time_timers" | "time_timer_confirmations",
) => sql`(
  ${sql.identifier(tableName)}."organization_id" = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1 FROM ${member}
    WHERE ${member.organizationId} = (SELECT current_setting('app.organization_id', true))
      AND ${member.userId} = (SELECT current_setting('app.user_id', true))
      AND ${member.role} IN (${sql.join(TIME_TIMER_ADMIN_ROLE_SQL_VALUES, sql`, `)})
  )
)`;

const TIME_TIMER_ADMIN_CHECK = sql`(
  ${timerOrganizationAdminCheck("time_timers")} AND "time_timers"."state" = 'running'
)`;
const TIME_TIMER_ADMIN_DELETE_CHECK = sql`(
  ${TIME_TIMER_ADMIN_CHECK}
  AND EXISTS (
    SELECT 1 FROM "time_timer_confirmations"
    WHERE "time_timer_confirmations"."timer_id" = "time_timers"."id"
      AND "time_timer_confirmations"."organization_id" = "time_timers"."organization_id"
      AND "time_timer_confirmations"."user_id" = "time_timers"."user_id"
      AND "time_timer_confirmations"."time_entry_id" IS NOT NULL
  )
)`;
const TIME_TIMER_CONFIRMATION_ADMIN_CHECK = timerOrganizationAdminCheck(
  "time_timer_confirmations",
);
const TIME_TIMER_CONFIRMATION_ADMIN_INSERT_CHECK = sql`(
  ${TIME_TIMER_CONFIRMATION_ADMIN_CHECK}
  AND EXISTS (
    SELECT 1 FROM ${member}
    WHERE ${member.organizationId} = "time_timer_confirmations"."organization_id"
      AND ${member.userId} = "time_timer_confirmations"."user_id"
  )
  AND EXISTS (
    SELECT 1 FROM "time_timers"
    WHERE "time_timers"."id" = "time_timer_confirmations"."timer_id"
      AND "time_timers"."organization_id" = "time_timer_confirmations"."organization_id"
      AND "time_timers"."user_id" = "time_timer_confirmations"."user_id"
      AND "time_timers"."state" = 'running'
  )
  AND "time_timer_confirmations"."time_entry_id" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM ${timeEntries}
    WHERE ${timeEntries.id} = "time_timer_confirmations"."time_entry_id"
      AND ${timeEntries.organizationId} = "time_timer_confirmations"."organization_id"
      AND ${timeEntries.userId} = "time_timer_confirmations"."user_id"
  )
)`;

export const timeTimers = p.pgTable(
  "time_timers",
  {
    id: pUuid<"timeTimer">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "set null" },
    ),
    description: p.text("description"),
    legacyTimeEntryId: safeUuid<"timeEntry">("legacy_time_entry_id").references(
      () => timeEntries.id,
      { onDelete: "set null" },
    ),
    state: p.text("state", { enum: TIME_TIMER_STATES }).notNull(),
    startedAt: timestamptz("started_at").notNull(),
    accumulatedSeconds: p.integer("accumulated_seconds").notNull().default(0),
    lastResumedAt: timestamptz("last_resumed_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("time_timers"),
    timeTimerOwnerReadPolicy(),
    p.foreignKey({
      columns: [table.workspaceId, table.organizationId],
      foreignColumns: [workspaces.id, workspaces.organizationId],
      name: "time_timers_workspace_organization_fk",
    }),
    p
      .uniqueIndex(RUNNING_TIME_TIMER_INDEX_NAME)
      .on(table.organizationId, table.userId)
      .where(sql`${table.state} = 'running'`),
    p
      .index("time_timers_owner_id_idx")
      .on(table.organizationId, table.userId, table.id),
    p
      .index("time_timers_running_org_id_idx")
      .on(table.organizationId, table.id)
      .where(sql`${table.state} = 'running'`),
    p.index("time_timers_workspace_idx").on(table.workspaceId),
    p.index("time_timers_legacy_entry_idx").on(table.legacyTimeEntryId),
    p
      .uniqueIndex("time_timers_legacy_entry_uidx")
      .on(table.legacyTimeEntryId)
      .where(sql`${table.legacyTimeEntryId} IS NOT NULL`),
    p.check(
      "time_timers_state_check",
      sql`${table.state} IN (${sql.join(TIME_TIMER_STATE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "time_timers_accumulated_seconds_check",
      sql`${table.accumulatedSeconds} >= 0`,
    ),
    p.check(
      "time_timers_resume_state_check",
      sql`(${table.state} = 'running') = (${table.lastResumedAt} IS NOT NULL)`,
    ),
    ...userOrganizationPolicies(),
    p.pgPolicy("organization_admin_select", {
      for: "select",
      to: stella,
      using: TIME_TIMER_ADMIN_CHECK,
    }),
    p.pgPolicy("organization_admin_delete", {
      for: "delete",
      to: stella,
      using: TIME_TIMER_ADMIN_DELETE_CHECK,
    }),
    p.pgPolicy("current_member", {
      as: "restrictive",
      for: "all",
      to: stella,
      using: TIME_TIMER_CURRENT_MEMBER_CHECK,
      withCheck: TIME_TIMER_CURRENT_MEMBER_CHECK,
    }),
  ],
);

export const timeTimerConfirmations = p.pgTable(
  "time_timer_confirmations",
  {
    timerId: safeUuid<"timeTimer">("timer_id").primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    timeEntryId: safeUuid<"timeEntry">("time_entry_id").references(
      () => timeEntries.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("time_timer_confirmations"),
    p
      .index("time_timer_confirmations_owner_idx")
      .on(table.organizationId, table.userId),
    p.index("time_timer_confirmations_entry_idx").on(table.timeEntryId),
    ...userOrganizationPolicies(),
    p.pgPolicy("organization_admin_select", {
      for: "select",
      to: stella,
      using: TIME_TIMER_CONFIRMATION_ADMIN_CHECK,
    }),
    p.pgPolicy("organization_admin_insert", {
      for: "insert",
      to: stella,
      withCheck: TIME_TIMER_CONFIRMATION_ADMIN_INSERT_CHECK,
    }),
  ],
);

export const savedTimeNarratives = p.pgTable(
  "saved_time_narratives",
  {
    id: pUuid<"savedTimeNarrative">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 128 }).notNull(),
    narrative: p.text().notNull(),
    narrativeLanguage: p.varchar("narrative_language", { length: 64 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("saved_time_narratives"),
    ...accountErasureUserOwnerPolicies("saved_time_narratives"),
    p
      .index("saved_time_narratives_owner_name_id_idx")
      .on(table.organizationId, table.userId, table.name, table.id),
    p.check(
      "saved_time_narratives_name_check",
      sql`length(${table.name}) between 1 and 128`,
    ),
    p.check(
      "saved_time_narratives_narrative_check",
      sql`length(${table.narrative}) between 1 and 10000`,
    ),
    ...userOrganizationPolicies(),
  ],
);

/**
 * A suggested entry the timekeeper accepted or dismissed. Suggestions are
 * recomputed from the timekeeper's own matter activity on every read; only
 * the decision persists, keyed by the cluster fingerprint for that day.
 * Evidence is snapshotted on accept so the created entry stays auditable to
 * the activity it was drawn from.
 */
export const timeEntrySuggestions = p.pgTable(
  "time_entry_suggestions",
  {
    id: pUuid<"timeEntrySuggestion">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    dateWorked: p.date("date_worked").notNull(),
    fingerprint: p.varchar({ length: 64 }).notNull(),
    status: p
      .text("status", { enum: TIME_ENTRY_SUGGESTION_STATUSES })
      .notNull(),
    timeEntryId: safeUuid<"timeEntry">("time_entry_id").references(
      () => timeEntries.id,
      { onDelete: "set null" },
    ),
    evidence: jsonb().$type<TimeEntrySuggestionEvidence[]>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "time_entry_suggestions_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("time_entry_suggestions_ws_user_fingerprint_uidx")
      .on(table.workspaceId, table.userId, table.fingerprint),
    p
      .index("time_entry_suggestions_ws_user_date_idx")
      .on(table.workspaceId, table.userId, table.dateWorked),
    p.check(
      "time_entry_suggestions_status_check",
      sql`${table.status} in (${sql.join(TIME_ENTRY_SUGGESTION_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "time_entry_suggestions_accepted_entry_check",
      sql`${table.status} <> 'accepted' OR ${table.timeEntryId} IS NOT NULL OR ${table.evidence} IS NOT NULL`,
    ),
    ...wsOrganizationUserPolicies("time_entry_suggestions"),
  ],
);

// Rows written before owner scopes existed are matter rows; the default also
// keeps inserts from the previous release, which omit the scope, valid while a
// rollout runs both builds.
const LEGACY_OWNER_SCOPE = "matter";

export const billingCodes = p.pgTable(
  "billing_codes",
  {
    id: pUuid<"billingCode">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Who owns the code: the firm (usable in every matter) or one matter.
    scope: p
      .text("scope", { enum: BILLING_CODE_SCOPES })
      .notNull()
      .default(LEGACY_OWNER_SCOPE),
    // The owning matter; set exactly when scope is matter.
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "cascade" },
    ),
    type: p.text("type", { enum: BILLING_CODE_TYPES }).notNull(),
    code: p.varchar({ length: BILLING_CODE_MAX_LENGTH }).notNull(),
    label: p.varchar({ length: 256 }).notNull(),
    active: p.boolean().notNull().default(true),
    sortOrder: p.integer("sort_order").notNull().default(0),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "billing_codes_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .index("billing_codes_ws_type_active_idx")
      .on(table.workspaceId, table.type, table.active),
    p
      .uniqueIndex("billing_codes_ws_type_code_uidx")
      .on(table.workspaceId, table.type, table.code),
    p
      .uniqueIndex("billing_codes_org_type_code_uidx")
      .on(table.organizationId, table.type, table.code)
      .where(sql`${table.workspaceId} IS NULL`),
    p.check(
      "billing_codes_scope_owner_check",
      sql`(${table.scope} = 'organization' AND ${table.workspaceId} IS NULL) OR (${table.scope} = 'matter' AND ${table.workspaceId} IS NOT NULL)`,
    ),
    ...wsOrganizationPolicies("billing_codes", { columns: table }),
    ...organizationOwnedRowPolicies("billing_codes"),
  ],
);

const INVOICE_LAYOUT_SQL_VALUES = INVOICE_LAYOUTS.map((layout) =>
  sql.raw(`'${layout}'`),
);

const SELLER_LOGO_FORMAT_SQL_VALUES = SELLER_LOGO_FORMATS.map((format) =>
  sql.raw(`'${format}'`),
);

export const sellerProfiles = p.pgTable(
  "seller_profiles",
  {
    id: pUuid<"sellerProfile">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    legalName: p.varchar("legal_name", { length: 512 }).notNull(),
    registrationId: p.varchar("registration_id", { length: 64 }),
    taxId: p.varchar("tax_id", { length: 64 }),
    vatId: p.varchar("vat_id", { length: 64 }),
    registerEntry: p.text("register_entry"),
    barRegistration: p.text("bar_registration"),
    // Whether the issuer charges VAT. A VAT ID alone does not decide it: a
    // registered person who is not a payer has one and must not charge VAT.
    vatPayer: p.boolean("vat_payer").notNull().default(false),
    addressLine1: p.varchar("address_line_1", { length: 512 }),
    addressLine2: p.varchar("address_line_2", { length: 512 }),
    city: p.varchar({ length: 256 }),
    postalCode: p.varchar("postal_code", { length: 32 }),
    country: p.varchar({ length: 128 }),
    // Replies to invoices sent by email go here.
    email: p.varchar({ length: 320 }),
    iban: p.varchar({ length: 34 }),
    bic: p.varchar({ length: 11 }),
    accountNumber: p.varchar("account_number", { length: 64 }),
    defaultCurrency: p.varchar("default_currency", { length: 3 }).notNull(),
    footerNotes: p.text("footer_notes"),
    // Which template lays out this issuer's invoice PDFs.
    invoiceLayout: p
      .varchar("invoice_layout", { length: 16 })
      .$type<InvoiceLayout>()
      .notNull()
      .default(DEFAULT_INVOICE_LAYOUT),
    // Where the logo heading the issuer's invoices is stored: a scanned
    // upload redrawn as a PNG at its print size. Null without a logo; set
    // together with its format.
    logoS3Key: p.varchar("logo_s3_key", { length: 512 }),
    // The stored logo's image format; null exactly when there is no logo.
    logoFormat: p
      .varchar("logo_format", { length: 8 })
      .$type<SellerLogoFormat>(),
    isDefault: p.boolean("is_default").notNull().default(false),
    archivedAt: timestamptz("archived_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "seller_profiles_logo_check",
      sql`(${table.logoS3Key} IS NULL AND ${table.logoFormat} IS NULL) OR (starts_with(${table.logoS3Key}, ${table.organizationId} || '/') AND ${table.logoFormat} IN (${sql.join(SELLER_LOGO_FORMAT_SQL_VALUES, sql`, `)}))`,
    ),
    p
      .index("seller_profiles_org_created_idx")
      .on(table.organizationId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    p
      .uniqueIndex("seller_profiles_org_default_uidx")
      .on(table.organizationId)
      .where(sql`${table.isDefault} AND ${table.archivedAt} IS NULL`),
    p.check(
      "seller_profiles_currency_check",
      sql`${table.defaultCurrency} ~ '^[A-Z]{3}$'`,
    ),
    p.check(
      "seller_profiles_archived_default_check",
      sql`${table.archivedAt} IS NULL OR NOT ${table.isDefault}`,
    ),
    p.check(
      "seller_profiles_vat_payer_check",
      sql`NOT ${table.vatPayer} OR btrim(coalesce(${table.vatId}, '')) <> ''`,
    ),
    p.check(
      "seller_profiles_invoice_layout_check",
      sql`${table.invoiceLayout} IN (${sql.join(INVOICE_LAYOUT_SQL_VALUES, sql`, `)})`,
    ),
    sellerProfileOwnerReadPolicy(),
    ...reviewResetOwnerPolicies("seller_profiles"),
    ...orgPolicies(),
  ],
);

const SETTLEMENT_ACCOUNT_SCHEME_SQL_VALUES = SETTLEMENT_ACCOUNT_SCHEMES.map(
  (scheme) => sql.raw(`'${scheme}'`),
);
const US_BANK_ACCOUNT_TYPE_SQL_VALUES = US_BANK_ACCOUNT_TYPES.map((type) =>
  sql.raw(`'${type}'`),
);

export const settlementAccounts = p.pgTable(
  "settlement_accounts",
  {
    id: pUuid<"settlementAccount">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    sellerProfileId: safeUuid<"sellerProfile">("seller_profile_id")
      .notNull()
      .references(() => sellerProfiles.id, { onDelete: "cascade" }),
    label: p.varchar({ length: 128 }).notNull(),
    currency: p.varchar({ length: 3 }).notNull(),
    scheme: p.text({ enum: SETTLEMENT_ACCOUNT_SCHEMES }).notNull(),
    iban: p.varchar({ length: 34 }),
    bic: p.varchar({ length: 11 }),
    accountNumber: p.varchar("account_number", { length: 64 }),
    sortCode: p.varchar("sort_code", { length: 6 }),
    routingNumber: p.varchar("routing_number", { length: 9 }),
    accountType: p.text("account_type", { enum: US_BANK_ACCOUNT_TYPES }),
    bankName: p.varchar("bank_name", { length: 256 }),
    isDefault: p.boolean("is_default").notNull().default(false),
    archivedAt: timestamptz("archived_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("settlement_accounts_seller_created_idx")
      .on(
        table.organizationId,
        table.sellerProfileId,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.archivedAt} IS NULL`),
    p
      .uniqueIndex("settlement_accounts_seller_currency_default_uidx")
      .on(table.sellerProfileId, table.currency)
      .where(sql`${table.isDefault} AND ${table.archivedAt} IS NULL`),
    p.check(
      "settlement_accounts_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    p.check(
      "settlement_accounts_archived_default_check",
      sql`${table.archivedAt} IS NULL OR NOT ${table.isDefault}`,
    ),
    p.check(
      "settlement_accounts_scheme_check",
      sql`${table.scheme} IN (${sql.join(SETTLEMENT_ACCOUNT_SCHEME_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "settlement_accounts_coordinates_check",
      sql`(${table.scheme} = 'iban' AND ${table.iban} IS NOT NULL AND ${table.sortCode} IS NULL AND ${table.routingNumber} IS NULL AND ${table.accountType} IS NULL) OR (${table.scheme} = 'uk_domestic' AND ${table.iban} IS NULL AND ${table.sortCode} ~ '^[0-9]{6}$' AND ${table.accountNumber} ~ '^[0-9]{8}$' AND ${table.routingNumber} IS NULL AND ${table.accountType} IS NULL) OR (${table.scheme} = 'us_domestic' AND ${table.iban} IS NULL AND ${table.sortCode} IS NULL AND ${table.routingNumber} ~ '^[0-9]{9}$' AND ${table.accountNumber} ~ '^[0-9]{4,17}$' AND ${table.accountType} IN (${sql.join(US_BANK_ACCOUNT_TYPE_SQL_VALUES, sql`, `)}))`,
    ),
    ...settlementAccountOwnerBackfillPolicies(),
    ...reviewResetOwnerPolicies("settlement_accounts"),
    ...orgPolicies(),
  ],
);

export { NUMBER_SERIES_DOCUMENT_TYPES };
const NUMBER_SERIES_DOCUMENT_TYPE_SQL_VALUES = NUMBER_SERIES_DOCUMENT_TYPES.map(
  (documentType) => sql.raw(`'${documentType}'`),
);

export const numberSeries = p.pgTable(
  "number_series",
  {
    id: pUuid<"numberSeries">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    sellerProfileId: safeUuid<"sellerProfile">("seller_profile_id"),
    documentType: p
      .text("document_type", { enum: NUMBER_SERIES_DOCUMENT_TYPES })
      .notNull(),
    name: p.varchar({ length: 128 }).notNull(),
    pattern: p.varchar({ length: 128 }).notNull(),
    padding: p.integer().notNull(),
    isDefault: p.boolean("is_default").notNull().default(false),
    archivedAt: timestamptz("archived_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.sellerProfileId],
        foreignColumns: [sellerProfiles.id],
        name: "number_series_seller_profile_id_fk",
      })
      .onDelete("no action"),
    p
      .uniqueIndex("number_series_org_id_uidx")
      .on(table.organizationId, table.id),
    p
      .index("number_series_org_created_idx")
      .on(table.organizationId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    p
      .uniqueIndex("number_series_org_type_default_uidx")
      .on(table.organizationId, table.documentType)
      .where(
        sql`${table.isDefault} AND ${table.archivedAt} IS NULL AND ${table.sellerProfileId} IS NULL`,
      ),
    p
      .uniqueIndex("number_series_org_type_seller_default_uidx")
      .on(table.organizationId, table.documentType, table.sellerProfileId)
      .where(
        sql`${table.isDefault} AND ${table.archivedAt} IS NULL AND ${table.sellerProfileId} IS NOT NULL`,
      ),
    p.check(
      "number_series_document_type_check",
      sql`${table.documentType} IN (${sql.join(NUMBER_SERIES_DOCUMENT_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "number_series_padding_check",
      sql`${table.padding} BETWEEN 1 AND 6`,
    ),
    p.check(
      "number_series_archived_default_check",
      sql`${table.archivedAt} IS NULL OR NOT ${table.isDefault}`,
    ),
    ...reviewResetOwnerPolicies("number_series"),
    ...orgPolicies(),
  ],
);

export const numberSeriesCounters = p.pgTable(
  "number_series_counters",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    seriesId: safeUuid<"numberSeries">("series_id").notNull(),
    periodKey: p.varchar("period_key", { length: 128 }).notNull(),
    lastValue: p.integer("last_value").notNull(),
  },
  (table) => [
    p.primaryKey({ columns: [table.seriesId, table.periodKey] }),
    p
      .foreignKey({
        columns: [table.organizationId, table.seriesId],
        foreignColumns: [numberSeries.organizationId, numberSeries.id],
        name: "number_series_counters_series_org_fk",
      })
      .onDelete("cascade"),
    p.index("number_series_counters_org_idx").on(table.organizationId),
    p.check(
      "number_series_counters_positive_check",
      sql`${table.lastValue} > 0`,
    ),
    ...reviewResetOwnerPolicies("number_series_counters"),
    ...orgPolicies(),
  ],
);

export const numberSeriesAllocations = p.pgTable(
  "number_series_allocations",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    seriesId: safeUuid<"numberSeries">("series_id").notNull(),
    documentType: p
      .text("document_type", { enum: NUMBER_SERIES_DOCUMENT_TYPES })
      .notNull(),
    number: p.varchar({ length: 64 }).notNull(),
    issuedAt: timestamptz("issued_at").notNull(),
    // The invoice the series gave this number to. Only that invoice's
    // deletion releases the number; the same number typed by hand on another
    // invoice never does. Null when the owner cannot be told apart.
    invoiceId: safeUuid<"invoice">("invoice_id"),
  },
  (table) => [
    p.primaryKey({
      name: "number_series_allocations_number_pk",
      columns: [table.organizationId, table.documentType, table.number],
    }),
    p
      .foreignKey({
        columns: [table.organizationId, table.seriesId],
        foreignColumns: [numberSeries.organizationId, numberSeries.id],
        name: "number_series_allocations_series_org_fk",
      })
      .onDelete("cascade"),
    p.index("number_series_allocations_series_idx").on(table.seriesId),
    // A series gives a number once. Its document type never changes after it is
    // created, so the type is no part of this key.
    p
      .uniqueIndex("number_series_allocations_series_number_uidx")
      .on(table.seriesId, table.number),
    p
      .index("number_series_allocations_org_number_idx")
      .on(table.organizationId, table.documentType, table.number),
    p
      .foreignKey({
        columns: [table.invoiceId],
        foreignColumns: [invoices.id],
        name: "number_series_allocations_invoice_fk",
      })
      .onDelete("set null"),
    p
      .index("number_series_allocations_invoice_idx")
      .on(table.invoiceId)
      .where(sql`${table.invoiceId} IS NOT NULL`),
    p.check(
      "number_series_allocations_document_type_check",
      sql`${table.documentType} IN (${sql.join(NUMBER_SERIES_DOCUMENT_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    ...numberAllocationOwnerBackfillPolicies(table),
    ...reviewResetOwnerPolicies("number_series_allocations"),
    ...orgPolicies(),
  ],
);

export const rateTables = p.pgTable(
  "rate_tables",
  {
    id: pUuid<"rateTable">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Who owns the table: the firm, one client, or one matter.
    scope: p
      .text("scope", { enum: RATE_TABLE_SCOPES })
      .notNull()
      .default(LEGACY_OWNER_SCOPE),
    // The owning matter; set exactly when scope is matter.
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "cascade" },
    ),
    name: p.varchar({ length: 256 }).notNull(),
    currency: p.varchar({ length: 3 }).notNull(),
    isDefault: p.boolean("is_default").notNull().default(false),
    // The owning client contact; set exactly when scope is client.
    clientId: safeUuid<"contact">("client_id").references(() => contacts.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "rate_tables_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .index("rate_tables_ws_default_idx")
      .on(table.workspaceId, table.isDefault),
    // A client card names a contact of its own organization.
    p
      .foreignKey({
        columns: [table.organizationId, table.clientId],
        foreignColumns: [contacts.organizationId, contacts.id],
        name: "rate_tables_client_organization_fk",
      })
      .onDelete("cascade"),
    p.index("rate_tables_ws_client_idx").on(table.workspaceId, table.clientId),
    p
      .index("rate_tables_org_client_default_idx")
      .on(table.organizationId, table.clientId, table.isDefault)
      .where(sql`${table.workspaceId} IS NULL`),
    p.check(
      "rate_tables_scope_owner_check",
      sql`(${table.scope} = 'organization' AND ${table.workspaceId} IS NULL AND ${table.clientId} IS NULL) OR (${table.scope} = 'client' AND ${table.workspaceId} IS NULL AND ${table.clientId} IS NOT NULL) OR (${table.scope} = 'matter' AND ${table.workspaceId} IS NOT NULL AND ${table.clientId} IS NULL)`,
    ),
    ...wsOrganizationPolicies("rate_tables", { columns: table }),
    ...organizationOwnedRowPolicies("rate_tables"),
  ],
);

export const rateEntries = p.pgTable(
  "rate_entries",
  {
    id: pUuid<"rateEntry">().primaryKey(),
    // The matter of a matter table's line; null on firm and client tables,
    // whose lines are reached through their table.
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "cascade" },
    ),
    rateTableId: safeUuid<"rateTable">("rate_table_id")
      .notNull()
      .references(() => rateTables.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .references(() => user.id, { onDelete: "cascade" }),
    role: p.text("role", { enum: ORGANIZATION_ROLE_NAMES }),
    // Optional activity qualifier; user and role targets remain mutually exclusive.
    activityCodeId: safeUuid<"billingCode">("activity_code_id").references(
      () => billingCodes.id,
      { onDelete: "no action" },
    ),
    hourlyRate: centsColumn("hourly_rate").notNull(),
    effectiveFrom: p.date("effective_from").notNull(),
    effectiveTo: p.date("effective_to"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("rate_entries_table_user_from_idx")
      .on(table.rateTableId, table.userId, table.effectiveFrom),
    p
      .index("rate_entries_table_role_from_idx")
      .on(table.rateTableId, table.role, table.effectiveFrom),
    p.check(
      "rate_entries_exclusive_target_check",
      sql`${table.userId} IS NULL OR ${table.role} IS NULL`,
    ),
    p.check(
      "rate_entries_role_check",
      sql`${table.role} IS NULL OR ${table.role} IN (${sql.join(
        ORGANIZATION_ROLE_NAMES.map((role) => sql.raw(`'${role}'`)),
        sql`, `,
      )})`,
    ),
    p.index("rate_entries_workspace_id_idx").on(table.workspaceId),
    ...wsPolicies({ columns: table }),
    ...rateTableOwnedEntryPolicies(),
  ],
);

export const expenses = p.pgTable(
  "expenses",
  {
    id: pUuid<"expense">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),
    // The matter this cost bills. A matter with expenses cannot be deleted
    // (`WORKSPACE_DELETION_RETAINED_TABLES`).
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    userId: p
      .text("user_id")
      .references(() => user.id, { onDelete: "set null" }),
    matterId: safeUuid<"entity">("matter_id")
      .notNull()
      .references(() => entities.id, { onDelete: "restrict" }),
    dateIncurred: p.date("date_incurred").notNull(),
    amount: centsColumn("amount").notNull(),
    currency: p.varchar({ length: 3 }).notNull(),
    category: p.text("category", { enum: EXPENSE_CATEGORIES }).notNull(),
    description: p.text().notNull(),
    invoiceDescription: p.text("invoice_description"),
    billable: p.boolean().notNull().default(true),
    markup: p.integer().notNull().default(0),
    status: p
      .text("status", { enum: TIME_ENTRY_STATUSES })
      .notNull()
      .default("draft"),
    invoiceId: safeUuid<"invoice">("invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    receiptFileId: safeUuid<"userFile">("receipt_file_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: rowVersion("expenses", "updated_at"),
  },
  (table) => [
    ...importProvenanceConstraints("expenses", table),
    ...entityFeaturePolicies(
      table,
      new Map([[table.matterId, { target: "entities", kind: "context" }]]),
    ),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "expenses_workspace_organization_fk",
      })
      .onDelete("no action"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "expenses_workspace_id_workspaces_id_fkey",
      })
      .onDelete("no action"),
    p
      .index("expenses_ws_matter_status_idx")
      .on(table.workspaceId, table.matterId, table.status),
    p
      .index("expenses_ws_user_date_idx")
      .on(table.workspaceId, table.userId, table.dateIncurred),
    p.index("expenses_invoice_idx").on(table.invoiceId),
    p.check("expenses_amount_positive_check", sql`${table.amount} > 0`),
    ...wsOrganizationPolicies("expenses", {
      columns: table,
      references: new Map([
        [table.matterId, { target: "entities", kind: "context" }],
      ]),
    }),
  ],
);

export { INVOICE_STATUS, INVOICE_STATUSES };
export type { InvoiceStatus };

const PAYMENT_INSTRUCTION_VALUES = INVOICE_PAYMENT_INSTRUCTIONS.map(
  (instruction) => sql.raw(`'${instruction}'`),
);

export const invoices = p.pgTable(
  "invoices",
  {
    id: pUuid<"invoice">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Import provenance: external_source, external_id, external_change_key, imported_at. */
    ...importProvenanceColumns(),
    clientId: safeUuid<"contact">("client_id").references(() => contacts.id, {
      onDelete: "no action",
    }),
    workspaceId: safeWorkspaceId("workspace_id"),
    invoiceNumber: p.varchar("invoice_number", { length: 64 }),
    documentType: p
      .text("document_type", { enum: NUMBER_SERIES_DOCUMENT_TYPES })
      .notNull()
      .default("invoice"),
    originalInvoiceId: safeUuid<"invoice">("original_invoice_id"),
    // The issued invoice this draft replaces, set when correcting that invoice
    // creates it; deleting that invoice clears it.
    correctsInvoiceId: safeUuid<"invoice">("corrects_invoice_id"),
    billingMode: p
      .text("billing_mode", { enum: BILLING_ARRANGEMENT_MODES })
      .notNull()
      .default("hourly"),
    flatFeeAmount: centsColumn("flat_fee_amount"),
    // Retained on revert to draft so document type and original stay frozen.
    finalizedAt: timestamptz("finalized_at"),
    reference: p.varchar({ length: 256 }),
    status: p
      .text("status", { enum: INVOICE_STATUSES })
      .notNull()
      .default("draft"),
    // The issue date.
    invoiceDate: p.date("invoice_date").notNull(),
    taxableSupplyDate: p.date("taxable_supply_date"),
    dueDate: p.date("due_date"),
    currency: p.varchar({ length: 3 }).notNull(),
    /** Language frozen onto the invoice so every reader sees the same document. */
    language: p.text({ enum: INVOICE_LANGUAGES }).notNull().default("en"),
    sellerProfileId: safeUuid<"sellerProfile">("seller_profile_id").references(
      () => sellerProfiles.id,
    ),
    // Operating settlement account selected for this invoice. On first finalize,
    // coordinates are snapshotted onto the settlement_* columns below and kept
    // across revert and re-finalize.
    settlementAccountId: safeUuid<"settlementAccount">(
      "settlement_account_id",
    ).references(() => settlementAccounts.id, { onDelete: "set null" }),
    settlementScheme: p.text("settlement_scheme", {
      enum: SETTLEMENT_ACCOUNT_SCHEMES,
    }),
    settlementIban: p.varchar("settlement_iban", { length: 34 }),
    settlementBic: p.varchar("settlement_bic", { length: 11 }),
    settlementAccountNumber: p.varchar("settlement_account_number", {
      length: 64,
    }),
    settlementSortCode: p.varchar("settlement_sort_code", { length: 6 }),
    settlementRoutingNumber: p.varchar("settlement_routing_number", {
      length: 9,
    }),
    settlementAccountType: p.text("settlement_account_type", {
      enum: US_BANK_ACCOUNT_TYPES,
    }),
    settlementBankName: p.varchar("settlement_bank_name", { length: 256 }),
    // Timestamp of when settlement coordinates were snapshotted (at first
    // finalize or by the online backfill). NULL distinguishes pre-backfill
    // legacy issued invoices from post-cutover invoices finalized without an
    // account.
    settlementSnapshottedAt: timestamptz("settlement_snapshotted_at"),
    // Whether the seller was a VAT payer over the invoice's issues, read from
    // its seller profile by each finalize: true once any issue was a VAT
    // payer's, NULL once any issue's status is unknown (an invoice issued
    // before it was recorded, or without a seller) and before issue.
    issuedSellerVatPayer: p.boolean("issued_seller_vat_payer"),
    // Requested payment on the document, independent of recorded receipts.
    // Null leaves the seller's usual payment details in effect.
    paymentInstruction: p.text("payment_instruction", {
      enum: INVOICE_PAYMENT_INSTRUCTIONS,
    }),
    // An issued invoice whose number an earlier invoice of the same seller and
    // document type already held before numbers were unique per seller. It
    // keeps its number, which stays taken. Only the online repair sets this.
    numberDuplicate: p.boolean("number_duplicate").notNull().default(false),
    // Buyer as it should read on the document, copied when set so a later
    // contact edit does not rewrite an invoice.
    buyerName: p.varchar("buyer_name", { length: 512 }),
    buyerRegistrationId: p.varchar("buyer_registration_id", { length: 64 }),
    buyerTaxId: p.varchar("buyer_tax_id", { length: 64 }),
    buyerVatId: p.varchar("buyer_vat_id", { length: 64 }),
    buyerAddressLine1: p.varchar("buyer_address_line_1", { length: 512 }),
    buyerAddressLine2: p.varchar("buyer_address_line_2", { length: 512 }),
    buyerCity: p.varchar("buyer_city", { length: 256 }),
    buyerPostalCode: p.varchar("buyer_postal_code", { length: 32 }),
    buyerCountry: p.varchar("buyer_country", { length: 128 }),
    // Totals over the invoice lines, from `calculateDocumentTotals`
    // (`@stll/invoicing`); `totalAmount` is the gross. NULL on an invoice
    // whose total was written before invoice lines existed: reads derive the
    // amounts (`readInvoiceTotals`) and the next `recalculateInvoiceTotals`
    // stores them.
    netAmount: centsColumn("net_amount"),
    vatAmount: centsColumn("vat_amount"),
    vatExchangeRate: p.numeric("vat_exchange_rate", {
      precision: 24,
      scale: 12,
    }),
    vatExchangeRateSource: p.varchar("vat_exchange_rate_source", { length: 8 }),
    vatExchangeRateDate: p.date("vat_exchange_rate_date"),
    vatExchangeRateReference: p.varchar("vat_exchange_rate_reference", {
      length: 64,
    }),
    vatExchangeRateTaxPoint: p.date("vat_exchange_rate_tax_point"),
    // SAFETY: literal zero is a valid minor-unit integer default.
    totalAmount: centsColumn("total_amount").notNull().default(unsafeCents(0)),
    notes: p.text(),
    // When the invoice was marked sent. Kept once set, so a paid invoice
    // whose payments are voided returns to sent rather than finalized.
    sentAt: timestamptz("sent_at"),
    paidAt: timestamptz("paid_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: rowVersion("invoices", "updated_at").notNull(),
  },
  (table) => [
    ...importProvenanceConstraints("invoices", table),
    p.check(
      "invoices_payment_instruction_check",
      sql`${table.paymentInstruction} IS NULL OR (${table.documentType} = 'invoice' AND ${table.paymentInstruction} IN (${sql.join(PAYMENT_INSTRUCTION_VALUES, sql`, `)}))`,
    ),
    p.check(
      "invoices_settlement_scheme_check",
      sql`${table.settlementScheme} IS NULL OR ${table.settlementScheme} IN (${sql.join(SETTLEMENT_ACCOUNT_SCHEME_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoices_settlement_account_type_check",
      sql`${table.settlementAccountType} IS NULL OR ${table.settlementAccountType} IN (${sql.join(US_BANK_ACCOUNT_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p
      .index("invoices_client_backfill_idx")
      .on(table.id)
      .where(
        sql`${table.clientId} IS NULL AND ${table.workspaceId} IS NOT NULL`,
      ),
    p.unique("invoices_id_org_unique").on(table.id, table.organizationId),
    p.foreignKey({
      columns: [table.originalInvoiceId, table.organizationId],
      foreignColumns: [table.id, table.organizationId],
      name: "invoices_original_organization_fk",
    }),
    p.check(
      "invoices_scope_check",
      sql`${table.workspaceId} IS NOT NULL OR ${table.clientId} IS NOT NULL`,
    ),
    p.foreignKey({
      columns: [table.organizationId, table.clientId],
      foreignColumns: [contacts.organizationId, contacts.id],
      name: "invoices_client_organization_fk",
    }),
    p
      .index("invoices_org_client_created_idx")
      .on(table.organizationId, table.clientId, table.createdAt, table.id),
    p
      .uniqueIndex("invoices_client_number_uidx")
      .on(table.organizationId, table.clientId, table.invoiceNumber)
      .where(sql`${table.workspaceId} IS NULL`),
    p.check(
      "invoices_language_check",
      sql`${table.language} IN (${sql.join(
        INVOICE_LANGUAGES.map((value) => sql`${value}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "invoices_billing_mode_check",
      sql`${table.billingMode} IN (${sql.join(
        BILLING_ARRANGEMENT_MODES.map((value) => sql`${value}`),
        sql`, `,
      )}) AND ((${table.billingMode} = 'hourly' AND ${table.flatFeeAmount} IS NULL) OR (${table.billingMode} = 'flat_fee' AND ${table.flatFeeAmount} >= 0 AND ${table.flatFeeAmount} IS NOT NULL))`,
    ),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "invoices_workspace_organization_fk",
      })
      .onDelete("no action"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "invoices_workspace_id_workspaces_id_fkey",
      })
      .onDelete("no action"),
    p.unique("invoices_id_workspace_unique").on(table.id, table.workspaceId),
    p.foreignKey({
      columns: [table.originalInvoiceId, table.workspaceId],
      foreignColumns: [table.id, table.workspaceId],
      name: "invoices_original_invoice_workspace_fk",
    }),
    p
      .index("invoices_ws_original_idx")
      .on(table.workspaceId, table.originalInvoiceId),
    p
      .foreignKey({
        columns: [table.correctsInvoiceId],
        foreignColumns: [table.id],
        name: "invoices_corrects_invoice_fk",
      })
      .onDelete("set null"),
    // One replacement per original: only a correction sets the link, and an
    // original whose credit note is issued is never corrected again.
    p
      .uniqueIndex("invoices_corrects_invoice_idx")
      .on(table.correctsInvoiceId)
      .where(sql`${table.correctsInvoiceId} IS NOT NULL`),
    // The issued credit of an original sums the credit notes that name it.
    p
      .index("invoices_original_credit_idx")
      .on(table.originalInvoiceId, table.organizationId)
      .where(sql`${table.originalInvoiceId} IS NOT NULL`),
    p.check(
      "invoices_document_type_check",
      sql`${table.documentType} in (${sql.join(NUMBER_SERIES_DOCUMENT_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoices_original_invoice_check",
      sql`(${table.documentType} = 'credit_note') = (${table.originalInvoiceId} IS NOT NULL) AND (${table.originalInvoiceId} IS NULL OR ${table.originalInvoiceId} <> ${table.id})`,
    ),
    p
      .index("invoices_org_issue_date_idx")
      .on(table.organizationId, table.invoiceDate),
    p
      .index("invoices_org_supply_date_idx")
      .on(
        table.organizationId,
        sql`coalesce(${table.taxableSupplyDate}, ${table.invoiceDate})`,
      ),
    p.index("invoices_ws_status_idx").on(table.workspaceId, table.status),
    p
      .uniqueIndex("invoices_ws_number_uidx")
      .on(table.workspaceId, table.invoiceNumber),
    // Answers whether a seller's issued invoice already holds a number, marked
    // duplicates included.
    p
      .index("invoices_seller_number_idx")
      .on(
        table.organizationId,
        table.sellerProfileId,
        table.documentType,
        sql`stella_invoice_number_key(${table.invoiceNumber}) COLLATE "C"`,
      )
      .where(
        sql`${table.invoiceNumber} IS NOT NULL AND ${table.sellerProfileId} IS NOT NULL AND (${table.status} <> 'draft' OR ${table.finalizedAt} IS NOT NULL)`,
      ),
    // One issued invoice per number of a seller. Marked duplicates stay out.
    p
      .uniqueIndex("invoices_seller_number_uidx")
      .on(
        table.organizationId,
        table.sellerProfileId,
        table.documentType,
        sql`stella_invoice_number_key(${table.invoiceNumber}) COLLATE "C"`,
      )
      .where(
        sql`${table.invoiceNumber} IS NOT NULL AND ${table.sellerProfileId} IS NOT NULL AND NOT ${table.numberDuplicate} AND (${table.status} <> 'draft' OR ${table.finalizedAt} IS NOT NULL)`,
      ),
    ...invoicePolicies(table),
    ...reviewResetOwnerPolicies("invoices"),
  ],
);

const VAT_TREATMENT_SQL_VALUES = VAT_TREATMENTS.map((treatment) =>
  sql.raw(`'${treatment}'`),
);
const INVOICE_LINE_SOURCE_SQL_VALUES = INVOICE_LINE_SOURCES.map((source) =>
  sql.raw(`'${source}'`),
);

/**
 * One line of an invoice. `netAmount` is authoritative: quantity times unit
 * price for a manual line, the entry's own billed amount for a time entry or
 * an expense. VAT and gross come from `calculateDocumentTotals`
 * (`@stll/invoicing`) and are stored with the line.
 *
 * A time entry or expense is billed by at most one line whose invoice is not
 * void. Voiding an invoice stamps `releasedAt` on its lines, which keeps them
 * on the voided document and takes them out of the partial unique indexes,
 * so the entry can be billed again. Issuing a credit note stamps it the same
 * way on each original line one of its `credited_line` lines names, and on
 * the flat-fee line the covered entries ride on. A released line may lose its source
 * reference when that entry is later deleted; a line that still bills its
 * entry must keep it, so deleting a billed entry is refused.
 *
 * Matter deletion is refused while lines reference it. NO ACTION also lets
 * an explicit organization deletion remove the matter, invoice and lines
 * through its own cascades.
 */
export const invoiceLines = p.pgTable(
  "invoice_lines",
  {
    id: pUuid<"invoiceLine">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "no action" }),
    invoiceId: safeUuid<"invoice">("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    billingPurpose: p
      .text("billing_purpose", {
        enum: INVOICE_BILLING_PURPOSE_VALUES,
      })
      .notNull()
      .default(INVOICE_BILLING_PURPOSE.ORDINARY),
    position: p.integer().notNull(),
    description: p.text().notNull(),
    recordedDescription: p.text("recorded_description"),
    recordedQuantity: p.numeric("recorded_quantity", {
      precision: INVOICE_LINE_INPUT_LIMITS.quantityPrecision,
      scale: INVOICE_LINE_INPUT_LIMITS.quantityScale,
    }),
    recordedUnit: p.varchar("recorded_unit", {
      length: INVOICE_LINE_INPUT_LIMITS.unitMaxChars,
    }),
    recordedUnitPrice: centsColumn("recorded_unit_price"),
    recordedNetAmount: centsColumn("recorded_net_amount"),
    quantity: p
      .numeric({
        precision: INVOICE_LINE_INPUT_LIMITS.quantityPrecision,
        scale: INVOICE_LINE_INPUT_LIMITS.quantityScale,
      })
      .notNull(),
    unit: p.varchar({ length: INVOICE_LINE_INPUT_LIMITS.unitMaxChars }),
    unitPrice: centsColumn("unit_price").notNull(),
    vatRateBps: p.integer("vat_rate_bps").notNull(),
    vatTreatment: p.text("vat_treatment", { enum: VAT_TREATMENTS }).notNull(),
    // The statutory basis printed for exempt and non-VAT-payer invoice lines.
    exemptionReason: p.text("exemption_reason"),
    netAmount: centsColumn("net_amount").notNull(),
    vatAmount: centsColumn("vat_amount").notNull(),
    grossAmount: centsColumn("gross_amount").notNull(),
    source: p.text("source", { enum: INVOICE_LINE_SOURCES }).notNull(),
    // A released line outlives its source: once the entry is back in the
    // ledger it may be deleted, and the voided document keeps the line.
    timeEntryId: safeUuid<"timeEntry">("time_entry_id").references(
      () => timeEntries.id,
      { onDelete: "set null" },
    ),
    expenseId: safeUuid<"expense">("expense_id").references(() => expenses.id, {
      onDelete: "set null",
    }),
    releasedAt: timestamptz("released_at"),
    // The original invoice line a credit-note line credits in full.
    creditedLineId: safeUuid<"invoiceLine">("credited_line_id"),
    // An amount credit reserves value on this line without releasing its work.
    amountCreditedLineId: safeUuid<"invoiceLine">("amount_credited_line_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    completeInvoiceVisibilityPolicy("invoice_lines", table),
    // An issued credit note that released work can be neither voided nor
    // reverted, and a draft takes its lines with it, so a line is credited in
    // full at most once for good.
    p
      .foreignKey({
        columns: [table.creditedLineId],
        foreignColumns: [table.id],
        name: "invoice_lines_credited_line_fk",
      })
      .onDelete("no action"),
    p
      .uniqueIndex("invoice_lines_credited_line_uidx")
      .on(table.creditedLineId)
      .where(sql`${table.creditedLineId} IS NOT NULL`),
    p
      .foreignKey({
        columns: [table.amountCreditedLineId],
        foreignColumns: [table.id],
        name: "invoice_lines_amount_credited_line_fk",
      })
      .onDelete("no action"),
    p
      .index("invoice_lines_amount_credited_line_idx")
      .on(table.amountCreditedLineId)
      .where(sql`${table.amountCreditedLineId} IS NOT NULL`),
    p.check(
      "invoice_lines_amount_credit_source_check",
      sql`${table.amountCreditedLineId} IS NULL OR ${table.source} = 'manual'`,
    ),
    invoiceLineOwnerReadPolicy(),
    p.check(
      "invoice_lines_recorded_snapshot_check",
      sql`(${table.recordedDescription} IS NULL AND ${table.recordedQuantity} IS NULL AND ${table.recordedUnitPrice} IS NULL AND ${table.recordedNetAmount} IS NULL) OR (${table.recordedDescription} IS NOT NULL AND ${table.recordedQuantity} IS NOT NULL AND ${table.recordedUnitPrice} IS NOT NULL AND ${table.recordedNetAmount} IS NOT NULL)`,
    ),
    p.check(
      "invoice_lines_billing_purpose_check",
      sql`${table.billingPurpose} IN (${sql.join(
        INVOICE_BILLING_PURPOSE_VALUES.map((value) => sql`${value}`),
        sql`, `,
      )}) AND (${table.billingPurpose} <> 'flat_fee' OR ${table.source} = 'manual')`,
    ),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "invoice_lines_workspace_organization_fk",
      })
      .onDelete("no action"),
    p
      .index("invoice_lines_invoice_position_idx")
      .on(table.invoiceId, table.position, table.id),
    p
      .index("invoice_lines_workspace_organization_idx")
      .on(table.workspaceId, table.organizationId),
    p.index("invoice_lines_time_entry_idx").on(table.timeEntryId),
    p.index("invoice_lines_expense_idx").on(table.expenseId),
    p
      .uniqueIndex("invoice_lines_time_entry_billed_uidx")
      .on(table.timeEntryId)
      .where(
        sql`${table.timeEntryId} IS NOT NULL AND ${table.releasedAt} IS NULL`,
      ),
    p
      .uniqueIndex("invoice_lines_expense_billed_uidx")
      .on(table.expenseId)
      .where(
        sql`${table.expenseId} IS NOT NULL AND ${table.releasedAt} IS NULL`,
      ),
    p.check(
      "invoice_lines_source_check",
      sql`${table.source} in (${sql.join(INVOICE_LINE_SOURCE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoice_lines_source_reference_check",
      sql`((${table.source} = 'manual' AND ${table.timeEntryId} IS NULL AND ${table.expenseId} IS NULL) OR (${table.source} = 'time_entry' AND (${table.timeEntryId} IS NOT NULL OR ${table.releasedAt} IS NOT NULL) AND ${table.expenseId} IS NULL) OR (${table.source} = 'expense' AND (${table.expenseId} IS NOT NULL OR ${table.releasedAt} IS NOT NULL) AND ${table.timeEntryId} IS NULL) OR (${table.source} = 'credited_line' AND ${table.timeEntryId} IS NULL AND ${table.expenseId} IS NULL)) AND ((${table.source} = 'credited_line') = (${table.creditedLineId} IS NOT NULL))`,
    ),
    p.check(
      "invoice_lines_vat_treatment_check",
      sql`${table.vatTreatment} in (${sql.join(VAT_TREATMENT_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoice_lines_vat_rate_check",
      sql`${table.vatRateBps} between 0 and 10000`,
    ),
    p.check(
      "invoice_lines_amounts_check",
      sql`${table.quantity} >= 0 AND ${table.unitPrice} >= 0 AND ((${table.netAmount} >= 0 AND ${table.vatAmount} >= 0) OR (${table.netAmount} <= 0 AND ${table.vatAmount} <= 0)) AND ${table.grossAmount} = ${table.netAmount} + ${table.vatAmount}`,
    ),
    p.check("invoice_lines_position_check", sql`${table.position} >= 0`),
    p.check(
      "invoice_lines_description_check",
      sql`length(${table.description}) between 1 and 10000`,
    ),
    ...reviewResetOwnerPolicies("invoice_lines"),
    ...wsOrganizationPolicies("invoice_lines", { columns: table }, "or"),
  ],
);

/**
 * How a send's emails left: `pending` while they go out, then `delivered` to
 * every recipient, `partial` when some failed, `failed` when none left (the
 * link is then revoked with the send).
 */
const INVOICE_SEND_DELIVERY_STATUSES = [
  "pending",
  "delivered",
  "partial",
  "failed",
] as const;
export type InvoiceSendDeliveryStatus =
  (typeof INVOICE_SEND_DELIVERY_STATUSES)[number];

const INVOICE_SEND_DELIVERY_STATUS_SQL_VALUES =
  INVOICE_SEND_DELIVERY_STATUSES.map((status) => sql.raw(`'${status}'`));

const currentUserOwnsInvoiceSends = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_sends'::regclass)`;

/**
 * One delivery of an issued invoice by email: who sent it to whom, and the
 * link the email carried. The link is a bearer token; only its SHA-256 is
 * stored. A send never changes the invoice it delivers, and every re-send is
 * a new row, so the rows are the invoice's delivery history.
 *
 * Rows are visible only together with their invoice (the restrictive policy
 * reads `invoices` under its own row security), and they leave with it.
 * The table owner reads them only through `invoice_link_scope`, the lookup
 * that resolves a link's token to its tenant.
 */
export const invoiceSends = p.pgTable(
  "invoice_sends",
  {
    id: pUuid<"invoiceSend">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The tenant key is installed after migrations; row security checks the invoice organization.
    invoiceId: safeUuid<"invoice">("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    // Historical attribution; links remain valid after the sender is deleted.
    sentByUserId: p
      .text("sent_by_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    recipients: p.text().array().notNull(),
    // The recipients whose email the provider refused.
    failedRecipients: p
      .text("failed_recipients")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    message: p.text(),
    language: p.text({ enum: INVOICE_LANGUAGES }).notNull(),
    replyTo: p.varchar("reply_to", { length: 320 }).notNull(),
    tokenHash: p.varchar("token_hash", { length: 64 }).notNull(),
    expiresAt: timestamptz("expires_at")
      .notNull()
      .default(sql`(now() + '60 days'::interval)`),
    deliveryStatus: p
      .text("delivery_status", { enum: INVOICE_SEND_DELIVERY_STATUSES })
      .notNull()
      .default("pending"),
    revokedAt: timestamptz("revoked_at"),
    // Immutable revocation attribution survives account and membership removal.
    revokedByUserId: p.text("revoked_by_user_id"),
    firstViewedAt: timestamptz("first_viewed_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => {
    const ownerViewedCheck = sql`${currentUserOwnsInvoiceSends} AND ${table.tokenHash} = NULLIF(pg_catalog.current_setting('app.invoice_link_hash', true), '')`;
    return [
      p.uniqueIndex("invoice_sends_token_hash_uidx").on(table.tokenHash),
      p
        .index("invoice_sends_invoice_created_idx")
        .on(table.invoiceId, table.createdAt, table.id),
      p
        .index("invoice_sends_org_created_idx")
        .on(table.organizationId, table.createdAt),
      p
        .index("invoice_sends_sent_by_idx")
        .on(table.sentByUserId)
        .where(sql`${table.sentByUserId} IS NOT NULL`),
      p
        .index("invoice_sends_revoked_by_idx")
        .on(table.revokedByUserId)
        .where(sql`${table.revokedByUserId} IS NOT NULL`),
      p.check(
        "invoice_sends_delivery_status_check",
        sql`${table.deliveryStatus} in (${sql.join(INVOICE_SEND_DELIVERY_STATUS_SQL_VALUES, sql`, `)})`,
      ),
      p.check(
        "invoice_sends_language_check",
        sql`${table.language} IN (${sql.join(
          INVOICE_LANGUAGES.map((value) => sql`${value}`),
          sql`, `,
        )})`,
      ),
      p.check(
        "invoice_sends_recipients_check",
        sql`cardinality(${table.recipients}) BETWEEN ${sql.raw(String(INVOICE_SEND_LIMITS.minRecipients))} AND ${sql.raw(String(INVOICE_SEND_LIMITS.maxRecipients))} AND ${table.failedRecipients} <@ ${table.recipients}`,
      ),
      p.check(
        "invoice_sends_message_check",
        sql`${table.message} IS NULL OR length(${table.message}) BETWEEN 1 AND ${sql.raw(String(INVOICE_SEND_LIMITS.messageMaxChars))}`,
      ),
      p.check(
        "invoice_sends_revoked_check",
        sql`${table.revokedByUserId} IS NULL OR ${table.revokedAt} IS NOT NULL`,
      ),
      // A send whose emails all failed carries a dead link: it is revoked in
      // the same write that records the failure.
      p.check(
        "invoice_sends_failed_revoked_check",
        sql`${table.deliveryStatus} <> 'failed' OR ${table.revokedAt} IS NOT NULL`,
      ),
      p.pgPolicy("invoice_sends_organization_select", {
        for: "select",
        to: stella,
        using: organizationCheck,
      }),
      p.pgPolicy("invoice_sends_organization_insert", {
        for: "insert",
        to: stella,
        withCheck: organizationCheck,
      }),
      p.pgPolicy("invoice_sends_organization_update", {
        for: "update",
        to: stella,
        using: organizationCheck,
        withCheck: organizationCheck,
      }),
      completeInvoiceVisibilityPolicy("invoice_sends", table),
      p.pgPolicy("invoice_sends_owner_select", {
        for: "select",
        to: "public",
        using: currentUserOwnsInvoiceSends,
      }),
      p.pgPolicy("invoice_sends_owner_viewed", {
        for: "update",
        to: "public",
        using: ownerViewedCheck,
        withCheck: ownerViewedCheck,
      }),
    ];
  },
);

/** Request writers complete delivery or revoke; the token gate alone stamps access. */
export const INVOICE_SEND_UPDATE_COLUMNS = [
  invoiceSends.deliveryStatus,
  invoiceSends.failedRecipients,
  invoiceSends.revokedAt,
  invoiceSends.revokedByUserId,
] as const;

export const INVOICE_PAYMENT_ORIGIN = {
  LEGACY: "legacy",
  RECORDED: "recorded",
} as const;

const INVOICE_PAYMENT_ORIGINS = [
  INVOICE_PAYMENT_ORIGIN.LEGACY,
  ...Object.values(INVOICE_PAYMENT_ORIGIN).filter(
    (origin) => origin !== INVOICE_PAYMENT_ORIGIN.LEGACY,
  ),
] as const;

const INVOICE_PAYMENT_ORIGIN_SQL_VALUES = INVOICE_PAYMENT_ORIGINS.map(
  (origin) => sql.raw(`'${origin}'`),
);

const INVOICE_PAYMENT_METHOD_SQL_VALUES = INVOICE_PAYMENT_METHODS.map(
  (method) => sql.raw(`'${method}'`),
);

/**
 * One payment a client made towards an issued invoice, in the invoice's
 * currency. On a credit note it records the refund paid out. The invoice is
 * paid once its non-voided payments reach its total; `lib/billing/invoice-payments`
 * owns that rule and every write.
 *
 * A payment is never deleted: a mistaken one is voided (`voidedAt`), and the
 * row stays as the record of what was entered and reversed. It hangs off the
 * invoice, which outlives its matters, so payments survive matter deletion;
 * only the organization's own deletion removes them. Actor ids are kept as
 * plain text so they outlive the account that recorded or voided the payment.
 *
 * The invoice's tenant key (`invoices_id_org_unique`) is installed by the
 * online phase, after schema migrations, so the invoice reference is the
 * primary key. Row security pairs the tenants: a payment is written only with
 * the caller's organization and only for an invoice the caller can see, and a
 * visible invoice is always the caller's organization's.
 */
export const invoicePayments = p.pgTable(
  "invoice_payments",
  {
    id: pUuid<"invoicePayment">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Payments exist only on issued invoices, which the application never
    // deletes; the cascade serves the deliberate removals (organization
    // deletion, the review reset's billing stage, test cleanup).
    invoiceId: safeUuid<"invoice">("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    amount: centsColumn("amount").notNull(),
    paidOn: p.date("paid_on").notNull(),
    method: p.text("method", { enum: INVOICE_PAYMENT_METHODS }).notNull(),
    // Server-set provenance distinguishes a repaired settlement from a payment entered through the payment owner.
    origin: p.text("origin", { enum: INVOICE_PAYMENT_ORIGINS }).notNull(),
    reference: p.varchar("reference", {
      length: INVOICE_PAYMENT_INPUT_LIMITS.referenceMaxChars,
    }),
    note: p.varchar("note", {
      length: INVOICE_PAYMENT_INPUT_LIMITS.noteMaxChars,
    }),
    // Null only on a settlement recorded for an invoice marked paid before
    // payment records existed (`lib/billing/invoice-payment-backfill`): nobody entered it.
    recordedBy: p.text("recorded_by").$type<SafeId<"user">>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    voidedAt: timestamptz("voided_at"),
    voidedBy: p.text("voided_by").$type<SafeId<"user">>(),
  },
  (table) => [
    p
      .index("invoice_payments_org_paid_on_idx")
      .on(table.organizationId, table.paidOn, table.invoiceId)
      .where(sql`${table.voidedAt} IS NULL`),
    p.index("invoice_payments_invoice_idx").on(table.invoiceId),
    p.index("invoice_payments_organization_idx").on(table.organizationId),
    p.check("invoice_payments_amount_check", sql`${table.amount} > 0`),
    p.check(
      "invoice_payments_method_check",
      sql`${table.method} in (${sql.join(INVOICE_PAYMENT_METHOD_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoice_payments_origin_check",
      sql`${table.origin} in (${sql.join(INVOICE_PAYMENT_ORIGIN_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoice_payments_void_check",
      sql`(${table.voidedAt} IS NULL) = (${table.voidedBy} IS NULL)`,
    ),
    completeInvoiceVisibilityPolicy("invoice_payments", table),
    p.pgPolicy("invoice_payments_recorded_insert", {
      as: "restrictive",
      for: "insert",
      to: stella,
      withCheck: sql`${table.origin} = ${sql.raw(`'${INVOICE_PAYMENT_ORIGIN.RECORDED}'`)} AND ${table.recordedBy} IS NOT NULL`,
    }),
    invoicePaymentNoDeletePolicy(),
    ...invoicePaymentOwnerBackfillPolicies(
      table,
      sql.raw(`'${INVOICE_PAYMENT_ORIGIN.LEGACY}'`),
    ),
    ...reviewResetOwnerPolicies("invoice_payments"),
    ...orgPolicies(),
  ],
);

/**
 * One VAT bucket of a paid advance that a final invoice deducts: the share of
 * the advance's own net, VAT and gross in that treatment and rate, from
 * `allocateAdvanceDeduction` (`@stll/invoicing`). The final invoice's stored
 * totals are its lines minus these rows, so what is due never counts the
 * advance twice.
 *
 * `stella_invoice_advance_deduction_guard` (migration
 * 20261201031500_invoice_advance_deductions) enforces the links for every
 * writer: a draft final invoice and an issued advance of the same
 * organization, seller, client, matter and currency, no live credit note on
 * the advance, and the gross deducted by all non-void invoices never above
 * the advance's non-voided payments. Voiding the final invoice frees its
 * rows; voiding or crediting the advance, voiding one of its payments, or
 * moving either invoice to another seller, client, matter or currency is
 * refused while a live deduction depends on it. Rows are written only by
 * `lib/billing/invoice-advance-deductions` and are content: they change only
 * on a draft that was never issued.
 */
export const invoiceAdvanceDeductions = p.pgTable(
  "invoice_advance_deductions",
  {
    id: pUuid<"invoiceAdvanceDeduction">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The final invoice; deleting its draft takes the deduction with it.
    invoiceId: safeUuid<"invoice">("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    // The deducted advance. An issued advance is never deleted.
    advanceInvoiceId: safeUuid<"invoice">("advance_invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "no action" }),
    // The advance's issued number and date, copied so the final invoice reads
    // whole through its own row security; the guard checks they match.
    advanceNumber: p.varchar("advance_number", { length: 64 }).notNull(),
    advanceIssueDate: p.date("advance_issue_date").notNull(),
    vatRateBps: p.integer("vat_rate_bps").notNull(),
    vatTreatment: p.text("vat_treatment", { enum: VAT_TREATMENTS }).notNull(),
    netAmount: centsColumn("net_amount").notNull(),
    vatAmount: centsColumn("vat_amount").notNull(),
    grossAmount: centsColumn("gross_amount").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("invoice_advance_deductions_bucket_uidx")
      .on(
        table.invoiceId,
        table.advanceInvoiceId,
        table.vatTreatment,
        table.vatRateBps,
      ),
    p
      .index("invoice_advance_deductions_advance_idx")
      .on(table.advanceInvoiceId),
    p
      .index("invoice_advance_deductions_organization_idx")
      .on(table.organizationId),
    p.check(
      "invoice_advance_deductions_amounts_check",
      sql`${table.netAmount} >= 0 AND ${table.vatAmount} >= 0 AND ${table.grossAmount} > 0 AND ${table.grossAmount} = ${table.netAmount} + ${table.vatAmount}`,
    ),
    p.check(
      "invoice_advance_deductions_rate_check",
      sql`${table.vatRateBps} >= 0`,
    ),
    p.check(
      "invoice_advance_deductions_vat_treatment_check",
      sql`${table.vatTreatment} in (${sql.join(VAT_TREATMENT_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "invoice_advance_deductions_distinct_check",
      sql`${table.invoiceId} <> ${table.advanceInvoiceId}`,
    ),
    // Part of the final invoice's content: visible with that invoice, as its
    // lines are. Writers lock the advance through the caller's own access.
    completeInvoiceVisibilityPolicy("invoice_advance_deductions", table),
    invoiceAdvanceDeductionOwnerReadPolicy(),
    ...reviewResetOwnerPolicies("invoice_advance_deductions"),
    ...orgPolicies(),
  ],
);

export const vatRates = p.pgTable(
  "vat_rates",
  {
    id: pUuid<"vatRate">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    code: p.varchar({ length: 64 }).notNull(),
    name: p.varchar({ length: 128 }).notNull(),
    rateBps: p.integer("rate_bps").notNull(),
    validFrom: p.date("valid_from").notNull(),
    validTo: p.date("valid_to"),
    archivedAt: timestamptz("archived_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("vat_rates_org_created_idx")
      .on(table.organizationId, table.createdAt, table.id)
      .where(sql`${table.archivedAt} IS NULL`),
    p
      .index("vat_rates_org_code_valid_idx")
      .on(table.organizationId, table.code, table.validFrom)
      .where(sql`${table.archivedAt} IS NULL`),
    p.check("vat_rates_rate_bps_check", sql`${table.rateBps} >= 0`),
    p.check(
      "vat_rates_validity_check",
      sql`${table.validTo} IS NULL OR ${table.validTo} > ${table.validFrom}`,
    ),
    ...reviewResetOwnerPolicies("vat_rates"),
    ...orgPolicies(),
  ],
);

const TIMER_SIGNAL_MEMBER_CHECK = sql`(
  "time_entry_timer_states"."organization_id" = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1 FROM ${member}
    WHERE ${member.organizationId} = "time_entry_timer_states"."organization_id"
      AND ${member.userId} = (SELECT current_setting('app.user_id', true))
  )
)`;
const TIMER_SIGNAL_VISIBILITY_CHECK = sql`(
  ${TIMER_SIGNAL_MEMBER_CHECK}
  AND (
    "time_entry_timer_states"."user_id" = (SELECT current_setting('app.user_id', true))
    OR EXISTS (
      SELECT 1 FROM ${timeEntries}
      WHERE ${timeEntries.id} = "time_entry_timer_states"."entry_id"
        AND ${timeEntries.organizationId} = "time_entry_timer_states"."organization_id"
        AND ${timeEntries.userId} = "time_entry_timer_states"."user_id"
    )
  )
)`;
const TIMER_SIGNAL_WRITER_CHECK = sql`(
  "time_entry_timer_states"."organization_id" = (SELECT current_setting('app.organization_id', true))
  AND EXISTS (
    SELECT 1 FROM ${member}
    WHERE ${member.organizationId} = "time_entry_timer_states"."organization_id"
      AND ${member.userId} = (SELECT current_setting('app.user_id', true))
      AND (
        "time_entry_timer_states"."user_id" = ${member.userId}
        OR ${member.role} IN (${sql.join(TIME_TIMER_ADMIN_ROLE_SQL_VALUES, sql`, `)})
      )
  )
)`;
const TIMER_SIGNAL_PROVENANCE_CHECK = sql`EXISTS (
  SELECT 1 FROM ${timeTimers}
  WHERE ${timeTimers.organizationId} = "time_entry_timer_states"."organization_id"
    AND ${timeTimers.userId} = "time_entry_timer_states"."user_id"
    AND ${timeTimers.legacyTimeEntryId} = "time_entry_timer_states"."entry_id"
)`;
const TIMER_SIGNAL_TRUTH_CHECK = sql`(
  ("time_entry_timer_states"."state" = 'running') = EXISTS (
    SELECT 1 FROM ${timeTimers}
    WHERE ${timeTimers.organizationId} = "time_entry_timer_states"."organization_id"
      AND ${timeTimers.userId} = "time_entry_timer_states"."user_id"
      AND ${timeTimers.legacyTimeEntryId} = "time_entry_timer_states"."entry_id"
      AND ${timeTimers.state} = 'running'
  )
)`;

export const timeEntryTimerStates = p.pgTable(
  "time_entry_timer_states",
  {
    entryId: safeUuid<"timeEntry">("entry_id")
      .primaryKey()
      .references(() => timeEntries.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    state: p.text("state", { enum: TIME_TIMER_STATES }).notNull(),
  },
  (table) => [
    ...reviewResetOwnerPolicies("time_entry_timer_states"),
    p
      .index("time_entry_timer_states_org_entry_idx")
      .on(table.organizationId, table.entryId),
    p.check(
      "time_entry_timer_states_state_check",
      sql`${table.state} IN (${sql.join(TIME_TIMER_STATE_SQL_VALUES, sql`, `)})`,
    ),
    p.pgPolicy("member_select", {
      for: "select",
      to: stella,
      using: TIMER_SIGNAL_VISIBILITY_CHECK,
    }),
    p.pgPolicy("owner_admin_insert", {
      for: "insert",
      to: stella,
      withCheck: sql`(${TIMER_SIGNAL_WRITER_CHECK} AND ${TIMER_SIGNAL_TRUTH_CHECK} AND ${TIMER_SIGNAL_PROVENANCE_CHECK})`,
    }),
    p.pgPolicy("owner_admin_update", {
      for: "update",
      to: stella,
      using: TIMER_SIGNAL_WRITER_CHECK,
      withCheck: sql`(${TIMER_SIGNAL_WRITER_CHECK} AND ${TIMER_SIGNAL_TRUTH_CHECK})`,
    }),
  ],
);

// Receipts survive edits or deletion of individual drafts so a network retry
// cannot recreate a reviewed batch. Only the authenticated owner can read it.
export const desktopTimeEntryBatches = p.pgTable(
  "desktop_time_entry_batches",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    idempotencyKey: p.varchar("idempotency_key", { length: 128 }).notNull(),
    requestFingerprint: p.varchar("request_fingerprint", { length: 64 }),
    status: p
      .text({ enum: DESKTOP_TIME_ENTRY_BATCH_STATUSES })
      .notNull()
      .default(DESKTOP_TIME_ENTRY_BATCH_STATUSES[0]),
    result: jsonb().$type<DesktopTimeEntryBatchResponse>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_time_entry_batches_pkey",
      columns: [table.organizationId, table.userId, table.idempotencyKey],
    }),
    p.check(
      "desktop_time_entry_batches_key_check",
      sql`length(${table.idempotencyKey}) > 0`,
    ),
    p.check(
      "desktop_time_entry_batches_fingerprint_check",
      sql`${table.requestFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "desktop_time_entry_batches_status_check",
      sql`(${table.status} = 'committed' AND ${table.requestFingerprint} IS NOT NULL AND ${table.result} IS NOT NULL) OR (${table.status} = 'cancelled' AND ${table.requestFingerprint} IS NULL AND ${table.result} IS NULL)`,
    ),
    ...userOrganizationPolicies("organizationFirst"),
    ...reviewResetOwnerPolicies("desktop_time_entry_batches"),
  ],
);
