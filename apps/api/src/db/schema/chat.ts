import type { StreamChunk } from "@tanstack/ai";
import type { SQL } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { REASONING_EFFORTS } from "@stll/ai-catalog";
import type { ChatSendRequest } from "@stll/api-contract/chat";
import {
  CHAT_COMMAND_TYPES,
  type ChatCommandType,
} from "@stll/api-contract/chat-command";
import type { ChatMessageRevisionEdit } from "@stll/api-contract/chat-message-revisions";
import {
  CHAT_QUEUE_HOLD_REASONS,
  QUEUED_MESSAGE_FILES_ON_REMOVE_VALUES,
} from "@stll/api-contract/chat-queue";
import type { ChatLocalRunTarget } from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KINDS,
  type ChatMessageRewriteKind,
} from "@stll/api-contract/chat-thread-shares";
import { DESKTOP_RUNNER_APPROVAL_MODES } from "@stll/api-contract/desktop-runner-stored";
import { MEMORY_KINDS } from "@stll/api-contract/memory-remember";

import { chatContentJsonb } from "@/api/db/columns";
import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";
import {
  CHAT_TURN_CANCELLATION_REASONS,
  CHAT_TURN_FAILURE_CODES,
  CHAT_TURN_INTERACTION_TYPES,
  CHAT_TURN_INTERRUPTION_REASONS,
} from "@/api/handlers/chat/chat-turn-state";
import type { StoredArtefactProvenance } from "@/api/lib/chat/artefact-provenance";
import type { ChatRunReferenceState } from "@/api/lib/chat/run-log-reference-state";
import {
  CHAT_THREAD_NAME_KIND,
  CHAT_THREAD_NAME_KINDS,
  type ChatThreadNameKind,
} from "@/api/lib/chat/thread-name-kinds";
import {
  CHAT_TURN_STATUSES,
  CHAT_TURN_TIMING_DISPOSITION,
} from "@/api/lib/chat/turn-status";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  aiMemoryPolicies,
  CHAT_COMPACTION_MEMORY_ELIGIBILITIES,
  chatCommandReceiptPolicies,
  chatKeptQueuedMessagePolicies,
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
  chatThreadSearchDocumentPolicies,
  chatTurnPolicies,
  fileChatThreadPolicies,
  isNotNull,
  jsonb,
  organization,
  orgPolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  templateChatThreadPolicies,
  timestamptz,
  tsvector,
  user,
  xid8,
} from "./common";
import type {
  AnyPgColumn,
  ChatCompactionMemoryEligibility,
  ChatCompactionSummary,
  ChatMessageRole,
  ChatTitleSource,
  PersistedChatMessageContent,
  SafeId,
} from "./common";
import { workspaces } from "./contacts";
import { entities, fields } from "./entities";
import { templates } from "./templates";

const REASONING_EFFORT_SQL_VALUES = REASONING_EFFORTS.map((effort) =>
  sql.raw(`'${effort}'`),
);

const CHAT_COMPACTION_MEMORY_ELIGIBILITY_SQL_VALUES =
  CHAT_COMPACTION_MEMORY_ELIGIBILITIES.map((eligibility) =>
    sql.raw(`'${eligibility}'`),
  );

const CHAT_TURN_STATUS_SQL_VALUES = CHAT_TURN_STATUSES.map((status) =>
  sql.raw(`'${status}'`),
);

const CHAT_TURN_TIMING_ACTIVE_SQL_VALUES = CHAT_TURN_STATUSES.filter(
  (status) => CHAT_TURN_TIMING_DISPOSITION[status] !== "finished",
).map((status) => sql`${status}`);

type ChatTurnStateColumns = Record<
  | "assistantMessageId"
  | "cancellationReason"
  | "executionId"
  | "failureCode"
  | "failureRetryable"
  | "interactionToolCallId"
  | "interactionType"
  | "interruptionReason"
  | "leaseExpiresAt"
  | "settledAt"
  | "status",
  AnyPgColumn
>;

/**
 * The columns each chat turn status carries (`chat_turns_state_payload_check`):
 * a status not listed is refused.
 */
const chatTurnStatePayload = (table: ChatTurnStateColumns) =>
  sql`CASE ${table.status}
      WHEN 'accepted' THEN
        ${table.leaseExpiresAt} IS NOT NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NULL
      WHEN 'running' THEN
        ${table.leaseExpiresAt} IS NOT NULL AND
        ${table.executionId} IS NOT NULL AND
        ${table.assistantMessageId} IS NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NULL
      WHEN 'awaiting-user' THEN
        ${table.leaseExpiresAt} IS NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NOT NULL AND
        ${table.interactionType} IS NOT NULL AND
        ${table.interactionToolCallId} IS NOT NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NULL
      WHEN 'handed-over' THEN
        ${table.leaseExpiresAt} IS NOT NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NOT NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NULL
      WHEN 'completed' THEN
        ${table.leaseExpiresAt} IS NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NOT NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NOT NULL
      WHEN 'failed' THEN
        ${table.leaseExpiresAt} IS NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NOT NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NOT NULL AND
        ${table.failureRetryable} IS NOT NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NOT NULL
      WHEN 'cancelled' THEN
        ${table.leaseExpiresAt} IS NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NOT NULL AND
        ${table.interruptionReason} IS NULL AND
        ${table.settledAt} IS NOT NULL
      WHEN 'interrupted' THEN
        ${table.leaseExpiresAt} IS NULL AND
        ${table.executionId} IS NULL AND
        ${table.assistantMessageId} IS NULL AND
        ${table.interactionType} IS NULL AND
        ${table.interactionToolCallId} IS NULL AND
        ${table.failureCode} IS NULL AND
        ${table.failureRetryable} IS NULL AND
        ${table.cancellationReason} IS NULL AND
        ${table.interruptionReason} IS NOT NULL AND
        ${table.settledAt} IS NOT NULL
      ELSE false
    END`;

const CHAT_THREAD_NAME_KIND_SQL_VALUES = CHAT_THREAD_NAME_KINDS.map((kind) =>
  sql.raw(`'${kind}'`),
);

const CHAT_TURN_INTERACTION_TYPE_SQL_VALUES = CHAT_TURN_INTERACTION_TYPES.map(
  (interactionType) => sql.raw(`'${interactionType}'`),
);

const CHAT_TURN_FAILURE_CODE_SQL_VALUES = CHAT_TURN_FAILURE_CODES.map((code) =>
  sql.raw(`'${code}'`),
);

const CHAT_TURN_CANCELLATION_REASON_SQL_VALUES =
  CHAT_TURN_CANCELLATION_REASONS.map((reason) => sql.raw(`'${reason}'`));

const CHAT_TURN_INTERRUPTION_REASON_SQL_VALUES =
  CHAT_TURN_INTERRUPTION_REASONS.map((reason) => sql.raw(`'${reason}'`));

/** Width of `chat_threads.title`; anything deriving a title must fit it. */
export const CHAT_THREAD_TITLE_MAX_LENGTH = 255;

