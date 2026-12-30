import * as p from "drizzle-orm/pg-core";

import {
  BUSINESS_REGISTRY_CREDENTIAL_SLUGS,
  INVOICE_LANGUAGES,
} from "@stll/api-contract";
import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS,
} from "@stll/api-contract/chat-run-target";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { ORGANIZATION_DATA_BOX_LIMIT } from "@stll/api-contract/data-box";
import {
  DEFAULT_DESKTOP_AI_ACTION_POLICY,
  DESKTOP_AI_ACTION_POLICIES,
} from "@stll/api-contract/desktop-ai-actions";
import type { SavedDesign } from "@stll/api-contract/document-design";
import {
  LOCAL_RUN_DEFAULT_NETWORK_MODE,
  LOCAL_RUN_NETWORK_LISTED_MODES,
  LOCAL_RUN_NETWORK_MAX_DOMAINS,
  LOCAL_RUN_NETWORK_MODES,
} from "@stll/api-contract/local-run-network";
import {
  DEFAULT_SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_POLICIES,
} from "@stll/api-contract/sharepoint-access";
import type { TimeZoneId } from "@stll/time";

import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";
import { ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH } from "@/api/db/organization-settings-constants";
import {
  DEFAULT_MANAGED_AI_RESIDENCY,
  MANAGED_AI_RESIDENCIES,
} from "@/api/lib/chat/ai-data-policy";
import { SANCTIONS_MONITORING_MODES } from "@/api/lib/lists/sanctions/monitoring-vocabulary";
import { PERSONAL_API_KEY_POLICIES } from "@/api/lib/machine-api-key-config";
import {
  EXA_REGIONS,
  READING_SERVICES,
  SEARCH_SERVICES,
  TOOL_KEY_SUPPLIERS,
  TRANSLATION_SERVICES,
} from "@/api/lib/web-search/tool-services/ids";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  bytea,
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
  wsPolicies,
} from "./common";
import type { PracticeJurisdiction } from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

export const businessRegistryCredentials = p.pgTable(
  "business_registry_credentials",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    registry: p
      .text("registry", { enum: BUSINESS_REGISTRY_CREDENTIAL_SLUGS })
      .notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    iv: bytea("iv").notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.registry] }),
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "business_registry_credentials_org_fk",
      })
      .onDelete("cascade"),
    p.check(
      "business_registry_credentials_registry_check",
      sql`${table.registry} in (${sql.join(
        BUSINESS_REGISTRY_CREDENTIAL_SLUGS.map((slug) => sql.raw(`'${slug}'`)),
        sql`, `,
      )})`,
    ),
    ...orgPolicies(),
  ],
);

export const DOCUMENT_PROCESSING_MODE = {
  OFF: "off",
  SEARCHABLE_TEXT: "searchable-text",
} as const;

export const DOCUMENT_PROCESSING_MODES = [
  DOCUMENT_PROCESSING_MODE.OFF,
  DOCUMENT_PROCESSING_MODE.SEARCHABLE_TEXT,
] as const;
export type DocumentProcessingMode = (typeof DOCUMENT_PROCESSING_MODES)[number];

export const DEFAULT_DOCUMENT_PROCESSING_MODE =
  "off" as const satisfies DocumentProcessingMode;

export const AI_BILLING_DRAFTS_MODE = {
  DISABLED: "disabled",
  ENABLED: "enabled",
} as const;
export const AI_BILLING_DRAFTS_MODES = [
  AI_BILLING_DRAFTS_MODE.DISABLED,
  ...Object.values(AI_BILLING_DRAFTS_MODE).filter(
    (mode) => mode !== AI_BILLING_DRAFTS_MODE.DISABLED,
  ),
] as const;
/** Drafting is on until an administrator turns it off; no setup is needed. */
export const DEFAULT_AI_BILLING_DRAFTS_MODE = AI_BILLING_DRAFTS_MODE.ENABLED;

export const DEFAULT_TIME_MINIMUM_UNIT_MINUTES = 6;
export const DEFAULT_TIME_EDIT_WINDOW_DAYS = 90;
export const DEFAULT_TIME_NARRATIVE_REQUIRED = true;

