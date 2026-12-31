import { defineRelations, isNotNull, isNull, sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";
import { customType } from "drizzle-orm/pg-core";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import {
  BILLING_STATUS,
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  TIME_ENTRY_SOURCE,
  TIME_ENTRY_SOURCES,
  TIME_ENTRY_STATUSES,
  TIME_ENTRY_SUGGESTION_STATUS,
  type TimeEntrySource,
  type TimeEntryStatus,
} from "@stll/api-contract";
import type { ConditionNode } from "@stll/conditions";
import type { CountryCode } from "@stll/country-codes";
import type { TemplateManifest } from "@stll/docx-engine/types";
import type { PersistedDecisionAnalysis } from "@stll/legal-ast/analysis";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import { member, organization, user } from "@/api/db/auth-schema";
import { bytea, jsonb, rowVersion, timestamptz } from "@/api/db/columns";
import {
  agentSkillChildPolicies,
  agentSkillPolicies,
  agentSkillResourcePolicies,
  agentSkillRevisionPolicies,
  aiMemoryPolicies,
  authoredNotePolicies,
  authoredOptionalMatterNotePolicies,
  caseLawAnalysisReaderDecisionPolicies,
  caseLawAnalysisReaderPolicies,
  caseLawAnalysisWriterPolicies,
  caseLawAnalysisWriterReadPolicies,
  caseLawIngestionOnlyPolicies,
  chatAgentPermissionPolicies,
  chatBrowserSiteGrantPolicies,
  chatBrowserSiteNotePolicies,
  chatCommandReceiptPolicies,
  chatLimitReminderPolicies,
  chatMessagePolicies,
  chatMessageRevisionPolicies,
  chatMessageRewritePolicies,
  chatMessageSearchDocumentPolicies,
  chatQueuedMessagePolicies,
  chatQueueHoldPolicies,
  chatThreadCompactionPolicies,
  chatThreadNamePolicies,
  chatThreadPlaceholderPolicies,
  chatThreadPolicies,
  chatThreadPreviewPassagePolicies,
  chatThreadReaderStatePolicies,
  chatThreadSearchDocumentPolicies,
  chatThreadSharePolicies,
  chatToolGrantPolicies,
  chatTurnPolicies,
  citationHostReopenOwnerReadPolicy,
  commentAuthorPolicies,
  commentMentionAuthorPolicies,
  corpusSampleReaderDecisionPolicies,
  corpusSampleReaderPolicies,
  fileChatThreadPolicies,
  globalCaseLawPolicies,
  inboxItemMarkPolicies,
  mcpConnectorAuthorizationReviewPolicies,
  mcpConnectorPolicies,
  mcpOAuthClientPolicies,
  mcpOAuthStatePolicies,
  mcpUserConnectionPolicies,
  namedWorkspacePolicies,
  notificationPolicies,
  organizationCheck,
  organizationOptionalWorkspacePolicies,
  orgPolicies,
  orgReadOnlyPolicies,
  outboundActionPolicies,
  ownerPolicy,
  publicCaseLawReaderPolicies,
  publicLawReaderPolicies,
  savedSearchPolicies,
  sharepointConnectionPolicies,
  sharepointOAuthStatePolicies,
  skillBlindTestPolicies,
  skillBuildPolicies,
  stella,
  stellaPublicLawReader,
  templateChatThreadPolicies,
  threadCommentMentionPolicies,
  threadCommentPolicies,
  userFilePolicies,
  userOrganizationPolicies,
  userPolicies,
  workspaceCheck,
  workspaceIdCheck,
  workspaceViewTemplatePolicies,
  wsDataScopePolicies,
  wsOrganizationPolicies,
  wsOrganizationReadOnlyPolicies,
  wsOrganizationScopedRequestPolicies,
  wsOrganizationUserPolicies,
  wsPolicies,
  wsRecordedOrganizationPolicies,
} from "@/api/db/rls";
import type {
  BankAccount,
  BillingAddress,
  BoundingBoxes,
  CellMetadata,
  ContactAddress,
  ContactEmail,
  ContactPersistedMetadata,
  ContactPhone,
  EntityKind,
  FieldContent,
  PropertyContent,
  PropertyTool,
} from "@/api/db/schema-validators";
import type {
  ChatCompactionSummary,
  ChatMessageRole,
  PersistedChatMessageContent,
} from "@/api/handlers/chat/persisted-chat-types";
import type { ClauseMetadata } from "@/api/handlers/clauses/metadata";
import type { TemplateRecipeDefinition } from "@/api/handlers/template-recipes/definition";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  MintedSafeIdType,
  SafeId,
  SafeIdType,
} from "@/api/lib/branded-types";
import type { ClauseBody } from "@/api/lib/clauses/types";
import type {
  DocumentSource,
  ImportDocumentSource,
} from "@/api/lib/document-source";
import type { AgendaAttendeeType } from "@/api/lib/entity-constants";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import type { CentsAmount } from "@/api/lib/money";
import { unsafeCents } from "@/api/lib/money";
import type { ViewLayout, ViewTemplateProperty } from "@/api/lib/views-schema";
import type {
  PlaybookDefinitionStatus,
  PlaybookPositions,
  PlaybookScope,
} from "@/api/lib/workflow/playbook-positions";