export const chatThreads = p.pgTable(
  "chat_threads",
  {
    id: pUuid<"chatThread">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "restrict",
      },
    ),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Skill selected when the thread starts; null means an ordinary chat. */
    activeSkill:
      jsonb("active_skill").$type<
        NonNullable<ChatSendRequest["activeSkill"]>
      >(),
    title: p.varchar({ length: CHAT_THREAD_TITLE_MAX_LENGTH }).notNull(),
    /** Per-value generated or authored origin; null and missing slots are legacy. */
    generationProvenance: jsonb(
      "generation_provenance",
    ).$type<StoredArtefactProvenance>(),
    // Provenance of `title`; gates whether background AI titling may replace it.
    // See ChatTitleSource in ./common. New threads start "default"; a rename
    // stamps "user"; the generator only replaces "default" and stamps "ai".
    // Length fits the longest value ("default").
    titleSource: p
      .varchar("title_source", { length: 7 })
      .$type<ChatTitleSource>()
      .notNull()
      .default("default"),
    /**
     * A successful mutation adopts a newly created thread, preventing the
     * creating request's disconnect compensation from deleting changed state.
     * Explicit token writes (creation and compare-and-set claim) take priority.
     */
    rollbackToken: p.text("rollback_token").$onUpdate(() => sql`null`),
    /**
     * Matters the chat draws context from. Empty array (the
     * default) means "no specific matters pinned" — the AI
     * discovers matters lazily via the readonly stella API.
     * Non-empty narrows tool authorization so requested matterRefs
     * must be a subset of this set. Distinct from `workspaceId`,
     * which is the matter the chat itself lives under (or null
     * for global threads).
     */
    contextMatterIds: safeWorkspaceId("context_matter_ids")
      .array()
      .notNull()
      .default([]),
    /**
     * Workspaces whose content (citations, document excerpts) is
     * embedded in this thread. Empty means "no workspace data
     * embedded" (true global chat). Any non-empty value gates RLS
     * reads: the user's session workspace IDs must be a superset.
     * Used by search-summary chats so the stored summary cannot
     * outlive the user's access to a contributing matter.
     */
    dataWorkspaceIds: safeWorkspaceId("data_workspace_ids")
      .array()
      .notNull()
      .default([]),
    /**
     * Per-thread opt-in for the chat web-search tools. Combined with
     * the FEATURE_WEB_SEARCH deploy gate and the org's
     * disabled-native-tools list, all three must hold for web_search /
     * fetch_url to be exposed to the model on a turn. Defaults to
     * false so existing threads see no behaviour change after this
     * column lands.
     */
    webSearchEnabled: p.boolean("web_search_enabled").notNull().default(false),
    /**
     * Per-thread chat-role model override, encoded as
     * `"<provider>::<modelId>"` (same encoding as the org AI config's
     * dev model selector). Null means "use the org's chat-role
     * default." The value is validated against the org's configured
     * providers and the model catalog at write time, and re-validated
     * at send time so a provider key removal or a catalog bump that
     * drops the model falls back to the org default instead of
     * failing the send.
     */
    chatModel: p.text("chat_model"),
    /**
     * Explicit effort for a manual `chatModel` selection. Null keeps Stella's
     * adapter default and is always required while `chatModel` is null (Auto).
     * The database migration adds the matching value/pair CHECK.
     */
    chatReasoningEffort: p.text("chat_reasoning_effort", {
      enum: REASONING_EFFORTS,
    }),
    /**
     * Superseded by `chat_local_run_target` and no longer read or written;
     * dropped in a later release, once no running API task selects it.
     */
    chatRunTarget: p.varchar("chat_run_target", { length: 256 }),
    /**
     * Where the thread's turns run: the coding-agent harness on the member's
     * computer, its model and permission mode, shaped and read back by the
     * contract's `chatLocalRunTargetSchema`. Null keeps stella's own models.
     */
    chatLocalRunTarget: jsonb(
      "chat_local_run_target",
    ).$type<ChatLocalRunTarget>(),
    /**
     * The permission level of the thread's turns on stella's own models
     * (`ChatCloudRunTarget.approvals`): what chat may do in the member's
     * browser without asking. Null, with no local target, is a thread whose
     * member chose no place: its turns run on stella's models at Ask.
     */
    chatCloudApprovals: p.text("chat_cloud_approvals", {
      enum: DESKTOP_RUNNER_APPROVAL_MODES,
    }),
    /**
     * Cached "where you left off" recap, shown as subtle grey text
     * below the last message when the user reopens this thread after
     * a gap (see RECAP_STALENESS_THRESHOLD_MS). Derived from the
     * transcript and regenerated lazily when `recapMessageId` no
     * longer matches the latest message or `recapPromptVersion`
     * changes; all four columns stay null until the first stale
     * revisit generates one. `recapMessageId` is a plain cache token
     * (equality-compared only, no FK) so message truncation simply
     * invalidates the cache rather than dangling a reference.
     */
    recapText: p.text("recap_text"),
    recapMessageId: safeUuid<"chatMessage">("recap_message_id"),
    recapPromptVersion: p.smallint("recap_prompt_version"),
    recapGeneratedAt: timestamptz("recap_generated_at"),
    usedAnonymization: p.boolean("used_anonymization").notNull().default(false),
    /**
     * Provenance of a thread created by forking another one at a chosen
     * message. `forkedFromMessageId` is the "this thread is a fork"
     * discriminator and deliberately carries no foreign key: edit and replay
     * truncation delete messages, and provenance must neither dangle-block
     * that delete nor vanish with it (same reasoning as `recapMessageId`).
     * `parentThreadId` goes null when the source thread is deleted, so a null
     * parent beside a non-null boundary message reads as "forked from a thread
     * that no longer exists".
     */
    parentThreadId: safeUuid<"chatThread">("parent_thread_id").references(
      (): AnyPgColumn => chatThreads.id,
      { onDelete: "set null" },
    ),
    forkedFromMessageId: safeUuid<"chatMessage">("forked_from_message_id"),
    /**
     * The case-law decision this chat is about: the reader's decision chat
     * sends it with its first message, and the thread keeps it so history can
     * show the decision beside the chat. Written once, when the thread is
     * created, because a decision's chat is one conversation per decision.
     * No foreign key: decisions live in the public corpus, which is gated and
     * re-ingested on its own schedule, and the history read already drops a
     * decision the public gate no longer serves.
     */
    subjectDecisionId: safeUuid<"caseLawDecision">("subject_decision_id"),
    /**
     * Durable queue address for incremental thread compaction. Null means no
     * compaction work is pending. A send whose history window crosses the
     * compaction trigger stamps `now()`; the compactor claims a due thread by
     * overwriting this with its lease expiry and settles it with a
     * compare-and-set on that token, so a send that wakes the thread while a
     * run is in flight is never erased.
     */
    compactionScheduledAt: timestamptz("compaction_scheduled_at"),
    /**
     * When the compactor last attempted this thread. Failed attempts stay
     * eligible but rotate behind untouched work, so one permanently failing
     * thread cannot monopolize a batch.
     */
    compactionAttemptedAt: timestamptz("compaction_attempted_at"),
    /**
     * Consecutive failed compaction attempts, reset by any run that makes
     * progress. Drives the capped exponential backoff the failed settlement
     * writes into `compactionScheduledAt`, so a thread that cannot be compacted
     * at all stops costing a claim slot and a provider call every tick.
     */
    compactionAttempts: p.integer("compaction_attempts").notNull().default(0),
    /**
     * Bumped whenever an edit, replay, or delete invalidates the checkpoint
     * chain. The compactor reads it with the delta and compares it again under
     * the thread lock, so a message change that commits mid-run is detected
     * before the summary is written.
     *
     * Needed because the compactor's other guard compares active checkpoint
     * ids, which is vacuous on a thread that has none: invalidation marks no
     * row stale, both sides read null, and a summary built from superseded
     * content would be accepted and its cursor advanced past the corrected row.
     */
    compactionEpoch: p.integer("compaction_epoch").notNull().default(0),
    /**
     * When the thread's reader last had it open. The chat reads unread while
     * its latest answer settled after this instant; null means the reader
     * marked it unread, so it reads unread until they open it again. New and
     * pre-existing threads start at their insert (or the column's addition),
     * so no answer older than that turns unread. Writes leave `updated_at`
     * alone: reading a chat does not reorder the history.
     */
    lastReadAt: timestamptz("last_read_at").defaultNow(),
    /** When the reader pinned the chat to the top of their list; null when it is not pinned. */
    pinnedAt: timestamptz("pinned_at"),
    /**
     * The largest `chat_turns.ordinal` the thread has given out; null until
     * it gives out its first. Written only by the insert trigger on
     * `chat_turns` and the `chat-turn-ordinals` repair, never by a handler
     * (`no-chat-turn-ordinal-write`).
     */
    lastTurnOrdinal: p.integer("last_turn_ordinal"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // The reader's pinned chats, newest activity first, without walking the
    // rest of their history. Built online (indexes-chat-threads-org-user-pinned-idx).
    p
      .index("chat_threads_org_user_pinned_idx")
      .on(table.organizationId, table.userId, table.updatedAt, table.id)
      .where(isNotNull(table.pinnedAt)),
    // RESTRICT mirrors the single-column workspace reference: a global thread
    // (workspace_id NULL) is exempt under MATCH SIMPLE, and matter deletion
    // removes threads explicitly before it removes the workspace.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_threads_workspace_organization_fk",
      })
      .onDelete("restrict"),
    p
      .index("chat_threads_workspace_user_idx")
      .on(table.workspaceId, table.userId),
    p
      .index("chat_threads_organization_user_idx")
      .on(table.organizationId, table.userId),
    p
      .index("chat_threads_org_user_updated_id_idx")
      .on(table.organizationId, table.userId, table.updatedAt, table.id),
    p
      .index("chat_threads_context_matter_ids_idx")
      .using("gin", table.contextMatterIds),
    p
      .index("chat_threads_data_workspace_ids_idx")
      .using("gin", table.dataWorkspaceIds),
    p.index("chat_threads_user_updated_idx").on(table.userId, table.updatedAt),
    // Serves the parent self-reference's ON DELETE SET NULL scan: without it
    // every thread delete reads all of chat_threads. Partial because only a
    // fork carries a parent.
    p
      .index("chat_threads_parent_thread_idx")
      .on(table.parentThreadId)
      .where(isNotNull(table.parentThreadId)),
    // Serves the compactor's claim seek: due threads oldest-first, with
    // never-attempted work ahead of previously failed work.
    p
      .index("chat_threads_compaction_due_idx")
      .on(
        table.compactionScheduledAt,
        sql`${table.compactionAttemptedAt} ASC NULLS FIRST`,
        table.id,
      )
      .where(sql`${table.compactionScheduledAt} IS NOT NULL`),
    p.check(
      "chat_threads_generation_provenance_valid",
      sql`${table.generationProvenance} IS NULL OR ${table.generationProvenance} = 'null'::jsonb OR coalesce(
  jsonb_typeof(${table.generationProvenance}) = 'object'
  AND ${table.generationProvenance} - ARRAY['version', 'slots']::text[] = '{}'::jsonb
  AND ${table.generationProvenance}->'version' = '1'::jsonb
  AND jsonb_typeof(${table.generationProvenance}->'slots') = 'object'
  AND NOT jsonb_path_exists(${table.generationProvenance}, '$.slots.keyvalue() ? (@.key == "")')
  AND NOT jsonb_path_exists(${table.generationProvenance}, 'strict $.slots.* ? (@.type() != "object")', '{}'::jsonb, true)
  AND NOT jsonb_path_exists(${table.generationProvenance}, '$.slots.* ? (@.type() != "object" || !exists(@.type) || @.type.type() != "string" || (@.type != "authored" && @.type != "generated"))')
  AND NOT jsonb_path_exists(${table.generationProvenance}, '$.slots.* ? (@.type == "authored").keyvalue() ? (@.key != "type")')
  AND NOT jsonb_path_exists(${table.generationProvenance}, '$.slots.* ? (@.type == "generated").keyvalue() ? (@.key != "type" && @.key != "generator" && @.key != "decisionIds" && @.key != "coverage")')
  AND NOT jsonb_path_exists(${table.generationProvenance}, '$.slots.* ? (@.type == "generated" && (!exists(@.generator) || @.generator.type() != "string" || @.generator == "" || !exists(@.decisionIds) || @.decisionIds.type() != "array" || @.decisionIds.size() > 1024 || !exists(@.coverage) || @.coverage.type() != "string" || (@.coverage != "complete" && @.coverage != "legacy-input")))')
  AND NOT jsonb_path_exists(${table.generationProvenance}, 'strict $.slots.* ? (@.type == "generated").decisionIds[*] ? (@.type() != "string" || !(@ like_regex "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))', '{}'::jsonb, true),
  false)`,
    ),
    p.check(
      "chat_threads_chat_cloud_approvals_check",
      sql`${table.chatCloudApprovals} IS NULL OR ${table.chatCloudApprovals} IN (${sql.join(
        DESKTOP_RUNNER_APPROVAL_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "chat_threads_reasoning_effort_selection_check",
      sql`${table.chatReasoningEffort} IS NULL OR (${table.chatModel} IS NOT NULL AND ${table.chatReasoningEffort} IN (${sql.join(REASONING_EFFORT_SQL_VALUES, sql`, `)}))`,
    ),
    ...chatThreadPolicies(),
  ],
);

export const chatMessages = p.pgTable(
  "chat_messages",
  {
    id: pUuid<"chatMessage">().primaryKey(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, {
        onDelete: "cascade",
      }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "restrict",
      },
    ),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: p.varchar({ length: 16 }).notNull().$type<ChatMessageRole>(),
    content: chatContentJsonb().notNull().$type<PersistedChatMessageContent>(),
    /** Number of accepted edits; zero denotes the original answer. */
    revision: p.integer().notNull().default(0),
    // Captured when content is written. Compactions spanning an opted-out
    // message remain permanently ineligible for later memory extraction,
    // even if the deployment feature is enabled again before compaction.
    memoryExtractionEligible: p
      .boolean("memory_extraction_eligible")
      .notNull()
      // Fail closed for any future writer that does not make an explicit
      // eligibility decision. Existing rows are backfilled as eligible by the
      // migration because they predate the deployment opt-out boundary.
      .default(false),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("chat_messages_created_at_brin_idx").using("brin", table.createdAt),
    p
      .index("chat_messages_thread_created_idx")
      .on(table.threadId, table.createdAt),
    p
      .index("chat_messages_user_workspace_created_idx")
      .on(table.userId, table.workspaceId, table.createdAt),
    // Prepared online for a later additive composite FK that will make the
    // message/turn same-thread link declarative without locking chat history.
    p.uniqueIndex("chat_messages_id_thread_uidx").on(table.id, table.threadId),
    p.check("chat_messages_revision_nonnegative", sql`${table.revision} >= 0`),
    p.check(
      "chat_messages_content_v3_check",
      sql`(${table.content} -> 'version') IS NOT DISTINCT FROM '3'::jsonb`,
    ),
    p
      .index("chat_messages_content_v3_pending_idx")
      .on(table.id)
      .where(sql`(${table.content} -> 'version') IS DISTINCT FROM '3'::jsonb`),
    ...chatMessagePolicies(),
  ],
);

const CHAT_CONTENT_V3_BACKFILL_SOURCES = ["message", "revision"] as const;
export const CHAT_CONTENT_V3_BACKFILL_OUTCOMES = [
  "converted",
  "skipped",
  "failed",
  "deleted-concurrently",
] as const;
const CHAT_CONTENT_V3_BACKFILL_SOURCE_SQL_VALUES =
  CHAT_CONTENT_V3_BACKFILL_SOURCES.map((source) => sql.raw(`'${source}'`));
const CHAT_CONTENT_V3_BACKFILL_OUTCOME_SQL_VALUES =
  CHAT_CONTENT_V3_BACKFILL_OUTCOMES.map((outcome) => sql.raw(`'${outcome}'`));

/** Owner-only repair receipts retain identifiers and fixed reasons after deletion, never chat content. */
export const chatContentV3BackfillReceipts = p.pgTable.withRLS(
  "chat_content_v3_backfill_receipts",
  {
    source: p.text({ enum: CHAT_CONTENT_V3_BACKFILL_SOURCES }).notNull(),
    rowId: p.uuid("row_id").notNull(),
    messageId: safeUuid<"chatMessage">("message_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    /** Null means the stored value has no recognizable integer version. */
    fromVersion: p.integer("from_version"),
    outcome: p.text({ enum: CHAT_CONTENT_V3_BACKFILL_OUTCOMES }).notNull(),
    reason: p.text().notNull(),
    recordedAt: timestamptz("recorded_at").defaultNow().notNull(),
  },
  (table) => [
    p.primaryKey({ columns: [table.source, table.rowId] }),
    p
      .foreignKey({
        name: "chat_content_v3_receipts_org_fk",
        columns: [table.organizationId],
        foreignColumns: [organization.id],
      })
      .onDelete("cascade"),
    p.index("chat_content_v3_receipts_org_idx").on(table.organizationId),
    p
      .index("chat_content_v3_backfill_receipts_message_idx")
      .on(table.messageId),
    p.check(
      "chat_content_v3_backfill_receipts_source_check",
      sql`${table.source} IN (${sql.join(CHAT_CONTENT_V3_BACKFILL_SOURCE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_content_v3_backfill_receipts_outcome_check",
      sql`${table.outcome} IN (${sql.join(CHAT_CONTENT_V3_BACKFILL_OUTCOME_SQL_VALUES, sql`, `)})`,
    ),
    // RLS is forced in the migration; only the owning role passes this policy.
    p.pgPolicy("chat_content_v3_backfill_receipts_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_content_v3_backfill_receipts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_content_v3_backfill_receipts'::regclass)`,
    }),
  ],
);