const DOCUMENT_PROCESSING_MODE_SQL_VALUES = DOCUMENT_PROCESSING_MODES.map(
  (mode) => sql.raw(`'${mode}'`),
);

const SHAREPOINT_ACCESS_POLICY_SQL_VALUES = SHAREPOINT_ACCESS_POLICIES.map(
  (policy) => sql.raw(`'${policy}'`),
);

export const matterCounters = p.pgTable(
  "matter_counters",
  {
    id: pUuid<"matterCounter">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    scopeKey: p.varchar("scope_key", { length: 128 }).notNull(),
    lastValue: p.integer("last_value").notNull().default(0),
  },
  (table) => [
    p
      .uniqueIndex("matter_counters_org_scope_uidx")
      .on(table.organizationId, table.scopeKey),
    ...orgPolicies(),
  ],
);

export const documentCounters = p.pgTable(
  "document_counters",
  {
    id: pUuid<"documentCounter">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    lastValue: p.integer("last_value").notNull().default(0),
  },
  (table) => [
    p.uniqueIndex("document_counters_ws_uidx").on(table.workspaceId),
    ...wsPolicies({ columns: table }),
  ],
);

/**
 * Every matter reference documents have been numbered under, with the matter
 * that owns it and how far its numbering has run.
 *
 * A printed stamp `{reference}/{seq}.v{n}` names a matter for as long as the
 * file exists, so a reference that has numbered anything belongs to its matter
 * for good: the matter update refuses to hand it to a different matter, and
 * `workspaceId` is what that refusal reads. A null owner is a deleted matter,
 * which retires the reference rather than freeing it.
 *
 * `lastValue` is the high-water mark the reference has reached. Allocation
 * floors the matter's own counter at it, so a sequence number cannot repeat
 * under one reference even if some future path writes a reference the refusal
 * did not see.
 */
export const documentReferenceCounters = p.pgTable(
  "document_reference_counters",
  {
    id: pUuid<"documentReferenceCounter">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    reference: p.varchar("reference", { length: 64 }).notNull(),
    /**
     * The matter that first numbered documents under this reference. Nullable
     * and `SET NULL` on delete: the row outlives the matter so the reference
     * stays retired rather than becoming available again.
     */
    workspaceId: safeWorkspaceId("workspace_id"),
    lastValue: p.integer("last_value").notNull().default(0),
  },
  (table) => [
    // Named explicitly: the inferred constraint name exceeds PostgreSQL's
    // 63-byte identifier limit and would be silently truncated.
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "document_reference_counters_org_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
        name: "document_reference_counters_workspace_fk",
      })
      .onDelete("set null"),
    p
      .uniqueIndex("document_reference_counters_org_ref_uidx")
      .on(table.organizationId, table.reference),
    p.index("document_reference_counters_workspace_idx").on(table.workspaceId),
    ...orgPolicies(),
  ],
);

/** Immutable named alternatives to the organization default. Listing designs
 * never transfers the underlying DOCX packages. */
export const organizationLetterheads = p.pgTable(
  "organization_letterheads",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    id: p.uuid().notNull(),
    name: p.varchar({ length: 80 }).notNull(),
    docx: bytea("docx").notNull(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.id] }),
    p
      .uniqueIndex("organization_letterheads_name_idx")
      .on(table.organizationId, sql`lower(${table.name})`),
    ...orgPolicies(),
  ],
);

export const OWED_WORK_KINDS = [
  "upload_flows",
  "version_diff",
  "list_comment_mention",
  "mcp_token_revocation",
  "task_assigned",
  "task_comment_mention",
  "task_comment",
  "chat_comment_mention",
  "chat_comment",
  "chat_shared",
  "document_comment_mention",
  "signal_event",
  "held_upload",
  "draft_kept",
] as const;
export type OwedWorkKind = (typeof OWED_WORK_KINDS)[number];

const owedWorkOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.owed_work'::regclass)`;

/**
 * Work a committed write still owes (`lib/idempotency/owed-work.ts`). A
 * request records its own; only the owner reads, retries and removes it.
 */