/** Metadata stored on link entities created by the web clipper. */
export type LinkMetadata = {
  url: string;
  snippet?: string;
  citation?: string;
  jurisdiction?: string;
  sourceType?: string;
};

export type PdfBatesJustificationBlock = {
  kind: "pdf-bates";
  fileFieldId: SafeId<"field">;
  statements: {
    text: string;
    citations: {
      bates: string;
      pageNumber: number;
    }[];
  }[];
};

/** A single DOCX citation, discriminated by whether its quote was
 *  grounded against an allow-listed source block at extraction time.
 *
 *  - `verified`: the quote matched a real block. It carries the block's
 *    literal text (rendered as the quote without re-parsing the DOCX)
 *    and the `blockId` a folio editor scrolls to.
 *  - `unverified`: the model produced a quote that matched no source
 *    block. There is no navigable block, so only the model's raw text
 *    is kept and the client renders it as a non-navigable hint. */
type DocxFolioJustificationCitation =
  | { citationStatus: "verified"; blockId: string; text: string }
  | { citationStatus: "unverified"; text: string };

export type DocxFolioJustificationBlock = {
  kind: "docx-folio";
  fileFieldId: SafeId<"field">;
  statements: {
    text: string;
    citations: DocxFolioJustificationCitation[];
  }[];
};

// What a tier-match verdict cited to decide it, resolved from the grader's
// ranked answer into stable references (never a raw array index) so a review
// facet or provenance card can render "matches fallback X" / "violates red line
// Y" without re-indexing the resolved tiers:
//   - `fallback`: the accepted alternative the value matched (its optional
//     label + resolved text).
//   - `redLine`: the not-acceptable rule the value violated (its stable id +
//     text) for a deviation.
export type VerdictMatchedRef =
  | { kind: "fallback"; label?: string; text: string }
  | { kind: "redLine"; ruleId: string; text: string };

// A playbook verdict's rationale. Unlike the document-citation blocks above it
// carries no file/bates/folio reference: a tier-match verdict is graded by
// comparing the already-extracted ASK value against the resolved tiered
// standard, so the provenance is the model's explanation plus, when present, the
// resolved `matchedRef` that decided the tier.
export type VerdictRationaleJustificationBlock = {
  kind: "playbook-verdict";
  rationale: string;
  matchedRef?: VerdictMatchedRef;
};

// One passage of a court decision the model leaned on, addressable in the
// reader by its anchor. It names no file field: the corpus is public and a
// decision is addressed by its own id, so the excerpt is carried here rather
// than re-read from a workspace file at render time.
type DecisionPassageJustificationBlock = {
  kind: "decision-passage";
  anchorId: string;
  /**
   * The number the court printed on the cited block, read from the
   * decision's AST when the answer was written; null when it printed none.
   */
  courtParagraphNumber: number | null;
  excerpt: string;
};

export type JustificationBlock =
  | PdfBatesJustificationBlock
  | DocxFolioJustificationBlock
  | VerdictRationaleJustificationBlock
  | DecisionPassageJustificationBlock;

