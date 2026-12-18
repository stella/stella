import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { SUBAGENT_EFFORTS } from "@stll/api-contract/spawn-subagents";
import { DAY_IN_MS } from "@stll/time";

import { chatTranscriptJsonb } from "@/api/db/columns";
import { chatSubagentRunPolicies } from "@/api/db/rls";
import type { ChatRefBinding } from "@/api/lib/chat/ref-token";

import { chatThreads } from "./chat";
import {
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
} from "./common";
import type {
  ChatMessageRole,
  PersistedChatMessageContent,
  SafeId,
} from "./common";
import { workspaces } from "./contacts";

/**
 * How long a run stays continuable after its last start, continuation or
 * settlement (`chat.sweepSubagentRuns`). A follow-up belongs to the same
 * working session; the parent chat keeps every result the run returned, so
 * only the transcript, which repeats document content outside the chat's
 * own messages, is dropped.
 */
export const CHAT_SUBAGENT_RUN_RETENTION_MS = 30 * DAY_IN_MS;

/** Where a subagent run stands: `running` while a turn drives it. */
export const CHAT_SUBAGENT_RUN_STATUSES = [
  "running",
  "completed",
  "needs_input",
  "budget_exhausted",
  "failed",
] as const;

/**
 * `attributed`: `read_document_ids` and `read_workspace_ids` name everything
 * the run's tools showed its model; `unattributable`: a tool showed it
 * something they cannot name, so the run is never continued.
 */
export const CHAT_SUBAGENT_RUN_READ_ATTRIBUTIONS = [
  "attributed",
  "unattributable",
] as const;

/** `all`: what the starter can read; `listed`: only `document_ids`. */
export const CHAT_SUBAGENT_DOCUMENT_SCOPES = ["all", "listed"] as const;

export type StoredChatSubagentRunMessage = {
  content: PersistedChatMessageContent;
  id: SafeId<"chatMessage">;
  role: ChatMessageRole;
};

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

/**
 * One delegated subagent run of a chat turn, kept so a later spawn call of
 * the same chat by the same member can continue it with its transcript.
 * Swept after `CHAT_SUBAGENT_RUN_RETENTION_MS` without an update.
 */
export const chatSubagentRuns = p.pgTable.withRLS(
  "chat_subagent_runs",
  {
    id: pUuid<"chatSubagentRun">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The member who started the run; only they continue it. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** The chat's matter; null for a global chat. */
    workspaceId: safeWorkspaceId("workspace_id"),
    /** The effort the run started with; every continuation keeps it. */
    effort: p.text({ enum: SUBAGENT_EFFORTS }).notNull(),
    /** Validated model override within the effort's model; null runs its default. */
    modelId: p.text("model_id"),
    status: p.text({ enum: CHAT_SUBAGENT_RUN_STATUSES }).notNull(),
    /**
     * The last claimant's token: a turn settles the run only while it still
     * holds it, so a turn whose lease lapsed and was taken over writes nothing.
     */
    leaseToken: safeUuid<"chatSubagentRunLease">("lease_token").notNull(),
    /** Whether the run reads only `document_ids` or what its member can read. */
    documentScope: p
      .text("document_scope", { enum: CHAT_SUBAGENT_DOCUMENT_SCOPES })
      .notNull(),
    /**
     * Documents a `listed` run may read. Narrowed, never widened, when a
     * continuation finds its member can no longer open one.
     */
    documentIds: safeUuid<"entity">("document_ids")
      .array()
      .notNull()
      .default([]),
    /** The run's messages, from its first instruction to its last answer. */
    transcript: chatTranscriptJsonb()
      .notNull()
      .$type<StoredChatSubagentRunMessage[]>(),
    /** What each chat ref in `transcript` names, so a later turn rebinds it. */
    refBindings: jsonb("ref_bindings")
      .notNull()
      .default([])
      .$type<ChatRefBinding[]>(),
    /**
     * Every document a tool showed the run's model, over all its turns. A
     * continuation replays the transcript only while its member can still
     * read each one, in a matter the run read.
     */
    readDocumentIds: safeUuid<"entity">("read_document_ids")
      .array()
      .notNull()
      .default([]),
    /** Every matter the run read, each read document's own included. */
    readWorkspaceIds: safeUuid<"workspace">("read_workspace_ids")
      .array()
      .notNull()
      .default([]),
    /** Whether the two read columns name everything the run read. */
    readAttribution: p
      .text("read_attribution", { enum: CHAT_SUBAGENT_RUN_READ_ATTRIBUTIONS })
      .notNull()
      .default("attributed"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** The last start, continuation or settlement; the retention clock. */
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    // The run's matter is in the run's own organization.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_subagent_runs_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .index("chat_subagent_runs_org_thread_idx")
      .on(table.organizationId, table.threadId),
    p.index("chat_subagent_runs_user_idx").on(table.userId),
    p.index("chat_subagent_runs_workspace_idx").on(table.workspaceId),
    p.index("chat_subagent_runs_updated_at_idx").on(table.updatedAt),
    p
      .index("chat_subagent_runs_read_workspace_ids_idx")
      .using("gin", table.readWorkspaceIds),
    p.check(
      "chat_subagent_runs_status_check",
      sql`${table.status} IN (${sqlValues(CHAT_SUBAGENT_RUN_STATUSES)})`,
    ),
    p.check(
      "chat_subagent_runs_effort_check",
      sql`${table.effort} IN (${sqlValues(SUBAGENT_EFFORTS)})`,
    ),
    p.check(
      "chat_subagent_runs_document_scope_check",
      sql`(${table.documentScope} = 'listed') OR (${table.documentScope} = 'all' AND cardinality(${table.documentIds}) = 0)`,
    ),
    p.check(
      "chat_subagent_runs_read_attribution_check",
      sql`(${table.readAttribution} = 'attributed') OR (${table.readAttribution} = 'unattributable' AND cardinality(${table.readDocumentIds}) = 0 AND cardinality(${table.readWorkspaceIds}) = 0)`,
    ),
    ...chatSubagentRunPolicies(),
  ],
);