export const owedWork = p.pgTable(
  "owed_work",
  {
    kind: p.text("kind", { enum: OWED_WORK_KINDS }).notNull(),
    /** The row the work follows; it may be gone by the time the work runs. */
    sourceId: p.uuid("source_id").notNull(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Parsed by the kind's schema when the work runs. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    /** Claims so far; each one is a new holder of the row. */
    attempts: p.integer("attempts").notNull().default(0),
    /** When the scheduler may claim it: past the holder's time, or a retry. */
    runAt: timestamptz("run_at").notNull(),
    /** The row's last moment: it is removed then, tried or not. */
    keepUntil: timestamptz("keep_until"),
  },
  (table) => [
    p.primaryKey({
      columns: [table.kind, table.sourceId],
      name: "owed_work_pk",
    }),
    // One organization's due rows, oldest first; also the cascade's lookup.
    p
      .index("owed_work_turn_idx")
      .on(table.organizationId, table.runAt, table.kind, table.sourceId),
    // Whether anything is due at all, without a visit to each organization.
    p.index("owed_work_run_at_idx").on(table.runAt),
    p
      .index("owed_work_keep_until_idx")
      .on(table.keepUntil)
      .where(sql`${table.keepUntil} IS NOT NULL`),
    p.check(
      "owed_work_kind_check",
      sql`${table.kind} IN (${sql.join(
        OWED_WORK_KINDS.map((kind) => sql.raw(`'${kind}'`)),
        sql`, `,
      )})`,
    ),
    p.check("owed_work_attempts_check", sql`${table.attempts} >= 0`),
    p.pgPolicy("owed_work_owner", {
      for: "all",
      to: "public",
      using: owedWorkOwner,
      withCheck: owedWorkOwner,
    }),
    p.pgPolicy("owed_work_insert", {
      for: "insert",
      to: stella,
      withCheck: organizationCheck,
    }),
  ],
);

export const organizationToolCredentials = p.pgTable(
  "organization_tool_credentials",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    supplier: p.text("supplier", { enum: TOOL_KEY_SUPPLIERS }).notNull(),
    ciphertext: bytea("ciphertext").notNull(),
    iv: bytea("iv").notNull(),
    region: p.text("region", { enum: EXA_REGIONS }),
    updatedBy: p
      .text("updated_by")
      .references(() => user.id, { onDelete: "set null" }),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (table) => [
    p.primaryKey({ columns: [table.organizationId, table.supplier] }),
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "organization_tool_credentials_organization_id_fkey",
      })
      .onDelete("cascade"),
    p.index("organization_tool_credentials_actor_idx").on(table.updatedBy),
    p.check(
      "organization_tool_credentials_region_check",
      sql`${table.supplier} = 'exa' AND ${table.region} IS NOT NULL AND ${table.region} IN (${sql.join(
        EXA_REGIONS.map((item) => sql.raw(`'${item}'`)),
        sql`, `,
      )})`,
    ),
    p.pgPolicy("organization_select", {
      for: "select",
      to: stella,
      using: organizationCheck,
    }),
  ],
);