export type JustificationContent = {
  version: 1;
  blocks: JustificationBlock[];
  /** Set on a clause summary, whose wording lives only in its citations. */
  gradeFrom?: "cited-passages";
};

/** Re-exported so the schema layer keeps one import surface; the agenda member
 *  tuples are declared in `@/api/lib/entity-constants` and every other consumer
 *  derives from them. */
export {
  AGENDA_AVAILABILITIES,
  AGENDA_ITEM_KINDS,
  AGENDA_ITEM_SOURCES,
  AGENDA_SENSITIVITIES,
} from "@/api/lib/entity-constants";
export type {
  AgendaAvailability,
  AgendaItemKind,
  AgendaItemSource,
  AgendaSensitivity,
} from "@/api/lib/entity-constants";

export type AgendaParticipant = {
  email: string | null;
  name: string | null;
};

export type AgendaAttendee = AgendaParticipant & {
  optional?: boolean;
  responseStatus?: string | null;
  type?: AgendaAttendeeType | null;
};

export type AgendaRecurrence = {
  pattern: string | null;
  range: string | null;
  raw?: unknown;
};

export type AgendaExternalData = Record<string, unknown>;

export type SchedulerIntervalSchedule = {
  type: "interval";
  everyMs: number;
};

export type SchedulerDailySchedule = {
  type: "daily";
  hour: number;
  minute: number;
  timeZone: string;
};

export type SchedulerSchedule =
  SchedulerDailySchedule | SchedulerIntervalSchedule;

export type SchedulerPayload = Record<string, unknown>;

export type PracticeJurisdiction = {
  countryCode: CountryCode;
  isPrimary: boolean;
};

export const ACCOUNT_DELETION_REQUEST_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
] as const;
export type AccountDeletionRequestStatus =
  (typeof ACCOUNT_DELETION_REQUEST_STATUSES)[number];

export const ENTITY_DELETION_CLEANUP_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
] as const;
export type EntityDeletionCleanupStatus =
  (typeof ENTITY_DELETION_CLEANUP_STATUSES)[number];

export const TEMPLATE_DELETION_CLEANUP_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
] as const;
export type TemplateDeletionCleanupStatus =
  (typeof TEMPLATE_DELETION_CLEANUP_STATUSES)[number];

/**
 * Whether a stored object's bytes passed the upload scan when they were
 * written. `unscanned` rows are scanned on their next read (see
 * `lib/file-scan/stored-object.ts`), so a row never reaches a parser on trust.
 */
export const STORED_FILE_SCAN_STATES = ["scanned", "unscanned"] as const;
export type StoredFileScanState = (typeof STORED_FILE_SCAN_STATES)[number];

const STORED_FILE_SCAN_STATE_SQL_VALUES = sql.join(
  STORED_FILE_SCAN_STATES.map((state) => sql.raw(`'${state}'`)),
  sql`, `,
);

/** Defaults to `unscanned`: a writer that records no proof gets a scan on read. */
export const storedFileScanState = () =>
  p
    .text("scan_state", { enum: STORED_FILE_SCAN_STATES })
    .notNull()
    .default("unscanned");

export const storedFileScanStateCheck = (name: string, column: AnyPgColumn) =>
  p.check(name, sql`${column} IN (${STORED_FILE_SCAN_STATE_SQL_VALUES})`);

/**
 * Search projections driven by the transactional repair queue. This one list
 * types the queue column, generates the table's CHECK constraint, names the
 * rows a drain claims, and keys its repair dispatch, so another projection
 * cannot be added to one of these and forgotten in the others.
 */
export const SEARCH_PROJECTION_KINDS = [
  "chat-thread",
  "contact",
  "entity",
  "workspace",
] as const;
export type SearchProjectionKind = (typeof SEARCH_PROJECTION_KINDS)[number];

export const DESTRUCTIVE_EFFECT_CHUNK_STATUSES = [
  "pending",
  "processing",
  "completed",
  "failed",
] as const;
export type DestructiveEffectChunkStatus =
  (typeof DESTRUCTIVE_EFFECT_CHUNK_STATUSES)[number];