/**
 * What a message of a shared thread became in a rewrite: `replaced`, the
 * edited or regenerated message as it stood before; `removed`, a message
 * after it that the rewrite took out of the thread.
 */
export const CHAT_MESSAGE_REWRITE_FATE = {
  replaced: "replaced",
  removed: "removed",
} as const;

const CHAT_MESSAGE_REWRITE_FATES = [
  CHAT_MESSAGE_REWRITE_FATE.replaced,
  CHAT_MESSAGE_REWRITE_FATE.removed,
] as const;

type ChatMessageRewriteFate = (typeof CHAT_MESSAGE_REWRITE_FATES)[number];

/**
 * Who a kept message is for: `thread`, whoever reads the thread, as its edit
 * history; `legal_hold`, the hold that retained the chat when its history was
 * rewritten. No reader of the thread is shown the second, so a chat shared
 * later does not show what its owner replaced before.
 */
export const CHAT_MESSAGE_REWRITE_KEPT_FOR = {
  thread: "thread",
  legalHold: "legal_hold",
} as const;

const CHAT_MESSAGE_REWRITE_KEPT_FORS = [
  CHAT_MESSAGE_REWRITE_KEPT_FOR.thread,
  CHAT_MESSAGE_REWRITE_KEPT_FOR.legalHold,
] as const;

export type ChatMessageRewriteKeptFor =
  (typeof CHAT_MESSAGE_REWRITE_KEPT_FORS)[number];

/**
 * The messages a rewrite (an edit or a regeneration) replaced or removed in a
 * shared thread, or in one an active legal hold retains, kept as they stood,
 * one row each and grouped by `rewriteId`, so nothing anyone wrote or was
 * answered is lost. The editor is the person whose send made the rewrite,
 * written by the server. Rows are inserted and read, never changed; they go
 * with their thread. A thread keeps its edit history from its first shared
 * rewrite on.
 */