export const organizationSettings = p.pgTable(
  "organization_settings",
  {
    id: pUuid<"organizationSettings">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .unique()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** A normalized, body-free DOCX for new documents, never the administrator's original file. */
    letterheadDocx: bytea("letterhead_docx"),
    /** Reusable choices only. Never persist draft names or body text here. */
    savedDesigns: jsonb("saved_designs")
      .$type<SavedDesign[]>()
      .notNull()
      .default([]),
    /** Changes on removal too, so clearing and uploading again invalidates earlier edits. */
    letterheadRevision: p.text("letterhead_revision").notNull().default("none"),
    aiBillingDraftsMode: p
      .text("ai_billing_drafts_mode", { enum: AI_BILLING_DRAFTS_MODES })
      .notNull()
      .default(DEFAULT_AI_BILLING_DRAFTS_MODE),
    personalApiKeyPolicy: p
      .text("personal_api_key_policy", { enum: PERSONAL_API_KEY_POLICIES })
      .notNull()
      .default("enabled"),
    /**
     * The most a chat turn run on a member's computer may do without asking
     * (`ask < auto < full_auto`). A turn above it is refused when it starts;
     * a run already going keeps the mode it started with.
     */
    localRunMaxApprovalMode: p
      .text("local_run_max_approval_mode", {
        enum: CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
      })
      .notNull()
      .default(CHAT_LOCAL_RUN_DEFAULT_MAX_APPROVALS),
    /**
     * What the coding agents on members' computers may reach on the internet
     * beyond their model and stella: `open` (no limit), `closed` (nothing),
     * `allowlist` (`local_run_network_domains`) or `ask` (those hosts, and
     * any other once the member allows it). Every turn carries the value
     * stored when it starts; a harness that cannot keep to it is refused.
     */
    localRunNetworkMode: p
      .text("local_run_network_mode", { enum: LOCAL_RUN_NETWORK_MODES })
      .notNull()
      .default(LOCAL_RUN_DEFAULT_NETWORK_MODE),
    /**
     * The hosts an `allowlist` network reaches (at least one) and an `ask`
     * network reaches without asking (any number), each a lowercase DNS name,
     * optionally led by `*.`; empty with any other mode.
     */
    localRunNetworkDomains: p
      .text("local_run_network_domains")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Whether AI actions run on the acting member's connected computer when
     * it can take them (`preferred`), or never on members' computers, chats
     * run there included (`off`).
     */
    desktopAIActions: p
      .text("desktop_ai_actions", { enum: DESKTOP_AI_ACTION_POLICIES })
      .notNull()
      .default(DEFAULT_DESKTOP_AI_ACTION_POLICY),
    /** Default document language for invoices; null derives it from the seller. */
    invoiceLanguage: p.text("invoice_language", { enum: INVOICE_LANGUAGES }),
    sanctionsMonitoringMode: p
      .text("sanctions_monitoring_mode", { enum: SANCTIONS_MONITORING_MODES })
      .notNull()
      .default("enabled"),
    matterNumberPattern: p
      .varchar("matter_number_pattern", { length: 128 })
      .notNull()
      .default("{SEQ}"),
    /**
     * Token pattern new uploads are renamed to in matters that opt in; null
     * leaves uploaded names alone. See `@stll/api-contract/document-name`.
     */
    documentNamePattern: p.varchar("document_name_pattern", { length: 128 }),
    /**
     * Citation style chosen for the organization; null derives it from the
     * primary practice jurisdiction. See `citationStyleOfPractice`.
     */
    citationStyle: p.text("citation_style").$type<ReleasedCitationStyleId>(),
    matterNumberPadding: p
      .integer("matter_number_padding")
      .notNull()
      .default(3),
    /**
     * When true, matter titles show the allocated reference beside the
     * name. Off, the title is exactly the name entered at creation. The
     * reference is still allocated either way so document numbers stay unique.
     */
    matterNumberingEnabled: p
      .boolean("matter_numbering_enabled")
      .notNull()
      .default(false),
    /**
     * When true, notification emails and push alerts say only what kind of
     * thing happened, never which task, matter, person or workflow it was
     * about. Read at send time, so turning it on covers everything not yet
     * sent.
     */
    notificationDetailsHidden: p
      .boolean("notification_details_hidden")
      .notNull()
      .default(false),
    protectAiActivity: p
      .boolean("protect_ai_activity")
      .notNull()
      .default(false),
    timeMinimumUnitMinutes: p
      .integer("time_minimum_unit_minutes")
      .notNull()
      .default(DEFAULT_TIME_MINIMUM_UNIT_MINUTES),
    timeEditWindowDays: p
      .integer("time_edit_window_days")
      .notNull()
      .default(DEFAULT_TIME_EDIT_WINDOW_DAYS),
    timeLockedThroughMonth: p.date("time_locked_through_month"),
    timeNarrativeRequired: p
      .boolean("time_narrative_required")
      .notNull()
      .default(DEFAULT_TIME_NARRATIVE_REQUIRED),
    /**
     * IANA zone whose calendar decides the organization's "today" (lock
     * months, invoice dates, due work). Null means the default derived from
     * the primary practice jurisdiction at read time; see
     * `lib/organization-time-zone.ts`. Written only through
     * `parseTimeZoneId`.
     */
    timeZone: p.text("time_zone").$type<TimeZoneId>(),
    documentStampEnabled: p
      .boolean("document_stamp_enabled")
      .notNull()
      .default(true),
    /**
     * Whether uploaded documents may receive additional processing beyond
     * their native text layer. Defaults off so an organization must opt in
     * before OCR-derived searchable text is generated.
     */
    documentProcessingMode: p
      .text("document_processing_mode", {
        enum: DOCUMENT_PROCESSING_MODES,
      })
      .notNull()
      .default(DEFAULT_DOCUMENT_PROCESSING_MODE),
    practiceJurisdictions: jsonb("practice_jurisdictions")
      .$type<PracticeJurisdiction[]>()
      .notNull()
      .default([]),
    // The organization's own data-box IDs (lowercase); they decide whether a
    // filed data-box message is outgoing or incoming.
    dataBoxIds: jsonb("data_box_ids").$type<string[]>().notNull().default([]),
    /**
     * Per-slug overrides for built-in native tools (e.g. ARES). The
     * effective state of a tool is `overrides[slug] ?? jurisdictionDefault`,
     * where the jurisdiction default is whether the tool's
     * recommended jurisdictions intersect the org's practice
     * jurisdictions. Absent entries mean "use the default".
     */
    nativeToolOverrides: jsonb("native_tool_overrides")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    /**
     * Legacy disable list that nothing reads or writes any more. Each
     * row keeps the value its last synced toggle left, so it may lag
     * nativeToolOverrides, the only source of truth. A later migration
     * drops this column.
     */
    disabledNativeTools: jsonb("disabled_native_tools")
      .$type<string[]>()
      .notNull()
      .default([]),
    /** Encrypted OrgAIConfig JSON (AES-256-GCM). */
    aiConfigEncrypted: bytea("ai_config_encrypted"),
    /** AES-GCM initialization vector for aiConfigEncrypted. */
    aiConfigIv: bytea("ai_config_iv"),
    /** Null keeps the installation default for document translation. */
    translateService: p.text("translate_service", {
      enum: TRANSLATION_SERVICES,
    }),
    /** Null follows the installation's search provider. */
    searchService: p.text("search_service", { enum: SEARCH_SERVICES }),
    /** Null follows the installation's reader. */
    readService: p.text("read_service", { enum: READING_SERVICES }),
    /** Encrypted DeepL API key (single opaque string, AES-256-GCM). */
    deeplApiKeyEncrypted: bytea("deepl_api_key_encrypted"),
    /** AES-GCM initialization vector for deeplApiKeyEncrypted. */
    deeplApiKeyIv: bytea("deepl_api_key_iv"),
    /** Encrypted web-search provider (Tavily) BYOK key, AES-256-GCM. */
    webSearchApiKeyEncrypted: bytea("web_search_api_key_encrypted"),
    /** AES-GCM initialization vector for webSearchApiKeyEncrypted. */
    webSearchApiKeyIv: bytea("web_search_api_key_iv"),
    /** Encrypted url-fetch provider (Jina) BYOK key, AES-256-GCM. */
    urlFetchApiKeyEncrypted: bytea("url_fetch_api_key_encrypted"),
    /** AES-GCM initialization vector for urlFetchApiKeyEncrypted. */
    urlFetchApiKeyIv: bytea("url_fetch_api_key_iv"),
    managedAIResidency: p
      .text("managed_ai_residency", { enum: MANAGED_AI_RESIDENCIES })
      .notNull()
      .default(DEFAULT_MANAGED_AI_RESIDENCY),
    /** Admin-authored instructions applied to every organization chat turn. */
    aiInstructions: p.text("ai_instructions").notNull().default(""),
    /**
     * Whether stella may annotate AI requests with prompt-cache
     * markers (Anthropic `cacheControl`, OpenAI `promptCacheKey`).
     * Controls stella's wire behaviour only — providers may still
     * auto-cache opportunistically; ZDR contracts are the only
     * true server-side disable.
     */
    promptCachingEnabled: p
      .boolean("prompt_caching_enabled")
      .notNull()
      .default(true),
    /**
     * Whether Anchor Verification asks the decision model for each claim's
     * verdict (`lists/verification/verdict-decider.ts`). Default off: the
     * language model that grades a claim decides its verdict alone.
     */
    verificationDecisionModelEnabled: p
      .boolean("verification_decision_model_enabled")
      .notNull()
      .default(false),
    /**
     * File-read opt-in for the delegated Microsoft Graph connection. Older
     * API tasks use this bit to admit SharePoint reads, so turning files off
     * must keep denying those tasks during a calendar capability rollout.
     */
    sharepointConnectionEnabled: p
      .boolean("sharepoint_connection_enabled")
      .notNull()
      .default(false),
    /** Calendar reads require their own organization opt-in. */
    microsoft365CalendarReadEnabled: p
      .boolean("microsoft365_calendar_read_enabled")
      .notNull()
      .default(false),
    /**
     * File-write opt-in: members may grant writing file content back to
     * SharePoint. Holds only beside the file-read opt-in; turning files off
     * clears it in a database trigger, older API tasks included.
     */
    sharepointFileWriteEnabled: p
      .boolean("sharepoint_file_write_enabled")
      .notNull()
      .default(false),
    /**
     * Whether bringing a SharePoint file into a matter asks the member to
     * confirm who will be able to read it there. Kept while SharePoint is
     * turned off, so turning it on again restores the organization's choice.
     */
    sharepointAccessPolicy: p
      .text("sharepoint_access_policy", { enum: SHAREPOINT_ACCESS_POLICIES })
      .notNull()
      .default(DEFAULT_SHAREPOINT_ACCESS_POLICY),
    /**
     * Whether stella may run background memory extraction over this
     * organization's compacted chat threads. Off by default so the
     * background AI spend on the organization's own provider key stays
     * an explicit opt-in (cost attribution, not a paid feature).
     */
    memoryExtractionEnabled: p
      .boolean("memory_extraction_enabled")
      .notNull()
      .default(false),
    /**
     * Whether the bundled template-pack catalogue is offered in this
     * organization's template library. Off hides the offer; installed
     * templates stay.
     */
    templatePacksHidden: p
      .boolean("template_packs_hidden")
      .notNull()
      .default(false),
    /**
     * Start of the current opt-in window of suggested skill wording for
     * changes in the law; null while it is off (`agent-skills/law-suggestions.ts`).
     */
    lawSuggestionsEnabledAt: timestamptz("law_suggestions_enabled_at"),
    /** Start of the current opt-in window; null while extraction is off. */
    memoryExtractionEnabledAt: timestamptz("memory_extraction_enabled_at"),
    /**
     * Durable tenant queue position for background extraction. Null means no
     * known eligible work; a compaction-insert trigger wakes the organization.
     */
    memoryExtractionScheduledAt: timestamptz("memory_extraction_scheduled_at"),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "organization_settings_tool_services_check",
      sql`
      ${table.translateService} IN (${sql.join(
        TRANSLATION_SERVICES.map((item) => sql.raw(`'${item}'`)),
        sql`, `,
      )}) AND
      ${table.searchService} IN (${sql.join(
        SEARCH_SERVICES.map((item) => sql.raw(`'${item}'`)),
        sql`, `,
      )}) AND
      ${table.readService} IN (${sql.join(
        READING_SERVICES.map((item) => sql.raw(`'${item}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_ai_instructions_length_check",
      sql`char_length(${table.aiInstructions}) <= ${sql.raw(String(ORGANIZATION_AI_INSTRUCTIONS_MAX_LENGTH))}`,
    ),
    p.check(
      "organization_settings_ai_billing_drafts_mode_check",
      sql`${table.aiBillingDraftsMode} IN (${sql.join(
        AI_BILLING_DRAFTS_MODES.map((mode) => sql.raw(`'${mode}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_personal_api_key_policy_check",
      sql`${table.personalApiKeyPolicy} IN (${sql.join(
        PERSONAL_API_KEY_POLICIES.map((policy) => sql.raw(`'${policy}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_managed_ai_residency_check",
      sql`${table.managedAIResidency} IN (${sql.join(
        MANAGED_AI_RESIDENCIES.map((region) => sql.raw(`'${region}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_data_box_ids_check",
      sql`jsonb_typeof(${table.dataBoxIds}) = 'array' AND jsonb_array_length(${table.dataBoxIds}) <= ${sql.raw(String(ORGANIZATION_DATA_BOX_LIMIT))}`,
    ),
    p.check(
      "organization_settings_invoice_language_check",
      sql`${table.invoiceLanguage} IS NULL OR ${table.invoiceLanguage} IN (${sql.join(
        INVOICE_LANGUAGES.map((value) => sql`${value}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_time_minimum_unit_check",
      sql`${table.timeMinimumUnitMinutes} > 0 AND 60 % ${table.timeMinimumUnitMinutes} = 0`,
    ),
    p.check(
      "organization_settings_time_edit_window_check",
      sql`${table.timeEditWindowDays} >= 0`,
    ),
    p.check(
      "organization_settings_time_locked_month_check",
      sql`${table.timeLockedThroughMonth} IS NULL OR (isfinite(${table.timeLockedThroughMonth}) AND EXTRACT(MONTH FROM ${table.timeLockedThroughMonth} + 1) <> EXTRACT(MONTH FROM ${table.timeLockedThroughMonth}))`,
    ),
    p.check(
      "organization_settings_sharepoint_file_write_check",
      sql`NOT ${table.sharepointFileWriteEnabled} OR ${table.sharepointConnectionEnabled}`,
    ),
    p.check(
      "organization_settings_sharepoint_access_policy_check",
      sql`${table.sharepointAccessPolicy} IN (${sql.join(SHAREPOINT_ACCESS_POLICY_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "organization_settings_document_processing_mode_check",
      sql`${table.documentProcessingMode} IN (${sql.join(DOCUMENT_PROCESSING_MODE_SQL_VALUES, sql`, `)})`,
    ),
    p
      .index("organization_settings_memory_extraction_queue_idx")
      .on(table.memoryExtractionScheduledAt, table.organizationId)
      .where(
        sql`${table.memoryExtractionEnabled} = true AND ${table.memoryExtractionScheduledAt} IS NOT NULL`,
      ),
    p.check(
      "organization_settings_sanctions_monitoring_mode_check",
      sql`${table.sanctionsMonitoringMode} IN (${sql.join(
        SANCTIONS_MONITORING_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_desktop_ai_actions_check",
      sql`${table.desktopAIActions} IN (${sql.join(
        DESKTOP_AI_ACTION_POLICIES.map((policy) => sql`${policy}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_local_run_max_approval_mode_check",
      sql`${table.localRunMaxApprovalMode} IN (${sql.join(
        CHAT_LOCAL_RUN_APPROVAL_CEILINGS.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "organization_settings_local_run_network_mode_check",
      sql`${table.localRunNetworkMode} IN (${sql.join(
        LOCAL_RUN_NETWORK_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    // An allowlist holds at least one host, ask mode any number, the other
    // modes none; at most the contract's number of them.
    p.check(
      "organization_settings_local_run_network_domains_check",
      sql`(${table.localRunNetworkMode} <> 'allowlist' OR cardinality(${table.localRunNetworkDomains}) > 0) AND (${table.localRunNetworkMode} IN (${sql.join(
        LOCAL_RUN_NETWORK_LISTED_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )}) OR cardinality(${table.localRunNetworkDomains}) = 0) AND cardinality(${table.localRunNetworkDomains}) <= ${sql.raw(String(LOCAL_RUN_NETWORK_MAX_DOMAINS))}`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Anonymization allowlist — entries that the detection pipeline
 * should NOT mask. The user marks a detected entity as a false
 * positive (e.g. their own client name signing a contract) and
 * the row lands here; the pipeline removes matches whose
 * canonical surface form is in this list at any of the three
 * applicable scopes (doc, workspace, org).
 *
 * Scope columns mirror the blacklist's NULL-pattern:
 *   - workspaceId NULL AND entityId NULL → org-wide
 *   - workspaceId set, entityId NULL    → workspace-wide
 *   - workspaceId set, entityId set     → single document
 *
 * Doc scope keys on `entityId` (the file's entity) so the
 * allowlist follows the file across version cuts; using
 * `fieldId` would lose the override every time the user saves a
 * new revision.
 */
export const anonymizationAllowlistEntries = p.pgTable(
  "anonymization_allowlist_entries",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"anonymizationAllowlistEntry">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "cascade",
      },
    ),
    entityId: safeUuid<"entity">("entity_id").references(() => entities.id, {
      onDelete: "cascade",
    }),
    label: p.varchar({ length: 64 }).notNull(),
    canonical: p.varchar({ length: 512 }).notNull(),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    // Named explicitly: drizzle's generated name exceeds PostgreSQL's 63-byte
    // identifier limit and was silently truncated in the catalog until
    // 20260813110000 renamed it.
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "anonymization_allowlist_entries_organization_fk",
      })
      .onDelete("cascade"),
    // MATCH SIMPLE: an org-wide entry (workspace_id NULL) is exempt, a
    // workspace-scoped one must name a workspace of its own organization.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "anonymization_allowlist_entries_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p.index("anonymization_allowlist_entries_org_idx").on(table.organizationId),
    p
      .index("anonymization_allowlist_entries_workspace_idx")
      .on(table.workspaceId)
      .where(sql`${table.workspaceId} is not null`),
    p
      .index("anonymization_allowlist_entries_entity_idx")
      .on(table.entityId)
      .where(sql`${table.entityId} is not null`),
    p
      .uniqueIndex("anonymization_allowlist_entries_org_canonical_uidx")
      .on(table.organizationId, sql`lower(${table.canonical})`)
      .where(sql`${table.workspaceId} is null and ${table.entityId} is null`),
    p
      .uniqueIndex("anonymization_allowlist_entries_ws_canonical_uidx")
      .on(table.workspaceId, sql`lower(${table.canonical})`)
      .where(
        sql`${table.workspaceId} is not null and ${table.entityId} is null`,
      ),
    p
      .uniqueIndex("anonymization_allowlist_entries_entity_canonical_uidx")
      .on(table.entityId, sql`lower(${table.canonical})`)
      .where(sql`${table.entityId} is not null`),
    ...orgPolicies(),
  ],
);

export const anonymizationBlacklistEntries = p.pgTable(
  "anonymization_blacklist_entries",
  {
    id: pUuid<"anonymizationBlacklistEntry">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    /**
     * When set, the entry is scoped to a single workspace
     * and is only consulted by detection runs for that
     * workspace. NULL means org-wide — the firm-level
     * default catalog the existing settings UI maintains.
     */
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "cascade",
      },
    ),
    label: p.varchar({ length: 64 }).notNull(),
    canonical: p.varchar({ length: 512 }).notNull(),
    variants: jsonb().$type<string[]>().notNull().default([]),
    enabled: p.boolean().notNull().default(true),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    updatedBy: p
      .text("updated_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.organizationId],
        foreignColumns: [organization.id],
        name: "anonymization_blacklist_entries_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "anonymization_blacklist_entries_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .index("anonymization_blacklist_entries_org_enabled_idx")
      .on(table.organizationId, table.enabled),
    p
      .index("anonymization_blacklist_entries_workspace_idx")
      .on(table.workspaceId, table.enabled),
    p
      .uniqueIndex("anonymization_blacklist_entries_org_canonical_uidx")
      .on(table.organizationId, sql`lower(${table.canonical})`)
      .where(sql`${table.workspaceId} is null`),
    p
      .uniqueIndex("anonymization_blacklist_entries_ws_canonical_uidx")
      .on(table.workspaceId, sql`lower(${table.canonical})`)
      .where(sql`${table.workspaceId} is not null`),
    ...orgPolicies(),
  ],
);