export type AccountErasureReport = {
  retainedMatterContent: {
    workspaceId: SafeId<"workspace">;
    reason: "establishment_or_defence_of_legal_claims";
  }[];
};

export type AccountDeletionStorageCleanup = {
  s3Keys: string[];
  notBefore?: string;
};

export const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

/** A full transaction id, read as its decimal text. */
export const xid8 = customType<{ data: string }>({
  dataType: () => "xid8",
});

export const safeWorkspaceId = (name: string) =>
  p.uuid(name).$type<SafeId<"workspace">>();

export const safeOrganizationId = (name: string) =>
  p.varchar(name, { length: 128 }).$type<SafeId<"organization">>();

// A `uuid` column can only hold an id this codebase mints; auth-provider ids
// (`user`, `organization`) are text and never fit here.
export const safeUuid = <T extends MintedSafeIdType>(name: string) =>
  p.uuid(name).$type<SafeId<T>>();

/**
 * A money column, in the currency's minor units.
 *
 * `bigint`, not `integer`: a four-decimal currency (CLF) puts a plausible
 * amount past 2^31-1 the moment it is scaled, and an overflow on a money
 * column fails the write rather than rounding it. `mode: "number"` keeps the
 * TypeScript type `number` so the `CentsAmount` brand and everything that
 * carries it are unchanged; the write boundaries cap the value at
 * `Number.MAX_SAFE_INTEGER` (`tMinorUnitAmount`), which is where a JSON number
 * stops being the integer that was stored.
 */
export const centsColumn = (name: string) =>
  p.bigint(name, { mode: "number" }).$type<CentsAmount>();

export const pUuid = <T extends MintedSafeIdType>() =>
  p
    .uuid()
    .$defaultFn(createSafeId<T>)
    .$type<SafeId<T>>();

/**
 * Property computation lifecycle. Two states only — there is no
 * "uninitialized" limbo that the workflow planner could silently
 * skip:
 *  - "stale" : value needs (re)computation; queued for the next
 *              workflow run. AI properties land here at creation
 *              and any time their inputs change.
 *  - "fresh" : value is current. Manual properties land here at
 *              creation; AI properties move here after a workflow
 *              run completes.
 *
 * Callers must pick a status explicitly when inserting (the schema
 * column has no default), so a future fourth state cannot be
 * introduced and silently default new rows into a planner-skipped
 * limbo.
 */
export const PROPERTY_STATUSES = ["stale", "fresh"] as const;
export type PropertyStatus = (typeof PROPERTY_STATUSES)[number];

/**
 * Structural role a property plays beyond its content/tool shape.
 * `document-type-classifier` marks the single AI single-select column a
 * workspace's document-type routing keys off, so playbook gating and the
 * grouped table bind to it by identity instead of a magic column name
 * ("Document Type"): it survives renames and localized labels, and a partial
 * unique index makes a second classifier per workspace structurally impossible.
 * Null for ordinary properties.
 */
export const PROPERTY_ROLES = ["document-type-classifier"] as const;
export type PropertyRole = (typeof PROPERTY_ROLES)[number];

/** Re-exported so the schema layer keeps one import surface; the array is
 *  declared in `@stll/api-contract` and every other consumer derives from
 *  it. */
export { ENTITY_KINDS } from "@stll/api-contract";

export { LIST_ITEM_TYPES } from "@stll/api-contract/entity-options";
export type { ListItemType } from "@stll/api-contract/entity-options";

export const TASK_ASSIGNEE_ROLES = ["assignee", "reviewer"] as const;

export {
  BILLING_STATUS,
  EXPENSE_CATEGORIES,
  TIME_ENTRY_SOURCE,
  TIME_ENTRY_SOURCES,
  TIME_ENTRY_STATUSES,
  TIME_ENTRY_SUGGESTION_STATUS,
};
export type { ExpenseCategory, TimeEntrySource, TimeEntryStatus };