export const chatMessageRewrites = p.pgTable(
  "chat_message_rewrites",
  {
    id: pUuid<"chatMessageRewrite">().primaryKey(),
    rewriteId: safeUuid<"chatMessageRewrite">("rewrite_id").notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** The message's own id; it may no longer be in the thread. */
    messageId: safeUuid<"chatMessage">("message_id").notNull(),
    fate: p.varchar({ length: 16 }).$type<ChatMessageRewriteFate>().notNull(),
    kind: p.varchar({ length: 16 }).$type<ChatMessageRewriteKind>().notNull(),
    keptFor: p
      .varchar("kept_for", { length: 16 })
      .$type<ChatMessageRewriteKeptFor>()
      .notNull()
      .default(CHAT_MESSAGE_REWRITE_KEPT_FOR.thread),
    role: p.varchar({ length: 16 }).$type<ChatMessageRole>().notNull(),
    /** Who wrote the message (for an answer, who asked for it). */
    authorUserId: p
      .text("author_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    /** Who sent the rewrite. */
    editorUserId: p
      .text("editor_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    content: chatContentJsonb().notNull().$type<PersistedChatMessageContent>(),
    messageCreatedAt: timestamptz("message_created_at").notNull(),
    /**
     * When the rewrite was kept: the start of the statement that kept it,
     * taken under the thread lock, so rewrites order as they were made.
     */
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`statement_timestamp()`),
    /**
     * The transaction that kept the row: a writer deletes a message their
     * rewrite kept only in that same transaction (`chat_message_delete`).
     */
    keptInTransaction: xid8("kept_in_transaction")
      .notNull()
      .default(sql`pg_current_xact_id()`),
  },
  (table) => [
    p
      .index("chat_message_rewrites_thread_message_idx")
      .on(table.threadId, table.messageId, table.createdAt),
    p.index("chat_message_rewrites_rewrite_idx").on(table.rewriteId),
    p.index("chat_message_rewrites_author_idx").on(table.authorUserId),
    p.index("chat_message_rewrites_editor_idx").on(table.editorUserId),
    p.check(
      "chat_message_rewrites_fate_check",
      sql`${table.fate} IN (${sql.join(
        CHAT_MESSAGE_REWRITE_FATES.map((fate) => sql.raw(`'${fate}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "chat_message_rewrites_kind_check",
      sql`${table.kind} IN (${sql.join(
        CHAT_MESSAGE_REWRITE_KINDS.map((kind) => sql.raw(`'${kind}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "chat_message_rewrites_kept_for_check",
      sql`${table.keptFor} IN (${sql.join(
        CHAT_MESSAGE_REWRITE_KEPT_FORS.map((keptFor) =>
          sql.raw(`'${keptFor}'`),
        ),
        sql`, `,
      )})`,
    ),
    ...chatMessageRewritePolicies(),
  ],
);

/** Immutable snapshots of the content replaced by each accepted edit. */
export const chatMessageRevisions = p.pgTable(
  "chat_message_revisions",
  {
    id: pUuid<"chatMessageRevision">().primaryKey(),
    messageId: safeUuid<"chatMessage">("message_id").notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "restrict",
      },
    ),
    /** Revision of the replaced content; revision zero is the original. */
    revision: p.integer().notNull(),
    content: chatContentJsonb().notNull().$type<PersistedChatMessageContent>(),
    edit: jsonb().notNull().$type<ChatMessageRevisionEdit>(),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "chat_message_revisions_message_thread_fk",
        columns: [table.messageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("chat_message_revisions_message_revision_uidx")
      .on(table.messageId, table.revision),
    p
      .index("chat_message_revisions_workspace_thread_idx")
      .on(table.workspaceId, table.threadId),
    p.index("chat_message_revisions_thread_idx").on(table.threadId),
    p.index("chat_message_revisions_created_by_idx").on(table.createdBy),
    p
      .index("chat_message_revisions_content_v3_pending_idx")
      .on(table.id)
      .where(sql`(${table.content} -> 'version') IS DISTINCT FROM '3'::jsonb`),
    p.check(
      "chat_message_revisions_revision_nonnegative",
      sql`${table.revision} >= 0`,
    ),
    p.check(
      "chat_message_revisions_content_v3_check",
      sql`(${table.content} -> 'version') IS NOT DISTINCT FROM '3'::jsonb`,
    ),
    ...chatMessageRevisionPolicies(),
  ],
);

/**
 * Durable ownership and settlement for one assistant turn. Message content
 * remains in chat_messages; every terminal success or failure owns the
 * assistant message that reload hydration renders.
 */