/**
 * Provenance of a chat thread's title. A discriminator (not a boolean) so
 * background AI title generation can never clobber a title the user chose:
 *   - "default": the placeholder title a freshly created thread starts with;
 *     the only source the background generator is allowed to replace.
 *   - "user": the user renamed the thread; a rename stamps this, and it is
 *     never overwritten by AI titling.
 *   - "ai": the background generator wrote the title; it stamps this after
 *     replacing a "default" title and never regenerates over its own result.
 *   - "copied": somebody typed the title in the chat this one was copied from;
 *     kept like "user", but not known to be this owner's words.
 */
export const CHAT_TITLE_SOURCES = ["default", "user", "ai", "copied"] as const;
export type ChatTitleSource = (typeof CHAT_TITLE_SOURCES)[number];
export const CHAT_TITLE_SOURCE = {
  DEFAULT: "default",
  USER: "user",
  AI: "ai",
  COPIED: "copied",
} as const satisfies Record<string, ChatTitleSource>;

/**
 * Whose words a chat message or an attached file holds. `user_id` names the
 * owner of the chat the row stands in, which for a copied chat is not always
 * the person who wrote it:
 *   - "written": the row was made in this chat, by its `user_id`;
 *   - "copied": it came with a copy, and `author_user_id` names who wrote it;
 *   - "copied_unknown": it came with a copy made before authors were recorded.
 */
export const CHAT_CONTENT_ORIGINS = [
  "written",
  "copied",
  "copied_unknown",
] as const;

/** A copied row names its author, and no other row does. */
export const chatContentOriginCheck = (table: {
  origin: AnyPgColumn;
  authorUserId: AnyPgColumn;
}) =>
  sql`${table.origin} IN (${sql.join(
    CHAT_CONTENT_ORIGINS.map((origin) => sql.raw(`'${origin}'`)),
    sql`, `,
  )}) AND (${table.origin} = 'copied') = (${table.authorUserId} IS NOT NULL)`;

/**
 * Whether a compaction checkpoint's summary may be mined for AI memory, and
 * when it may not, why.
 *
 * Compaction summaries are cumulative: a checkpoint folds the previous
 * checkpoint's summary into its own, so by the time a summary is read the text
 * it came from is no longer identifiable. Deriving extractability at read time
 * from the current deployment flag therefore lets a later re-enable mine
 * content recorded while memory was off, or content a user excluded, through a
 * summary that carries no record of where it came from.
 *
 * The decision belongs to the messages that were summarized, so it is recorded
 * on the segment that summarized them and inherited by every later segment:
 *   - "eligible": every message this summary covers was memory-eligible, and
 *     extraction was enabled for every segment folded into it.
 *   - "message-opted-out": the summary covers at least one message persisted
 *     with `memory_extraction_eligible = false`.
 *   - "consent-inactive": at least one segment was summarized while the
 *     deployment had memory extraction disabled.
 *   - "unknown": provenance predates this column. Not extractable, because the
 *     alternative is asserting a consent decision that was never recorded.
 *
 * Only "eligible" is extractable, and the value is monotone: a chain reports
 * the first reason it stopped being eligible and never recovers, because the
 * content that caused it survives in every later summary.
 */
export const CHAT_COMPACTION_MEMORY_ELIGIBILITIES = [
  "eligible",
  "message-opted-out",
  "consent-inactive",
  "unknown",
] as const;
export type ChatCompactionMemoryEligibility =
  (typeof CHAT_COMPACTION_MEMORY_ELIGIBILITIES)[number];
export const CHAT_COMPACTION_MEMORY_ELIGIBILITY = {
  ELIGIBLE: "eligible",
  MESSAGE_OPTED_OUT: "message-opted-out",
  CONSENT_INACTIVE: "consent-inactive",
  UNKNOWN: "unknown",
} as const satisfies Record<string, ChatCompactionMemoryEligibility>;

/**
 * Checkpoints whose summary the memory extractor may read. Total over the
 * union so a new eligibility value cannot land without a consent decision.
 */
export const CHAT_COMPACTION_MEMORY_EXTRACTABLE = {
  eligible: true,
  "message-opted-out": false,
  "consent-inactive": false,
  unknown: false,
} as const satisfies Record<ChatCompactionMemoryEligibility, boolean>;

// -- Contacts --

export {
  bytea,
  defineRelations,
  isNotNull,
  isNull,
  jsonb,
  member,
  organization,
  rowVersion,
  sql,
  timestamptz,
  unsafeCents,
  user,
};

export {
  agentSkillChildPolicies,
  agentSkillRevisionPolicies,
  agentSkillPolicies,
  agentSkillResourcePolicies,
  aiMemoryPolicies,
  chatMessagePolicies,
  chatMessageRevisionPolicies,
  chatMessageRewritePolicies,
  chatCommandReceiptPolicies,
  chatQueueHoldPolicies,
  chatQueuedMessagePolicies,
  chatTurnPolicies,
  chatMessageSearchDocumentPolicies,
  chatThreadCompactionPolicies,
  chatThreadNamePolicies,
  chatThreadPlaceholderPolicies,
  chatThreadPreviewPassagePolicies,
  chatThreadReaderStatePolicies,
  chatThreadSharePolicies,
  commentAuthorPolicies,
  commentMentionAuthorPolicies,
  chatThreadPolicies,
  chatThreadSearchDocumentPolicies,
  caseLawAnalysisReaderDecisionPolicies,
  caseLawAnalysisReaderPolicies,
  caseLawAnalysisWriterPolicies,
  caseLawAnalysisWriterReadPolicies,
  caseLawIngestionOnlyPolicies,
  citationHostReopenOwnerReadPolicy,
  corpusSampleReaderDecisionPolicies,
  corpusSampleReaderPolicies,
  fileChatThreadPolicies,
  globalCaseLawPolicies,
  publicCaseLawReaderPolicies,
  publicLawReaderPolicies,
  mcpConnectorAuthorizationReviewPolicies,
  mcpConnectorPolicies,
  mcpOAuthClientPolicies,
  mcpOAuthStatePolicies,
  mcpUserConnectionPolicies,
  namedWorkspacePolicies,
  organizationCheck,
  authoredNotePolicies,
  authoredOptionalMatterNotePolicies,
  organizationOptionalWorkspacePolicies,
  orgPolicies,
  orgReadOnlyPolicies,
  savedSearchPolicies,
  skillBlindTestPolicies,
  skillBuildPolicies,
  outboundActionPolicies,
  ownerPolicy,
  chatLimitReminderPolicies,
  chatAgentPermissionPolicies,
  chatBrowserSiteGrantPolicies,
  chatBrowserSiteNotePolicies,
  chatToolGrantPolicies,
  sharepointConnectionPolicies,
  sharepointOAuthStatePolicies,
  stella,
  stellaPublicLawReader,
  templateChatThreadPolicies,
  threadCommentMentionPolicies,
  threadCommentPolicies,
  userFilePolicies,
  inboxItemMarkPolicies,
  notificationPolicies,
  userOrganizationPolicies,
  userPolicies,
  workspaceIdCheck,
  workspaceCheck,
  workspaceViewTemplatePolicies,
  wsOrganizationPolicies,
  wsOrganizationUserPolicies,
  wsOrganizationReadOnlyPolicies,
  wsDataScopePolicies,
  wsOrganizationScopedRequestPolicies,
  wsPolicies,
  wsRecordedOrganizationPolicies,
};

export type {
  AnyPgColumn,
  BankAccount,
  BillingAddress,
  BoundingBoxes,
  CellMetadata,
  ChatCompactionSummary,
  ChatMessageRole,
  ClauseBody,
  ClauseMetadata,
  ConditionNode,
  ContactAddress,
  ContactEmail,
  ContactPersistedMetadata,
  ContactPhone,
  CorpusSourceDescriptor,
  CentsAmount,
  DecisionSection,
  DocumentAst,
  DocumentSource,
  EmptyAst,
  ImportDocumentSource,
  EntityKind,
  FieldContent,
  PersistedChatMessageContent,
  PersistedDecisionAnalysis,
  PlaybookDefinitionStatus,
  PlaybookPositions,
  PlaybookScope,
  PropertyContent,
  PropertyTool,
  SafeId,
  SafeIdType,
  TemplateManifest,
  TemplateRecipeDefinition,
  ViewLayout,
  ViewTemplateProperty,
};