export const chatTurns = p.pgTable(
  "chat_turns",
  {
    id: pUuid<"chatTurn">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "restrict",
      },
    ),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    userMessageId: safeUuid<"chatMessage">("user_message_id").notNull(),
    assistantMessageId: safeUuid<"chatMessage">("assistant_message_id"),
    timingMessageId: safeUuid<"chatMessage">("timing_message_id"),
    activeDurationMs: p.bigint("active_duration_ms", { mode: "number" }),
    activeStartedAt: timestamptz("active_started_at"),
    status: p.text({ enum: CHAT_TURN_STATUSES }).notNull().default("accepted"),
    executionId: p.uuid("execution_id"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    interactionType: p.text("interaction_type", {
      enum: CHAT_TURN_INTERACTION_TYPES,
    }),
    interactionToolCallId: p.text("interaction_tool_call_id"),
    failureCode: p.text("failure_code", { enum: CHAT_TURN_FAILURE_CODES }),
    failureRetryable: p.boolean("failure_retryable"),
    cancellationReason: p.text("cancellation_reason", {
      enum: CHAT_TURN_CANCELLATION_REASONS,
    }),
    interruptionReason: p.text("interruption_reason", {
      enum: CHAT_TURN_INTERRUPTION_REASONS,
    }),
    settledAt: timestamptz("settled_at"),
    /** The first stop request; the execution owner settles on it. */
    cancelRequestedAt: timestamptz("cancel_requested_at"),
    /**
     * The client-minted id of the turn's latest run, bound when the run
     * starts and kept once the turn settles. Unique in the organization.
     */
    runId: p.text("run_id"),
    /**
     * The turn's position in its thread by acceptance: unique in the thread,
     * larger for a later turn, never given out twice. The database assigns it
     * as the row is inserted (`assign_chat_turn_ordinal`), under the thread's
     * lock. Application code never supplies one
     * (`no-chat-turn-ordinal-write`); a row copied with its number, as a
     * restore does, keeps it. Read turn order through
     * `lib/chat/turn-order.ts`.
     */
    ordinal: p
      .integer("ordinal")
      .notNull()
      // The insert trigger assigns it; an insert leaves the column out.
      .$defaultFn(() => sql`DEFAULT`),
    /**
     * The permission level the turn was placed at, or a lower one an answer
     * resumed it at: what a page holds its steps to, whatever its thread
     * stores since. Null on a turn stored before the column.
     */
    placedApprovals: p.text("placed_approvals", {
      enum: DESKTOP_RUNNER_APPROVAL_MODES,
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .foreignKey({
        name: "chat_turns_user_message_thread_fk",
        columns: [table.userMessageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "chat_turns_assistant_message_thread_fk",
        columns: [table.assistantMessageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "chat_turns_timing_message_thread_fk",
        columns: [table.timingMessageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("cascade"),
    p
      .index("chat_turns_org_timing_message_idx")
      .on(table.organizationId, table.timingMessageId),
    // RESTRICT mirrors the single-column workspace reference; a global turn
    // (workspace_id NULL) is exempt under MATCH SIMPLE.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_turns_workspace_organization_fk",
      })
      .onDelete("restrict"),
    p.check(
      "chat_turns_status_values_check",
      sql`${table.status} IN (${sql.join(CHAT_TURN_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_turns_interaction_values_check",
      sql`${table.interactionType} IS NULL OR ${table.interactionType} IN (${sql.join(CHAT_TURN_INTERACTION_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_turns_failure_code_values_check",
      sql`${table.failureCode} IS NULL OR ${table.failureCode} IN (${sql.join(CHAT_TURN_FAILURE_CODE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_turns_cancellation_reason_values_check",
      sql`${table.cancellationReason} IS NULL OR ${table.cancellationReason} IN (${sql.join(CHAT_TURN_CANCELLATION_REASON_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_turns_interruption_reason_values_check",
      sql`${table.interruptionReason} IS NULL OR ${table.interruptionReason} IN (${sql.join(CHAT_TURN_INTERRUPTION_REASON_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_turns_placed_approvals_check",
      sql`${table.placedApprovals} IS NULL OR ${table.placedApprovals} IN (${sql.join(
        DESKTOP_RUNNER_APPROVAL_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check("chat_turns_state_payload_check", chatTurnStatePayload(table)),
    p.check(
      "chat_turns_lease_after_created_check",
      sql`${table.leaseExpiresAt} IS NULL OR ${table.leaseExpiresAt} > ${table.createdAt}`,
    ),
    p.check(
      "chat_turns_settled_after_created_check",
      sql`${table.settledAt} IS NULL OR ${table.settledAt} >= ${table.createdAt}`,
    ),
    p.index("chat_turns_thread_id_idx").on(table.threadId),
    // A thread's turns by position, newest first on a backward scan.
    // Built online (indexes-chat-turns-thread-ordinal-uidx).
    p
      .uniqueIndex("chat_turns_thread_ordinal_uidx")
      .on(table.threadId, table.ordinal.asc().nullsFirst()),
    // Superseded by chat_turns_active_thread_v2_uidx, which also covers
    // `handed-over`; dropped once that one is valid everywhere.
    p
      .uniqueIndex("chat_turns_active_thread_uidx")
      .on(table.threadId)
      .where(sql`${table.status} IN ('accepted', 'running', 'awaiting-user')`),
    // A thread holds at most one unsettled turn. Built online
    // (indexes-chat-turns-handed-over-indexes).
    p
      .uniqueIndex("chat_turns_active_thread_v2_uidx")
      .on(table.threadId)
      .where(
        sql`${table.status} IN ('accepted', 'running', 'awaiting-user', 'handed-over')`,
      ),
    p
      .index("chat_turns_org_user_thread_created_idx")
      .on(
        table.organizationId,
        table.userId,
        table.threadId,
        table.createdAt,
        table.id,
      ),
    // Superseded by chat_turns_org_user_active_v2_idx; dropped once that one
    // is valid everywhere. Built online (indexes-chat-turns-org-user-active-idx).
    p
      .index("chat_turns_org_user_active_idx")
      .on(table.organizationId, table.userId)
      .where(sql`${table.status} IN ('accepted', 'running', 'awaiting-user')`),
    // A member's unfinished runs, without walking their settled history.
    // Built online (indexes-chat-turns-handed-over-indexes).
    p
      .index("chat_turns_org_user_active_v2_idx")
      .on(table.organizationId, table.userId)
      .where(
        sql`${table.status} IN ('accepted', 'running', 'awaiting-user', 'handed-over')`,
      ),
    p
      .index("chat_turns_org_user_message_created_idx")
      .on(table.organizationId, table.userMessageId, table.createdAt, table.id),
    p
      .uniqueIndex("chat_turns_org_run_id_uidx")
      .on(table.organizationId, table.runId)
      .where(sql`${table.runId} IS NOT NULL`),
    // Superseded by chat_turns_org_active_lease_v2_idx; dropped once that one
    // is valid everywhere.
    p
      .index("chat_turns_org_active_lease_idx")
      .on(table.organizationId, table.status, table.leaseExpiresAt, table.id)
      .where(sql`${table.status} IN ('accepted', 'running')`),
    // Built online (indexes-chat-turns-handed-over-indexes).
    p
      .index("chat_turns_org_active_lease_v2_idx")
      .on(table.organizationId, table.status, table.leaseExpiresAt, table.id)
      .where(
        sql`${table.status} IN (${sql.join(CHAT_TURN_TIMING_ACTIVE_SQL_VALUES, sql`, `)})`,
      ),
    ...chatTurnPolicies(),
  ],
);

const QUEUED_MESSAGE_FILES_ON_REMOVE_SQL_VALUES =
  QUEUED_MESSAGE_FILES_ON_REMOVE_VALUES.map((value) => sql.raw(`'${value}'`));
const CHAT_QUEUE_HOLD_REASON_SQL_VALUES = CHAT_QUEUE_HOLD_REASONS.map(
  (reason) => sql.raw(`'${reason}'`),
);

/**
 * A message a member queued in a thread, waiting to be sent. It is not part
 * of the conversation until the server sends it: sending deletes this row and
 * stores the message and its turn in one transaction, under `id`.
 */
export const chatQueuedMessages = p.pgTable(
  "chat_queued_messages",
  {
    /** The id the message is stored under once sent; minted by the client. */
    id: pUuid<"chatMessage">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "restrict" },
    ),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** Order in the thread's queue, 1..n, rewritten under the thread lock. */
    position: p.integer("position").notNull(),
    /** The send the member queued, without its thread and run (validated on read). */
    request: jsonb("request").notNull(),
    /** Raised by every edit; a send and an edit name the revision they read. */
    revision: p.integer("revision").notNull().default(0),
    /**
     * The permission level the message was accepted at, or a lower one an edit
     * named: it never runs above it. Null on a message stored before the
     * column, which runs at Ask at most.
     */
    acceptedApprovals: p.text("accepted_approvals", {
      enum: DESKTOP_RUNNER_APPROVAL_MODES,
    }),
    /**
     * The chat files the enqueue stored for this message's inline files.
     * Removing the message deletes them; sending it leaves them to the
     * message that now holds them.
     */
    uploadedFileIds: safeUuid<"userFile">("uploaded_file_ids")
      .array()
      .notNull()
      .default([]),
    /**
     * The revision handed to a running turn as a steer, until the run says
     * whether it took it: taken, the message leaves the queue at that
     * revision; refused, the mark is cleared. Null when no steer is open.
     */
    steeredRevision: p.integer("steered_revision"),
    /**
     * When its wait for the sender's computer began, moved forward by the
     * time an interruption took. Null until it waits for one, and again after
     * the member's Resume or Send now.
     */
    computerWaitStartedAt: timestamptz("computer_wait_started_at"),
    /**
     * When that wait stopped without the message being sent; null while it
     * goes on. One that had lasted `CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS` by then
     * has expired.
     */
    computerWaitEndedAt: timestamptz("computer_wait_ended_at"),
    /** When a queue sweep last tried this thread's queue; the next sweep tries the oldest first. */
    sweptAt: timestamptz("swept_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_queued_messages_workspace_organization_fk",
      })
      .onDelete("restrict"),
    p.check("chat_queued_messages_position_check", sql`${table.position} >= 1`),
    p.check("chat_queued_messages_revision_check", sql`${table.revision} >= 0`),
    p.check(
      "chat_queued_messages_accepted_approvals_check",
      sql`${table.acceptedApprovals} IS NULL OR ${table.acceptedApprovals} IN (${sql.join(
        DESKTOP_RUNNER_APPROVAL_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "chat_queued_messages_computer_wait_check",
      sql`${table.computerWaitEndedAt} IS NULL OR (${table.computerWaitStartedAt} IS NOT NULL AND ${table.computerWaitEndedAt} >= ${table.computerWaitStartedAt})`,
    ),
    p
      .index("chat_queued_messages_org_user_thread_position_idx")
      .on(table.organizationId, table.userId, table.threadId, table.position),
    p.index("chat_queued_messages_thread_id_idx").on(table.threadId),
    // The owner connection (the queue's sender, the turn reaper) is held to
    // RLS too (FORCE), so it is admitted by name.
    p.pgPolicy("chat_queued_messages_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_queued_messages'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_queued_messages'::regclass)`,
    }),
    ...chatQueuedMessagePolicies(),
  ],
);

/**
 * A message that left a thread's queue without being sent while a legal hold
 * retained the chat: every column of its `chat_queued_messages` row as it was,
 * moved in the statement that took it out of the queue. It never waits again.
 * Deleted once no hold retains the chat (`deleteReleasedQueuedMessages`), or
 * with the chat, whose own keys and rules cover the person, organization and
 * matter named here.
 */
export const chatKeptQueuedMessages = p.pgTable(
  "chat_kept_queued_messages",
  {
    /** The row's own: a message id may be queued again and end again. */
    id: p
      .uuid()
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** The id it was queued under. */
    messageId: safeUuid<"chatMessage">("message_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id"),
    userId: p.text("user_id").notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    position: p.integer("position").notNull(),
    request: jsonb("request").notNull(),
    revision: p.integer("revision").notNull(),
    acceptedApprovals: p.text("accepted_approvals", {
      enum: DESKTOP_RUNNER_APPROVAL_MODES,
    }),
    uploadedFileIds: safeUuid<"userFile">("uploaded_file_ids")
      .array()
      .notNull(),
    steeredRevision: p.integer("steered_revision"),
    computerWaitStartedAt: timestamptz("computer_wait_started_at"),
    computerWaitEndedAt: timestamptz("computer_wait_ended_at"),
    sweptAt: timestamptz("swept_at"),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
    /** When it left the queue. */
    endedAt: timestamptz("ended_at").notNull(),
    /**
     * What becomes of its uploaded files once no hold retains the chat: they
     * go with the row, or whoever took the message back has them.
     */
    filesOnRemove: p
      .text("files_on_remove", {
        enum: QUEUED_MESSAGE_FILES_ON_REMOVE_VALUES,
      })
      .notNull(),
  },
  (table) => [
    p.check(
      "chat_kept_queued_messages_files_on_remove_check",
      sql`${table.filesOnRemove} IN (${sql.join(QUEUED_MESSAGE_FILES_ON_REMOVE_SQL_VALUES, sql`, `)})`,
    ),
    p
      .index("chat_kept_queued_messages_thread_message_idx")
      .on(table.threadId, table.messageId),
    // The owner connection (the cleanup, a member's removal) is held to RLS
    // too (FORCE), so it is admitted by name.
    p.pgPolicy("chat_kept_queued_messages_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_kept_queued_messages'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_kept_queued_messages'::regclass)`,
    }),
    ...chatKeptQueuedMessagePolicies(),
  ],
);

/**
 * Why a thread's queue waits although its turn ended. One row at most per
 * thread, and only while the thread has a queued message.
 */
export const chatQueueHolds = p.pgTable(
  "chat_queue_holds",
  {
    threadId: safeUuid<"chatThread">("thread_id")
      .primaryKey()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "restrict" },
    ),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    reason: p.text("reason", { enum: CHAT_QUEUE_HOLD_REASONS }).notNull(),
    /** The turn whose end held the queue (`turn-failed`, `turn-interrupted`). */
    turnId: safeUuid<"chatTurn">("turn_id").references(() => chatTurns.id, {
      onDelete: "set null",
    }),
    /** The queued message whose send was refused (`send-refused`). */
    queuedMessageId: safeUuid<"chatMessage">("queued_message_id"),
    /** Why that send was refused, as the send's error code. */
    refusalCode: p.text("refusal_code"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_queue_holds_workspace_organization_fk",
      })
      .onDelete("restrict"),
    p.check(
      "chat_queue_holds_reason_values_check",
      sql`${table.reason} IN (${sql.join(CHAT_QUEUE_HOLD_REASON_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_queue_holds_reason_payload_check",
      sql`CASE ${table.reason}
        WHEN 'send-refused' THEN
          ${table.queuedMessageId} IS NOT NULL AND ${table.refusalCode} IS NOT NULL
        ELSE
          ${table.queuedMessageId} IS NULL AND ${table.refusalCode} IS NULL
      END`,
    ),
    p
      .index("chat_queue_holds_org_user_idx")
      .on(table.organizationId, table.userId),
    // The owner connection (the queue's sender, the turn reaper) is held to
    // RLS too (FORCE), so it is admitted by name.
    p.pgPolicy("chat_queue_holds_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_queue_holds'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_queue_holds'::regclass)`,
    }),
    ...chatQueueHoldPolicies(),
  ],
);

/**
 * That a member's chat command (a send, an answer) was accepted, under the id
 * the client chose for it, so a retry after a lost response is answered with
 * the turn the first attempt started or continued instead of acting twice
 * (`@stll/api-contract/chat-command`). Written in the transaction that accepts
 * the command; only accepted commands have one. Deleted after a day.
 */
export const chatCommandReceipts = p.pgTable(
  "chat_command_receipts",
  {
    /** The id the client minted for the command; its retries send it again. */
    commandId: p.uuid("command_id").primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /**
     * The turn the command started (a send) or continued (an answer); null
     * once that turn was removed from the thread (an edit from an earlier
     * message), when the receipt still answers that the command was taken.
     */
    turnId: safeUuid<"chatTurn">("turn_id").references(() => chatTurns.id, {
      onDelete: "set null",
    }),
    /** `send` or `answer` (`CHAT_COMMAND_TYPES`). */
    commandType: p.text("command_type").$type<ChatCommandType>().notNull(),
    acceptedAt: timestamptz("accepted_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "chat_command_receipts_command_type_check",
      sql`${table.commandType} IN (${sql.join(
        CHAT_COMMAND_TYPES.map((type) => sql.raw(`'${type}'`)),
        sql`, `,
      )})`,
    ),
    p.index("chat_command_receipts_accepted_at_idx").on(table.acceptedAt),
    p.index("chat_command_receipts_thread_id_idx").on(table.threadId),
    p.index("chat_command_receipts_turn_id_idx").on(table.turnId),
    // The retention sweep runs on the owner connection, which FORCE holds to
    // RLS too, so it is admitted by name.
    p.pgPolicy("chat_command_receipts_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_command_receipts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_command_receipts'::regclass)`,
    }),
    ...chatCommandReceiptPolicies(),
  ],
);

const chatRunLogOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_run_logs'::regclass)`;
const chatRunLogEntryOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_run_log_entries'::regclass)`;

export const CHAT_RUN_REFERENCE_STATE_MAX_BYTES = 64 * 1024;

/** Transient delivery log for one execution run; the turn remains authoritative. */
export const chatRunLogs = p.pgTable(
  "chat_run_logs",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    runId: p.text("run_id").notNull(),
    turnId: safeUuid<"chatTurn">("turn_id")
      .notNull()
      .references(() => chatTurns.id, { onDelete: "cascade" }),
    nextSeq: p.bigint("next_seq", { mode: "bigint" }).notNull().default(1n),
    bytesUsed: p.bigint("bytes_used", { mode: "bigint" }).notNull().default(0n),
    /** Older producers use legacy mode; current producers explicitly start checkpointed summaries. */
    referenceSummary: jsonb("reference_summary")
      .$type<ChatRunReferenceState>()
      .notNull()
      .default({ type: "legacy" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    closedAt: timestamptz("closed_at"),
  },
  (table) => [
    p.primaryKey({
      name: "chat_run_logs_pkey",
      columns: [table.organizationId, table.runId],
    }),
    p.check("chat_run_logs_next_seq_check", sql`${table.nextSeq} > 0`),
    p.check("chat_run_logs_bytes_used_check", sql`${table.bytesUsed} >= 0`),
    p.check(
      "chat_run_logs_reference_summary_size_check",
      sql`octet_length(${table.referenceSummary}::text) <= ${CHAT_RUN_REFERENCE_STATE_MAX_BYTES}`,
    ),
    p.index("chat_run_logs_turn_id_idx").on(table.turnId),
    p
      .index("chat_run_logs_closed_at_idx")
      .on(table.closedAt, table.organizationId, table.runId)
      .where(sql`${table.closedAt} IS NOT NULL`),
    p.pgPolicy("chat_run_logs_owner_access", {
      for: "all",
      to: "public",
      using: chatRunLogOwner,
      withCheck: chatRunLogOwner,
    }),
    // The owner policy serves the retention scheduler; application access is
    // pinned to the scoped organization transaction.
    ...orgPolicies(),
  ],
);

/** Text boundaries carry roles; no document payload participates in this index. */
export const chatRunTextStartSql = (chunk: SQL) =>
  sql`(${chunk}->>'type' = 'TEXT_MESSAGE_START' OR (${chunk}->>'type' = 'TEXT_MESSAGE_CHUNK' AND ${chunk} ? 'role'))`;

export const CHAT_RUN_TEXT_BOUNDARY_INITIALIZATIONS = ["recorded"] as const;

/** Ordered chunks; deleting a log header removes its whole transient prefix. */
export const chatRunLogEntries = p.pgTable(
  "chat_run_log_entries",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    runId: p.text("run_id").notNull(),
    seq: p.bigint("seq", { mode: "bigint" }).notNull(),
    batchId: p.uuid("batch_id").notNull(),
    batchIndex: p.integer("batch_index").notNull(),
    chunk: jsonb("chunk").$type<StreamChunk>().notNull(),
    /** Exclusive message end; NULL means no end has been recorded. */
    textMessageEndSeq: p.bigint("text_message_end_seq", { mode: "bigint" }),
    /** Recorded boundary initialization; NULL awaits the online repair for text starts. */
    textBoundaryInitialization: p.text("text_boundary_initialization", {
      enum: CHAT_RUN_TEXT_BOUNDARY_INITIALIZATIONS,
    }),
  },
  (table) => [
    p.primaryKey({
      name: "chat_run_log_entries_pkey",
      columns: [table.organizationId, table.runId, table.seq],
    }),
    p
      .foreignKey({
        name: "chat_run_log_entries_log_fk",
        columns: [table.organizationId, table.runId],
        foreignColumns: [chatRunLogs.organizationId, chatRunLogs.runId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("chat_run_log_entries_batch_uidx")
      .on(table.organizationId, table.runId, table.batchId, table.batchIndex),
    p
      .index("chat_run_log_entries_message_snapshot_idx")
      .on(table.organizationId, table.runId, table.seq)
      .where(sql`${table.chunk}->>'type' = 'MESSAGES_SNAPSHOT'`),
    p
      .index("chat_run_log_entries_text_start_idx")
      .on(table.organizationId, table.runId, table.seq)
      .where(chatRunTextStartSql(sql`${table.chunk}`)),
    p
      .index("chat_run_log_entries_text_open_idx")
      .on(
        table.organizationId,
        table.runId,
        table.textBoundaryInitialization,
        table.textMessageEndSeq,
        table.seq,
      )
      .where(chatRunTextStartSql(sql`${table.chunk}`)),
    p
      .index("chat_run_log_entries_text_boundary_id_idx")
      .on(
        table.organizationId,
        table.runId,
        sql`md5(${table.chunk}->>'messageId')`,
        table.seq,
      )
      .where(
        sql`(${chatRunTextStartSql(sql`${table.chunk}`)} OR ${table.chunk}->>'type' = 'TEXT_MESSAGE_END')`,
      ),
    p.check(
      "chat_run_log_entries_text_end_check",
      sql`(${table.textBoundaryInitialization} IS NULL AND ${table.textMessageEndSeq} IS NULL) OR (${table.textBoundaryInitialization} IS NOT NULL AND ${table.textBoundaryInitialization} = 'recorded' AND (${table.textMessageEndSeq} IS NULL OR ${table.textMessageEndSeq} > ${table.seq}))`,
    ),
    p.check("chat_run_log_entries_seq_check", sql`${table.seq} > 0`),
    p.check(
      "chat_run_log_entries_batch_index_check",
      sql`${table.batchIndex} >= 0`,
    ),
    p.pgPolicy("chat_run_log_entries_owner_access", {
      for: "all",
      to: "public",
      using: chatRunLogEntryOwner,
      withCheck: chatRunLogEntryOwner,
    }),
    ...orgPolicies(),
  ],
);

export const fileChatThreads = p.pgTable(
  "file_chat_threads",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"fileChatThread">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    fieldId: safeUuid<"field">("field_id").notNull(),
    chatThreadId: safeUuid<"chatThread">("chat_thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /**
     * When the file was given another chat, because its member can no longer
     * open this one. The row stays: it still says which file the chat was
     * about, and so which matter's legal hold retains it.
     */
    detachedAt: timestamptz("detached_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [table.fieldId, { target: "fields", kind: "owned-content" }],
      ]),
    ),
    // One chat at a time opens with the file.
    p
      .uniqueIndex("file_chat_threads_scope_uidx")
      .on(
        table.organizationId,
        table.workspaceId,
        table.userId,
        table.entityId,
        table.fieldId,
      )
      .where(sql`${table.detachedAt} IS NULL`),
    p
      .uniqueIndex("file_chat_threads_chat_thread_id_uidx")
      .on(table.chatThreadId),
    p.index("file_chat_threads_user_idx").on(table.userId),
    p
      .index("file_chat_threads_workspace_entity_field_idx")
      .on(table.workspaceId, table.entityId, table.fieldId),
    p
      .foreignKey({
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "file_chat_threads_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "file_chat_threads_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.fieldId, table.workspaceId],
        foreignColumns: [fields.id, fields.workspaceId],
        name: "file_chat_threads_field_workspace_fk",
      })
      .onDelete("cascade"),
    ...fileChatThreadPolicies(),
    p
      .index("file_chat_threads_ef_field_id_idx")
      .on(table.workspaceId, table.fieldId),
  ],
);

/**
 * Per-user mapping of an org-scoped template to its latest chat
 * thread, so reopening a template in the Template Studio resumes
 * the conversation. "New chat" repoints `chatThreadId` at a fresh
 * thread; older threads stay reachable from the chat history list.
 */
export const templateChatThreads = p.pgTable(
  "template_chat_threads",
  {
    id: pUuid<"templateChatThread">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    templateId: safeUuid<"template">("template_id").notNull(),
    chatThreadId: safeUuid<"chatThread">("chat_thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .uniqueIndex("template_chat_threads_scope_uidx")
      .on(table.organizationId, table.userId, table.templateId),
    p
      .uniqueIndex("template_chat_threads_chat_thread_id_uidx")
      .on(table.chatThreadId),
    p
      .foreignKey({
        columns: [table.templateId, table.organizationId],
        foreignColumns: [templates.id, templates.organizationId],
        name: "template_chat_threads_template_organization_fk",
      })
      .onDelete("cascade"),
    ...templateChatThreadPolicies(),
  ],
);

export const chatThreadSearchDocuments = p.pgTable(
  "chat_thread_search_documents",
  {
    threadId: safeUuid<"chatThread">("thread_id")
      .primaryKey()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    title: p.text().notNull().default(""),
    searchableText: p.text("searchable_text").notNull().default(""),
    previewGeneration: p.uuid("preview_generation"),
    tsv: tsvector(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("chat_thread_search_docs_tsv_idx").using("gin", table.tsv),
    ...chatThreadSearchDocumentPolicies(),
  ],
);

export const chatThreadSearchPreviewPassages = p.pgTable(
  "chat_thread_search_preview_passages",
  {
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreadSearchDocuments.threadId, {
        onDelete: "cascade",
      }),
    generation: p.uuid().notNull(),
    ordinal: p.integer().notNull(),
    content: p.text().notNull(),
    tsv: tsvector().notNull(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.threadId, table.generation, table.ordinal],
      name: "chat_thread_search_preview_passages_pk",
    }),
    p
      .index("chat_thread_preview_passages_lookup_idx")
      .on(table.threadId, table.generation, table.ordinal),
    p.index("chat_thread_preview_passages_tsv_idx").using("gin", table.tsv),
    ...chatThreadPreviewPassagePolicies(),
  ],
);

export const chatMessageSearchDocuments = p.pgTable(
  "chat_message_search_documents",
  {
    messageId: safeUuid<"chatMessage">("message_id")
      .primaryKey()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    role: p.varchar({ length: 16 }).notNull().$type<ChatMessageRole>(),
    searchableText: p.text("searchable_text").notNull().default(""),
    tsv: tsvector(),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("chat_message_search_docs_tsv_idx").using("gin", table.tsv),
    p
      .index("chat_message_search_docs_thread_created_idx")
      .on(table.threadId, table.createdAt, table.messageId),
    ...chatMessageSearchDocumentPolicies(),
  ],
);

/**
 * The names a thread's requests minted that later requests must read the same
 * way (`ChatThreadNameKind`), so each request reads them with one indexed
 * query instead of scanning the thread's messages. Rows are appended in the
 * transaction that stores the messages showing them, and never change.
 */
export const chatThreadNames = p.pgTable(
  "chat_thread_names",
  {
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    kind: p.varchar({ length: 16 }).$type<ChatThreadNameKind>().notNull(),
    name: p.text().notNull(),
    /** What a `ref-binding` names (`ChatRefBinding`); null for any other
     *  kind. */
    target: jsonb(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.threadId, table.kind, table.name],
      name: "chat_thread_names_pkey",
    }),
    p.check(
      "chat_thread_names_kind_values_check",
      sql`${table.kind} IN (${sql.join(CHAT_THREAD_NAME_KIND_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "chat_thread_names_target_check",
      sql`(${table.kind} = '${sql.raw(CHAT_THREAD_NAME_KIND.refBinding)}') = (${table.target} IS NOT NULL)`,
    ),
    ...chatThreadNamePolicies(),
  ],
);

/**
 * The placeholders an anonymized thread has sent in place of values
 * (`[PERSON_7]`: label and number). A placeholder names one value for as long
 * as the thread lives, so rows are appended before the text that shows them
 * leaves, and never change. Server only: no page, shared view, tool or export
 * reads them.
 */
export const chatThreadPlaceholders = p.pgTable(
  "chat_thread_placeholders",
  {
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    label: p.varchar({ length: 64 }).notNull(),
    number: p.bigint({ mode: "number" }).notNull(),
    /** The value the placeholder stands for, as it was first written. */
    original: p.text().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.threadId, table.label, table.number],
      name: "chat_thread_placeholders_pkey",
    }),
    p.check(
      "chat_thread_placeholders_label_check",
      sql`${table.label} ~ '^[A-Z][A-Z0-9_]*$'`,
    ),
    p.check(
      "chat_thread_placeholders_number_check",
      sql`${table.number} BETWEEN 1 AND ${sql.raw(String(Number.MAX_SAFE_INTEGER))}`,
    ),
    ...chatThreadPlaceholderPolicies(),
  ],
);

export const chatThreadCompactions = p.pgTable(
  "chat_thread_compactions",
  {
    id: pUuid<"chatThreadCompaction">().primaryKey(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    status: p
      .varchar({ length: 16, enum: ["active", "stale"] })
      .notNull()
      .default("active"),
    summary: jsonb().$type<ChatCompactionSummary>().notNull(),
    summaryMarkdown: p.text("summary_markdown").notNull(),
    firstSummarizedMessageId: safeUuid<"chatMessage">(
      "first_summarized_message_id",
    ).notNull(),
    lastSummarizedMessageId: safeUuid<"chatMessage">(
      "last_summarized_message_id",
    ).notNull(),
    firstKeptMessageId: safeUuid<"chatMessage">(
      "first_kept_message_id",
    ).notNull(),
    summarizedMessageCount: p.integer("summarized_message_count").notNull(),
    /**
     * Encoded `(created_at, id)` keyset cursor for the last message this
     * checkpoint chain summarized. Every compactor run reads only the bounded
     * delta after it, so no run rereads lifetime history. Null on rows written
     * before the cursor landed; such a chain resumes from the start of the
     * thread and re-anchors on its next run.
     */
    deltaCursor: p.text("delta_cursor"),
    /**
     * Messages summarized by the whole checkpoint chain, not just this run.
     * `summarizedMessageCount` deliberately stays per-run so the memory
     * extractor's `[firstSummarized..lastSummarized]` transcript range remains
     * bounded.
     */
    totalSummarizedMessageCount: p
      .integer("total_summarized_message_count")
      .notNull()
      .default(0),
    totalTokens: p.integer("total_tokens").notNull(),
    preservedTokens: p.integer("preserved_tokens").notNull(),
    promptVersion: p.smallint("prompt_version").notNull(),
    modelProvider: p.text("model_provider"),
    modelId: p.text("model_id"),
    /**
     * Whether this summary may be mined for AI memory, and when not, why.
     * Recorded per segment and inherited along the chain, because a cumulative
     * summary cannot be re-derived from the messages it replaced. See
     * `ChatCompactionMemoryEligibility` for the values and their monotonicity.
     */
    memoryEligibility: p
      .varchar("memory_eligibility", { length: 20 })
      .$type<ChatCompactionMemoryEligibility>()
      .notNull()
      .default("unknown"),
    // Set by the memory extractor once it has proposed memories from
    // this compaction, so the background job stays idempotent.
    memoryExtractedAt: timestamptz("memory_extracted_at"),
    // Failed attempts stay eligible, but rotate behind untouched work so a
    // permanently bad compaction cannot monopolize its tenant's queue slice.
    memoryExtractionAttemptedAt: timestamptz("memory_extraction_attempted_at"),
    // Stamped from the owning thread by a database trigger on insert. Keeping
    // the tenant on the work item lets the extractor seek directly into one
    // organization's bounded queue slice instead of ranking every tenant's
    // pending compactions globally.
    memoryExtractionOrganizationId: safeOrganizationId(
      "memory_extraction_organization_id",
    ),
    // Copies organization_settings.memory_extraction_enabled_at only when
    // extraction consent is active at insert time. Consent generations are
    // part of the queue address, so re-enabling never scans an older window.
    memoryExtractionConsentAt: timestamptz("memory_extraction_consent_at"),
    // Snapshot of the thread's validated matter-data scope when this
    // compaction was created. Extraction must never read the thread's later,
    // mutable scope when deciding where the checkpoint's facts may surface.
    memoryExtractionDataWorkspaceIds: safeWorkspaceId(
      "memory_extraction_data_workspace_ids",
    )
      .array()
      .notNull()
      .default([]),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    // The three message references are named explicitly: drizzle's generated
    // names exceed PostgreSQL's 63-byte identifier limit and were silently
    // truncated in the catalog until 20260813110000 renamed them.
    p
      .foreignKey({
        columns: [table.firstSummarizedMessageId],
        foreignColumns: [chatMessages.id],
        name: "chat_thread_compactions_first_summarized_message_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.lastSummarizedMessageId],
        foreignColumns: [chatMessages.id],
        name: "chat_thread_compactions_last_summarized_message_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.firstKeptMessageId],
        foreignColumns: [chatMessages.id],
        name: "chat_thread_compactions_first_kept_message_fk",
      })
      .onDelete("cascade"),
    // Read off CHAT_COMPACTION_MEMORY_ELIGIBILITIES rather than re-listed: a
    // new eligibility value must reach the constraint and the column together,
    // and the extractability map beside the const is already total over it.
    p.check(
      "chat_thread_compactions_memory_eligibility_check",
      sql`${table.memoryEligibility} IN (${sql.join(
        CHAT_COMPACTION_MEMORY_ELIGIBILITY_SQL_VALUES,
        sql`, `,
      )})`,
    ),
    p
      .uniqueIndex("chat_thread_compactions_active_thread_uidx")
      .on(table.threadId)
      .where(sql`status = 'active'`),
    p
      .index("chat_thread_compactions_thread_status_created_idx")
      .on(table.threadId, table.status, table.createdAt),
    p
      .index("chat_thread_compactions_memory_data_workspace_ids_idx")
      .using("gin", table.memoryExtractionDataWorkspaceIds),
    p
      .foreignKey({
        name: "chat_compactions_memory_extraction_org_fk",
        columns: [table.memoryExtractionOrganizationId],
        foreignColumns: [organization.id],
      })
      .onDelete("cascade"),
    p
      .index("chat_thread_compactions_memory_unmined_org_idx")
      .on(
        table.memoryExtractionOrganizationId,
        table.memoryExtractionConsentAt,
        sql`${table.memoryExtractionAttemptedAt} ASC NULLS FIRST`,
        table.createdAt,
        table.id,
      )
      .where(
        sql`${table.memoryExtractionOrganizationId} IS NOT NULL AND ${table.memoryExtractionConsentAt} IS NOT NULL AND ${table.memoryExtractedAt} IS NULL AND ${table.status} = 'active'`,
      ),
    ...chatThreadCompactionPolicies(),
  ],
);

/** Whose memory a row is: the firm, one lawyer, or one matter. */
export const AI_MEMORY_SCOPES = ["organization", "user", "workspace"] as const;

export type AiMemoryScope = (typeof AI_MEMORY_SCOPES)[number];

/** What a memory asserts; drives which scopes may hold it. */
export const AI_MEMORY_KINDS = MEMORY_KINDS;

export type AiMemoryKind = (typeof AI_MEMORY_KINDS)[number];

/**
 * Kinds that carry no matter-specific content, so any scope may hold them.
 * Every other kind is matter-derived and belongs to a workspace.
 */
export const AI_MEMORY_SCOPE_FREE_KINDS = [
  "preference",
  "instruction",
] as const satisfies readonly AiMemoryKind[];

/**
 * suggested -> active -> archived, moved only by a person's decision. `stale`
 * is no longer written: `memory.curator` returns such rows to `active`.
 */
const AI_MEMORY_STATUSES = [
  "suggested",
  "active",
  "stale",
  "archived",
] as const;

/** Who wrote the memory: an explicit user or tool write, or the extractor. */
const AI_MEMORY_SOURCES = ["user", "tool", "extracted"] as const;

const AI_MEMORY_KIND_SQL_VALUES = AI_MEMORY_KINDS.map((kind) =>
  sql.raw(`'${kind}'`),
);

const AI_MEMORY_SCOPE_FREE_KIND_SQL_VALUES = AI_MEMORY_SCOPE_FREE_KINDS.map(
  (kind) => sql.raw(`'${kind}'`),
);

const AI_MEMORY_STATUS_SQL_VALUES = AI_MEMORY_STATUSES.map((status) =>
  sql.raw(`'${status}'`),
);

const AI_MEMORY_SOURCE_SQL_VALUES = AI_MEMORY_SOURCES.map((source) =>
  sql.raw(`'${source}'`),
);

/**
 * Persistent AI memory: typed facts and preferences the assistant
 * recalls across sessions, scoped to the firm (organization), the
 * lawyer (user), or a matter (workspace). Read precedence is matter
 * > user > firm. Users may archive, restore, or permanently erase memories;
 * deleting a source matter erases every memory derived from it. Memories are
 * tenant-isolated via RLS; matter-derived content is additionally gated by
 * `sourceDataWorkspaceIds` so it cannot cross matters.
 */
export const aiMemories = p.pgTable(
  "ai_memories",
  {
    id: pUuid<"aiMemory">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    scope: p.text("scope", { enum: AI_MEMORY_SCOPES }).notNull(),
    userId: p
      .text("user_id")
      .$type<SafeId<"user">>()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id"),
    kind: p.text("kind", { enum: AI_MEMORY_KINDS }).notNull(),
    content: p.text("content").notNull(),
    // SHA-256 over canonical scope, owner, kind, sanitized content, and
    // provenance. The org-led unique index makes every write path idempotent
    // under concurrent API/tool/extractor attempts.
    dedupKey: p.varchar("dedup_key", { length: 64 }).notNull(),
    language: p.varchar("language", { length: 10 }),
    // Workspaces whose content this memory was derived from. Gates RLS
    // reads (subset of session-accessible workspaces). Empty = not
    // matter-derived (e.g. an explicit user preference).
    sourceDataWorkspaceIds: safeWorkspaceId("source_data_workspace_ids")
      .array()
      .notNull()
      .default([]),
    status: p
      .text("status", { enum: AI_MEMORY_STATUSES })
      .notNull()
      .default("active"),
    pinned: p.boolean("pinned").notNull().default(false),
    source: p.text("source", { enum: AI_MEMORY_SOURCES }).notNull(),
    sourceMessageId: safeUuid<"chatMessage">("source_message_id").references(
      () => chatMessages.id,
      { onDelete: "set null" },
    ),
    confidence: p.doublePrecision("confidence"),
    // Initiating user for explicit writes and extracted suggestions. May become
    // null after user deletion; lifecycle audit events use a system actor.
    createdBy: p
      .text("created_by")
      .$type<SafeId<"user">>()
      .references(() => user.id, { onDelete: "set null" }),
    supersededById: safeUuid<"aiMemory">("superseded_by_id").references(
      (): AnyPgColumn => aiMemories.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // No longer written or read; drop with the `stale` status once no running
    // release uses them.
    lastUsedAt: timestamptz("last_used_at").notNull().defaultNow(),
    archivedAt: timestamptz("archived_at"),
  },
  (table) => [
    p
      .index("ai_memories_org_scope_status_idx")
      .on(table.organizationId, table.scope, table.status),
    p
      .uniqueIndex("ai_memories_org_dedup_uidx")
      .on(table.organizationId, table.dedupKey),
    p
      .index("ai_memories_org_status_created_idx")
      .on(table.organizationId, table.status, table.createdAt, table.id),
    p
      .index("ai_memories_user_status_idx")
      .on(table.userId, table.status)
      .where(isNotNull(table.userId)),
    p
      .index("ai_memories_created_by_status_idx")
      .on(table.createdBy, table.status)
      .where(isNotNull(table.createdBy)),
    p
      .index("ai_memories_workspace_status_idx")
      .on(table.workspaceId, table.status)
      .where(isNotNull(table.workspaceId)),
    p
      .index("ai_memories_source_message_idx")
      .on(table.sourceMessageId)
      .where(isNotNull(table.sourceMessageId)),
    p
      .index("ai_memories_source_workspaces_gin_idx")
      .using("gin", table.sourceDataWorkspaceIds),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "ai_memories_workspace_org_fkey",
      })
      .onDelete("cascade"),
    p
      .index("ai_memories_active_lifecycle_idx")
      .on(table.lastUsedAt)
      .where(sql`${table.status} = 'active' AND ${table.pinned} = false`),
    p
      .index("ai_memories_stale_lifecycle_idx")
      .on(table.lastUsedAt)
      .where(sql`${table.status} = 'stale' AND ${table.pinned} = false`),
    p
      .index("ai_memories_suggested_lifecycle_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'suggested' AND ${table.pinned} = false`),
    // Scope/id integrity: exactly the ids for the scope, nothing else.
    p.check(
      "ai_memories_scope_ids_check",
      sql`(
        (scope = 'organization' AND user_id IS NULL AND workspace_id IS NULL)
        OR (scope = 'user' AND user_id IS NOT NULL AND workspace_id IS NULL)
        OR (scope = 'workspace' AND workspace_id IS NOT NULL AND user_id IS NULL)
      )`,
    ),
    // Matter-specific kinds may only live at workspace scope, so a
    // matter fact can never be stored as user/firm memory.
    p.check(
      "ai_memories_kind_scope_check",
      sql`(kind IN (${sql.join(AI_MEMORY_SCOPE_FREE_KIND_SQL_VALUES, sql`, `)}) OR scope = 'workspace')`,
    ),
    p.check(
      "ai_memories_kind_check",
      sql`kind IN (${sql.join(AI_MEMORY_KIND_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "ai_memories_status_check",
      sql`status IN (${sql.join(AI_MEMORY_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "ai_memories_source_check",
      sql`source IN (${sql.join(AI_MEMORY_SOURCE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "ai_memories_confidence_check",
      sql`confidence IS NULL OR (source = 'extracted' AND confidence >= 0 AND confidence <= 1)`,
    ),
    p.check("ai_memories_dedup_key_check", sql`dedup_key ~ '^[0-9a-f]{64}$'`),
    ...aiMemoryPolicies(),
  ],
);

// -- MCP Connectors --

export const MCP_CONNECTOR_AUTH_TYPES = ["none", "bearer", "oauth2"] as const;
export type McpConnectorAuthType = (typeof MCP_CONNECTOR_AUTH_TYPES)[number];

export const MCP_CONNECTION_STATUSES = [
  "connected",
  "needs_reauth",
  "needs_approval",
  "revoked",
] as const;
export type McpConnectionStatus = (typeof MCP_CONNECTION_STATUSES)[number];

export type McpOAuthRegistrationResponse = Record<string, unknown>;
