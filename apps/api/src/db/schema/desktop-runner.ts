import * as p from "drizzle-orm/pg-core";

import { AGENT_HARNESSES } from "@stll/api-contract/agent-harness";
import {
  CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS,
  CHAT_LOCAL_FILES_UNDO_LIVE_STATES,
  CHAT_LOCAL_FILES_UNDO_SETTLED_STATES,
  CHAT_LOCAL_FILES_UNDO_STATES,
} from "@stll/api-contract/chat-local-files-undo";
import {
  CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES,
  CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES,
} from "@stll/api-contract/chat-local-run-document-call";
import {
  CHAT_LOCAL_RUN_STEP_CONTENT_KINDS,
  CHAT_LOCAL_RUN_STEP_CONTENT_ROW_OUTCOMES,
} from "@stll/api-contract/chat-local-run-step-content";
import {
  DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH,
  DESKTOP_RUNNER_SESSION_LOSS_REASONS,
} from "@stll/api-contract/desktop-runner-stored";

import {
  chatLocalRunStepContentPolicies,
  denyStellaAccessPolicies,
} from "@/api/db/rls";
import type {
  SealedStepText,
  StoredRunMessage,
} from "@/api/lib/desktop-runner/run-output-mask";
import {
  DESKTOP_RUNNER_COMMAND_KINDS,
  DESKTOP_RUNNER_CONNECTIONS,
  DESKTOP_RUNNER_EVENT_TYPES,
  DESKTOP_RUNNER_LEASED_RUN_STATES,
  DESKTOP_RUNNER_LOST_REASONS,
  DESKTOP_RUNNER_RUN_STATES,
  DESKTOP_RUNNER_STORED_OUTCOMES,
  DESKTOP_RUNNER_STORED_REJECT_REASONS,
  DESKTOP_RUNNER_STORED_RUN_KINDS,
} from "@/api/lib/desktop-runner/states";

import { chatMessages, chatThreads, chatTurns } from "./chat";
import {
  bytea,
  jsonb,
  organization,
  safeOrganizationId,
  sql,
  timestamptz,
  user,
} from "./common";
import { userFiles } from "./files-views";

// The gateway serves sockets and sweeps leases across every organization, so
// these tables are reached only through the table owner; tenant roles see none.
const ownerAccess = (table: string) =>
  sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = ${sql.raw(`'public.${table}'::regclass`)})`;

const ownerOnlyPolicies = (table: string) => [
  p.pgPolicy(`${table}_owner_access`, {
    for: "all",
    to: "public",
    using: ownerAccess(table),
    withCheck: ownerAccess(table),
  }),
  ...denyStellaAccessPolicies(),
];

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql.raw(","),
  );

/**
 * One row per desktop installation and device key that has opened a runner
 * socket: which socket and API task hold it now, and what each harness on it
 * reported, so routing sees what every computer can do. Another key naming the
 * same installation gets its own row and never replaces this one.
 */
export const desktopRunners = p.pgTable.withRLS(
  "desktop_runners",
  {
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Installation id the desktop sends when it opens the socket. */
    desktopId: p.uuid("desktop_id").notNull(),
    /** RFC 7638 thumbprint of the device key that signed the socket's proof. */
    deviceJkt: p.text("device_jkt").notNull(),
    /**
     * The credential that opened the latest socket. Revoking a credential
     * disconnects only the runners it opened; another credential on the same
     * device key keeps its own.
     */
    keyId: p.text("key_id").notNull(),
    /** The latest socket; an older socket of the same desktop closes itself. */
    sessionId: p.uuid("session_id").notNull(),
    /** API task holding `session_id`, the target of its doorbell. */
    instanceId: p.text("instance_id").notNull(),
    connection: p.text({ enum: DESKTOP_RUNNER_CONNECTIONS }).notNull(),
    protocol: p.integer().notNull(),
    appVersion: p.varchar("app_version", { length: 64 }).notNull(),
    sidecarVersion: p.varchar("sidecar_version", { length: 64 }).notNull(),
    /** Each harness's latest report, as the protocol defines it. */
    harnesses: jsonb("harnesses").notNull(),
    /**
     * The folders the member linked on the computer, by id, name and state as
     * it last reported them; their paths never leave the computer.
     */
    linkedFolders: jsonb("linked_folders").notNull().default([]),
    /**
     * Linked folders the member let runs work in. A run in a folder not
     * listed here is refused, so the first run in a newly linked folder asks.
     */
    approvedFolderIds: p
      .uuid("approved_folder_ids")
      .array()
      .notNull()
      .default([]),
    /**
     * How many tasks the harness process each run left behind keeps running
     * in the background, by run id, as the computer reported them over its
     * current socket (`run.background`), while the run's chat waits for its
     * next turn. A run with none has no entry; a socket's claim starts from
     * none, and the computer reports the live ones again after `welcome`.
     */
    backgroundTasks: jsonb("background_tasks").notNull().default({}),
    /**
     * When the member last asked to stop what a run left running in the
     * background, by run id. Only runs `background_tasks` counts have one:
     * the run's count of 0 takes it away.
     */
    backgroundStops: jsonb("background_stops").notNull().default({}),
    /**
     * What the desktop said in its latest `hello` that it can do beside
     * running harnesses (`DESKTOP_RUNNER_CAPABILITIES`).
     */
    capabilities: p.text().array().notNull().default([]),
    connectedAt: timestamptz("connected_at").notNull(),
    /** Renewed by the socket's heartbeat; routing ignores a stale runner. */
    lastSeenAt: timestamptz("last_seen_at").notNull(),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runners_pkey",
      columns: [
        table.userId,
        table.organizationId,
        table.desktopId,
        table.deviceJkt,
      ],
    }),
    p.check(
      "desktop_runners_connection_check",
      sql`${table.connection} IN (${sqlValues(DESKTOP_RUNNER_CONNECTIONS)})`,
    ),
    p.check("desktop_runners_protocol_check", sql`${table.protocol} >= 0`),
    p.check(
      "desktop_runners_harnesses_check",
      sql`jsonb_typeof(${table.harnesses}) = 'array'`,
    ),
    ...ownerOnlyPolicies("desktop_runners"),
  ],
);

/**
 * A run assigned to one desktop. Desktop, device key, harness and harness
 * version are fixed when the run is assigned; a lease that expires moves the
 * run to `waiting_for_computer`, never to another desktop.
 */
export const desktopRunnerRuns = p.pgTable.withRLS(
  "desktop_runner_runs",
  {
    runId: p.uuid("run_id").notNull(),
    userId: p.text("user_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    desktopId: p.uuid("desktop_id").notNull(),
    /** Device key the run is bound to; a re-linked desktop does not inherit it. */
    deviceJkt: p.text("device_jkt").notNull(),
    harness: p.text({ enum: AGENT_HARNESSES }).notNull(),
    harnessVersion: p.varchar("harness_version", { length: 64 }).notNull(),
    /**
     * What the run is: a chat turn, or a completion that answers the
     * messages it was given with no tools, folder or MCP token. A completion
     * belongs to no chat and works in no linked folder.
     */
    kind: p
      .text({ enum: DESKTOP_RUNNER_STORED_RUN_KINDS })
      .notNull()
      .default("chat"),
    /** Workspaces the run's MCP token may reach, authorized when assigned. */
    workspaceIds: p.text("workspace_ids").array().notNull(),
    /**
     * The folder linked on the computer the run works in; null for the
     * chat's own. An undo of the run's files restores that folder.
     */
    linkedFolderId: p.uuid("linked_folder_id"),
    state: p.text({ enum: DESKTOP_RUNNER_RUN_STATES }).notNull(),
    /** Set with `finished`: how the run ended, as the desktop reported. */
    outcome: p.text({ enum: DESKTOP_RUNNER_STORED_OUTCOMES }),
    /** Set with `rejected`: why the desktop refused the run. */
    rejectReason: p.text("reject_reason", {
      enum: DESKTOP_RUNNER_STORED_REJECT_REASONS,
    }),
    /** Set with `lost` where the API knows why (`DESKTOP_RUNNER_LOST_REASONS`). */
    lostReason: p.text("lost_reason", { enum: DESKTOP_RUNNER_LOST_REASONS }),
    /** The harness session a later run on this desktop may resume. */
    harnessSessionId: p.varchar("harness_session_id", { length: 256 }),
    /**
     * Where the run's completed turn ended in that session (a Codex turn id,
     * a Claude Code transcript entry): a later run may continue the session
     * from there as a new one. Set only by a completed `run.finished`.
     */
    harnessBoundary: p.varchar("harness_boundary", {
      length: DESKTOP_RUNNER_MAX_HARNESS_BOUNDARY_LENGTH,
    }),
    /**
     * Why the session the run opened cannot be resumed, as its finish said
     * or, later, the process its turn kept said as it exited; the run then
     * names no session, and the chat's next turn on the computer starts
     * from its messages and says why.
     */
    harnessSessionLost: p.text("harness_session_lost", {
      enum: DESKTOP_RUNNER_SESSION_LOSS_REASONS,
    }),
    /**
     * No longer written or read: the output key a run once got for reading
     * its step outputs on the computer, encrypted for its organization.
     * Dropped in a later release, once no running API task selects it.
     */
    outputKeyEncrypted: bytea("output_key_encrypted"),
    /** The IV of `output_key_encrypted`; no longer written or read. */
    outputKeyIv: bytea("output_key_iv"),
    /**
     * When `run.start` was first written to one of the computer's sockets;
     * absent while it never was. A run never written ends after the short
     * unaccepted window, one that was keeps the recovery window, since its
     * computer may be running it.
     */
    deliveredAt: timestamptz("delivered_at"),
    /** When the desktop accepted `run.start`; absent while it never has. */
    acceptedAt: timestamptz("accepted_at"),
    /** Highest position of the run's desktop messages persisted without a gap. */
    ackSeq: p.bigint("ack_seq", { mode: "number" }).notNull().default(0),
    /** UTF-8 bytes of the run's stored messages, bounded per run. */
    messageBytes: p
      .bigint("message_bytes", { mode: "number" })
      .notNull()
      .default(0),
    leaseExpiresAt: timestamptz("lease_expires_at").notNull(),
    /** UTF-8 bytes of step text the run has stored, bounded per run. */
    stepContentTextBytes: p
      .bigint("step_content_text_bytes", { mode: "number" })
      .notNull()
      .default(0),
    /** Images the run's steps have stored, bounded per run. */
    stepContentImages: p.integer("step_content_images").notNull().default(0),
    /**
     * The chat thread whose turn started the run; null for runs started
     * outside chat. The run and its messages go with the thread.
     */
    chatThreadId: p.uuid("chat_thread_id"),
    /**
     * The chat turn that reads the run; null for runs started outside chat,
     * and for a chat run whose turn was deleted. The run lives as long as the
     * turn holds it: once the turn ends other than paused on an answer the
     * run can take, or is deleted, the API cancels the run.
     */
    chatTurnId: p.uuid("chat_turn_id"),
    /**
     * Last position of the run's messages a chat turn consumed. A turn that
     * paused for an approval continues reading after it.
     */
    chatReadSeq: p
      .bigint("chat_read_seq", { mode: "number" })
      .notNull()
      .default(0),
    /**
     * The one document the run may suggest changes to: the matter, document
     * and file version open in stella when its turn was sent. Null for a run
     * without one.
     */
    openDocument: jsonb("open_document"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ name: "desktop_runner_runs_pkey", columns: [table.runId] }),
    p
      .foreignKey({
        name: "desktop_runner_runs_chat_thread_fk",
        columns: [table.chatThreadId],
        foreignColumns: [chatThreads.id],
      })
      .onDelete("cascade"),
    p
      .index("desktop_runner_runs_chat_thread_idx")
      .on(table.chatThreadId, table.desktopId, table.harness)
      .where(sql`${table.chatThreadId} IS NOT NULL`),
    p
      .foreignKey({
        name: "desktop_runner_runs_chat_turn_fk",
        columns: [table.chatTurnId],
        foreignColumns: [chatTurns.id],
      })
      .onDelete("set null"),
    p
      .index("desktop_runner_runs_chat_turn_idx")
      .on(table.chatTurnId)
      .where(sql`${table.chatTurnId} IS NOT NULL`),
    p
      .foreignKey({
        name: "desktop_runner_runs_runner_fk",
        columns: [
          table.userId,
          table.organizationId,
          table.desktopId,
          table.deviceJkt,
        ],
        foreignColumns: [
          desktopRunners.userId,
          desktopRunners.organizationId,
          desktopRunners.desktopId,
          desktopRunners.deviceJkt,
        ],
      })
      .onDelete("cascade"),
    p
      .index("desktop_runner_runs_runner_state_idx")
      .on(table.userId, table.organizationId, table.desktopId, table.state),
    p
      .index("desktop_runner_runs_lease_idx")
      .on(table.leaseExpiresAt)
      .where(
        sql`${table.state} IN (${sqlValues(DESKTOP_RUNNER_LEASED_RUN_STATES)})`,
      ),
    p.check(
      "desktop_runner_runs_harness_check",
      sql`${table.harness} IN (${sqlValues(AGENT_HARNESSES)})`,
    ),
    p.check(
      "desktop_runner_runs_kind_check",
      sql`${table.kind} IN (${sqlValues(DESKTOP_RUNNER_STORED_RUN_KINDS)}) AND (${table.kind} = 'chat' OR (${table.chatThreadId} IS NULL AND ${table.chatTurnId} IS NULL AND ${table.linkedFolderId} IS NULL))`,
    ),
    p.check(
      "desktop_runner_runs_state_check",
      sql`${table.state} IN (${sqlValues(DESKTOP_RUNNER_RUN_STATES)})`,
    ),
    p.check(
      "desktop_runner_runs_outcome_check",
      sql`(${table.state} = 'finished') = (${table.outcome} IS NOT NULL) AND (${table.outcome} IS NULL OR ${table.outcome} IN (${sqlValues(DESKTOP_RUNNER_STORED_OUTCOMES)}))`,
    ),
    p.check(
      "desktop_runner_runs_reject_reason_check",
      sql`(${table.state} = 'rejected') = (${table.rejectReason} IS NOT NULL) AND (${table.rejectReason} IS NULL OR ${table.rejectReason} IN (${sqlValues(DESKTOP_RUNNER_STORED_REJECT_REASONS)}))`,
    ),
    p.check(
      "desktop_runner_runs_lost_reason_check",
      sql`(${table.lostReason} IS NULL OR ${table.state} = 'lost') AND (${table.lostReason} IS NULL OR ${table.lostReason} IN (${sqlValues(DESKTOP_RUNNER_LOST_REASONS)}))`,
    ),
    p.check(
      "desktop_runner_runs_harness_boundary_check",
      sql`${table.harnessBoundary} IS NULL OR (${table.state} = 'finished' AND ${table.outcome} = 'completed' AND ${table.harnessSessionId} IS NOT NULL)`,
    ),
    p.check(
      "desktop_runner_runs_harness_session_lost_check",
      sql`${table.harnessSessionLost} IS NULL OR (${table.state} = 'finished' AND ${table.harnessSessionId} IS NULL AND ${table.harnessSessionLost} IN (${sqlValues(DESKTOP_RUNNER_SESSION_LOSS_REASONS)}))`,
    ),
    p.check(
      "desktop_runner_runs_ack_seq_check",
      sql`${table.ackSeq} BETWEEN 0 AND 4294967295`,
    ),
    p.check(
      "desktop_runner_runs_message_bytes_check",
      sql`${table.messageBytes} >= 0`,
    ),
    p.check(
      "desktop_runner_runs_chat_read_seq_check",
      sql`${table.chatReadSeq} BETWEEN 0 AND 4294967295`,
    ),
    ...ownerOnlyPolicies("desktop_runner_runs"),
  ],
);

/**
 * Commands for a run, in the order they were queued. Each is idempotent on its
 * key (`runId`, `requestId`, `inputId` or a site grants `revision`), kept until
 * the run is deleted and replayed whenever its desktop reconnects; the desktop
 * drops what it has seen. A stored `run.start` holds no MCP token: one is
 * minted on every send.
 */
export const desktopRunnerCommands = p.pgTable.withRLS(
  "desktop_runner_commands",
  {
    id: p.bigint({ mode: "number" }).generatedAlwaysAsIdentity({
      name: "desktop_runner_commands_id_seq",
    }),
    runId: p
      .uuid("run_id")
      .notNull()
      .references(() => desktopRunnerRuns.runId, { onDelete: "cascade" }),
    kind: p.text({ enum: DESKTOP_RUNNER_COMMAND_KINDS }).notNull(),
    /** The id the command is idempotent on. */
    commandKey: p.uuid("command_key").notNull(),
    /**
     * The server message as sent, without a token; a `run.answer` holds its
     * answers sealed (`sealedAnswers`), never as plain text.
     */
    payload: jsonb("payload").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({ name: "desktop_runner_commands_pkey", columns: [table.id] }),
    p
      .uniqueIndex("desktop_runner_commands_key_idx")
      .on(table.runId, table.kind, table.commandKey),
    p.check(
      "desktop_runner_commands_kind_check",
      sql`${table.kind} IN (${sqlValues(DESKTOP_RUNNER_COMMAND_KINDS)})`,
    ),
    p.check(
      "desktop_runner_commands_payload_check",
      sql`jsonb_typeof(${table.payload}) = 'object'`,
    ),
    ...ownerOnlyPolicies("desktop_runner_commands"),
  ],
);

/**
 * The desktop messages of a run that take a position in its sequence (events,
 * approval requests, the final message), each stored once and acknowledged
 * only after it is here.
 */
export const desktopRunnerEvents = p.pgTable.withRLS(
  "desktop_runner_events",
  {
    runId: p
      .uuid("run_id")
      .notNull()
      .references(() => desktopRunnerRuns.runId, { onDelete: "cascade" }),
    seq: p.bigint({ mode: "number" }).notNull(),
    type: p.text({ enum: DESKTOP_RUNNER_EVENT_TYPES }).notNull(),
    /**
     * The request an answer is matched to: set on an approval request, and on
     * an event whose chunk pauses the run for a blocking question (the id of
     * the question's interrupt).
     */
    requestId: p.uuid("request_id"),
    /**
     * The desktop message as validated, without the credentials in it, and
     * the keyed hashes of what it asks to approve.
     */
    message: jsonb("message").$type<StoredRunMessage>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runner_events_pkey",
      columns: [table.runId, table.seq],
    }),
    p
      .uniqueIndex("desktop_runner_events_request_idx")
      .on(table.runId, table.requestId)
      .where(sql`${table.requestId} IS NOT NULL`),
    p.check(
      "desktop_runner_events_type_check",
      sql`${table.type} IN (${sqlValues(DESKTOP_RUNNER_EVENT_TYPES)})`,
    ),
    p.check(
      "desktop_runner_events_seq_check",
      sql`${table.seq} BETWEEN 1 AND 4294967295`,
    ),
    p.check(
      "desktop_runner_events_request_check",
      sql`(${table.type} <> 'run.approval_request' OR ${table.requestId} IS NOT NULL) AND (${table.type} <> 'run.finished' OR ${table.requestId} IS NULL)`,
    ),
    p.check(
      "desktop_runner_events_message_check",
      sql`jsonb_typeof(${table.message}) = 'object'`,
    ),
    ...ownerOnlyPolicies("desktop_runner_events"),
  ],
);

/**
 * The calls a run's MCP token made to a stella tool that one of chat's apps
 * presents, in the order the server answered them: what the tool returned
 * to that run, as the server sent it. Chat shows an app for a call the run
 * reported only by pairing the report with one of these rows, so what an
 * app shows is never a copy the desktop sent. Bounded per run and deleted
 * with the run.
 */
export const desktopRunnerAppCalls = p.pgTable.withRLS(
  "desktop_runner_app_calls",
  {
    /** Orders a run's answers as the server gave them. */
    id: p.bigint({ mode: "number" }).generatedAlwaysAsIdentity(),
    runId: p
      .uuid("run_id")
      .notNull()
      .references(() => desktopRunnerRuns.runId, { onDelete: "cascade" }),
    toolName: p.varchar("tool_name", { length: 128 }).notNull(),
    /** SHA-256 of the call's arguments as the server received them. */
    argumentsHash: p.varchar("arguments_hash", { length: 64 }).notNull(),
    resourceUri: p.varchar("resource_uri", { length: 256 }).notNull(),
    /** The tool's `structuredContent`, as the server answered the run. */
    result: jsonb("result").notNull(),
    /** The chat call this row was paired with; null while it is unpaired. */
    pairedToolCallId: p.varchar("paired_tool_call_id", { length: 256 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runner_app_calls_pkey",
      columns: [table.id],
    }),
    p.index("desktop_runner_app_calls_run_idx").on(table.runId, table.id),
    p
      .uniqueIndex("desktop_runner_app_calls_paired_idx")
      .on(table.runId, table.pairedToolCallId)
      .where(sql`${table.pairedToolCallId} IS NOT NULL`),
    p.check(
      "desktop_runner_app_calls_hash_check",
      sql`${table.argumentsHash} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "desktop_runner_app_calls_result_check",
      sql`jsonb_typeof(${table.result}) = 'object'`,
    ),
    ...ownerOnlyPolicies("desktop_runner_app_calls"),
  ],
);

/**
 * The stella tool calls a run's approval cards asked about, one row per
 * request, written before the member can see the card. The member's approval
 * makes a row a grant for exactly that tool and those arguments, which one
 * call of the run uses up.
 */
export const desktopRunnerToolGrants = p.pgTable.withRLS(
  "desktop_runner_tool_grants",
  {
    runId: p
      .uuid("run_id")
      .notNull()
      .references(() => desktopRunnerRuns.runId, { onDelete: "cascade" }),
    /** The approval request the card answers. */
    requestId: p.uuid("request_id").notNull(),
    toolName: p.varchar("tool_name", { length: 128 }).notNull(),
    /** Keyed hash of the arguments the request asked about. */
    argumentsHash: p.varchar("arguments_hash", { length: 64 }).notNull(),
    /** When the member approved the call; null while they have not. */
    approvedAt: timestamptz("approved_at"),
    /** When a call used the grant up, or the request asked something else. */
    usedAt: timestamptz("used_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runner_tool_grants_pkey",
      columns: [table.runId, table.requestId],
    }),
    p.check(
      "desktop_runner_tool_grants_hash_check",
      sql`${table.argumentsHash} ~ '^[0-9a-f]{64}$'`,
    ),
    ...ownerOnlyPolicies("desktop_runner_tool_grants"),
  ],
);

type DocumentCallState = (typeof CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES)[number];

/** States in which a page may still be at work on a call, or take it. */
const LIVE_DOCUMENT_CALL_STATES = [
  "open",
  "claimed",
] as const satisfies readonly DocumentCallState[];
/** States a page's claim led to. */
const HELD_DOCUMENT_CALL_STATES = [
  "claimed",
  "answered",
] as const satisfies readonly DocumentCallState[];
const SETTLED_DOCUMENT_CALL_STATES = [
  "answered",
  "closed",
] as const satisfies readonly DocumentCallState[];

/**
 * Changes a run asked the page showing its open document to make, one row per
 * call. A page of the run's member claims an open call, once, and answers it
 * with what the editor returned. What a call asks for and its answer restate
 * the document, so both are held encrypted for the run's organization, and
 * both go with the run.
 */
export const desktopRunnerDocumentCalls = p.pgTable.withRLS(
  "desktop_runner_document_calls",
  {
    id: p.uuid("id").notNull(),
    runId: p.uuid("run_id").notNull(),
    toolName: p.varchar("tool_name", { length: 128 }).notNull(),
    /** The organization's keyed hash of the call's exact arguments. */
    argumentsHash: p.varchar("arguments_hash", { length: 64 }).notNull(),
    /** The call's arguments, encrypted for the run's organization. */
    argumentsEncrypted: bytea("arguments_encrypted").notNull(),
    /** The IV of `arguments_encrypted`. */
    argumentsIv: bytea("arguments_iv").notNull(),
    state: p.text({ enum: CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES }).notNull(),
    /** Names the page that claimed the call; only it may answer. */
    claimId: p.uuid("claim_id"),
    /** Why the last page that could not take the call declined it. */
    declineReason: p.text("decline_reason", {
      enum: CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES,
    }),
    /** What the editor returned, encrypted for the run's organization. */
    resultEncrypted: bytea("result_encrypted"),
    /** The IV of `result_encrypted`; set with it. */
    resultIv: bytea("result_iv"),
    /** The stored suggestions the call placed in the review list. */
    suggestionIds: p.uuid("suggestion_ids").array().notNull().default([]),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** When a page claimed the call. */
    claimedAt: timestamptz("claimed_at"),
    /** When the call was answered, or closed without a page. */
    settledAt: timestamptz("settled_at"),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runner_document_calls_pkey",
      columns: [table.id],
    }),
    p
      .foreignKey({
        name: "desktop_runner_document_calls_run_fk",
        columns: [table.runId],
        foreignColumns: [desktopRunnerRuns.runId],
      })
      .onDelete("cascade"),
    p
      .index("desktop_runner_document_calls_run_idx")
      .on(table.runId, table.toolName, table.argumentsHash, table.createdAt),
    // One page at a time works on the same change of a run.
    p
      .uniqueIndex("desktop_runner_document_calls_live_idx")
      .on(table.runId, table.toolName, table.argumentsHash)
      .where(sql`${table.state} IN (${sqlValues(LIVE_DOCUMENT_CALL_STATES)})`),
    p.check(
      "desktop_runner_document_calls_hash_check",
      sql`${table.argumentsHash} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "desktop_runner_document_calls_state_check",
      sql`${table.state} IN (${sqlValues(CHAT_LOCAL_RUN_DOCUMENT_CALL_STATES)})`,
    ),
    p.check(
      "desktop_runner_document_calls_decline_check",
      sql`${table.declineReason} IN (${sqlValues(CHAT_LOCAL_RUN_DOCUMENT_CALL_DECLINES)})`,
    ),
    p.check(
      "desktop_runner_document_calls_claim_check",
      sql`(${table.claimId} IS NOT NULL) = (${table.state} IN (${sqlValues(HELD_DOCUMENT_CALL_STATES)})) AND (${table.claimId} IS NULL) = (${table.claimedAt} IS NULL)`,
    ),
    p.check(
      "desktop_runner_document_calls_result_check",
      sql`(${table.resultEncrypted} IS NOT NULL) = (${table.state} = 'answered') AND (${table.resultEncrypted} IS NULL) = (${table.resultIv} IS NULL)`,
    ),
    p.check(
      "desktop_runner_document_calls_settled_check",
      sql`(${table.settledAt} IS NOT NULL) = (${table.state} IN (${sqlValues(SETTLED_DOCUMENT_CALL_STATES)}))`,
    ),
    ...ownerOnlyPolicies("desktop_runner_document_calls"),
  ],
);

/**
 * What the steps of a chat's local runs produced (a command's output, a
 * change's diff, a subagent's conversation, an image a step viewed), one row
 * per step of a thread, stored beside the step's call and never in it. Text
 * is held encrypted for the thread's organization; an image is a chat file
 * the row names.
 *
 * A row lives as long as the answer that shows its step: it goes with the
 * turn that produced it, and so with that turn's messages, or, in a forked
 * thread, with the message it was copied for; and always with its thread. It
 * is keyed by thread, since a forked thread keeps its source's call ids, and
 * names its run without depending on it, since an ended run is pruned long
 * before its conversation.
 *
 * A member reads a step only with its thread, under the thread's own scope.
 * Only the gateway's owner connection writes one, in the transaction that
 * settles it against the run sending it.
 */
export const chatLocalRunStepContents = p.pgTable.withRLS(
  "chat_local_run_step_contents",
  {
    threadId: p.uuid("thread_id").notNull(),
    /** SHA-256 hex of the step's chat call id, which names its run. */
    stepKey: p.varchar("step_key", { length: 64 }).notNull(),
    /** The run whose step this is; its row may be gone. */
    runId: p.uuid("run_id").notNull(),
    /** The turn that produced the step; null for a row a fork copied. */
    turnId: p.uuid("turn_id"),
    /** The message a fork copied the step for; null for a run's own row. */
    messageId: p.uuid("message_id"),
    /** What the step produced; null while the step is awaited. */
    kind: p.text(),
    /**
     * How the step's content settled (stored, or why it was not), or
     * `awaited` while its run, now over, has still to send it.
     */
    outcome: p.text().notNull(),
    /** How many bytes the step produced, stored or not. */
    totalBytes: p.bigint("total_bytes", { mode: "number" }).notNull(),
    /** How many bytes are stored: a text's kept start, or the whole image. */
    storedBytes: p.integer("stored_bytes").notNull(),
    /** The stored text, encrypted for the thread's organization. */
    textEncrypted: bytea("text_encrypted").$type<SealedStepText>(),
    /** The IV of `text_encrypted`; set with it. */
    textIv: bytea("text_iv"),
    /** The chat file a stored image is. */
    userFileId: p.uuid("user_file_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "chat_local_run_step_contents_pkey",
      columns: [table.threadId, table.stepKey],
    }),
    p
      .foreignKey({
        name: "chat_local_run_step_contents_thread_fk",
        columns: [table.threadId],
        foreignColumns: [chatThreads.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "chat_local_run_step_contents_turn_fk",
        columns: [table.turnId],
        foreignColumns: [chatTurns.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "chat_local_run_step_contents_message_fk",
        columns: [table.messageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "chat_local_run_step_contents_user_file_fk",
        columns: [table.userFileId],
        foreignColumns: [userFiles.id],
      })
      .onDelete("cascade"),
    // Each serves its reference's cascade, so deleting a turn or a file
    // never reads the whole table. A message's cascade names the thread too
    // and reads that thread's rows through the primary key.
    p.index("chat_local_run_step_contents_turn_idx").on(table.turnId),
    p
      .index("chat_local_run_step_contents_user_file_idx")
      .on(table.userFileId)
      .where(sql`${table.userFileId} IS NOT NULL`),
    p.check(
      "chat_local_run_step_contents_step_key_check",
      sql`${table.stepKey} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "chat_local_run_step_contents_kind_check",
      sql`${table.kind} IN (${sqlValues(CHAT_LOCAL_RUN_STEP_CONTENT_KINDS)})`,
    ),
    p.check(
      "chat_local_run_step_contents_outcome_check",
      sql`${table.outcome} IN (${sqlValues(CHAT_LOCAL_RUN_STEP_CONTENT_ROW_OUTCOMES)})`,
    ),
    p.check(
      "chat_local_run_step_contents_owner_check",
      sql`num_nonnulls(${table.turnId}, ${table.messageId}) = 1`,
    ),
    // An awaited step is known by its key alone; a settled one has a kind.
    p.check(
      "chat_local_run_step_contents_awaited_check",
      sql`(${table.kind} IS NULL) = (${table.outcome} = 'awaited')`,
    ),
    p.check(
      "chat_local_run_step_contents_bytes_check",
      sql`${table.totalBytes} >= 0 AND ${table.storedBytes} >= 0 AND ${table.storedBytes} <= ${table.totalBytes}`,
    ),
    // A stored text holds its ciphertext and IV, a stored image its file,
    // and a step that stored nothing holds neither.
    p.check(
      "chat_local_run_step_contents_content_check",
      sql`(${table.textEncrypted} IS NULL) = (${table.textIv} IS NULL) AND (${table.textEncrypted} IS NOT NULL) = (${table.outcome} = 'stored' AND ${table.kind} <> 'image') AND (${table.userFileId} IS NOT NULL) = (${table.outcome} = 'stored' AND ${table.kind} = 'image') AND (${table.outcome} = 'stored' OR ${table.storedBytes} = 0)`,
    ),
    ...chatLocalRunStepContentPolicies(),
  ],
);

/**
 * A member's request to undo the file changes of a chat turn run on their
 * computer: the chat's folder goes back to the checkpoint the run took before
 * it started. Not a run command: it goes to the run's computer whether or not
 * a run is open there. A queued request expires unsent after a short while,
 * so a computer that is away never restores days later; a sent one waits for
 * its answer, also past that time, and is sent again on the computer's next
 * socket. A turn has at most one restore that is queued, sent or done; a
 * refused or expired one can be asked again.
 */
export const desktopRunnerFolderRestores = p.pgTable.withRLS(
  "desktop_runner_folder_restores",
  {
    id: p.uuid("id").notNull(),
    userId: p.text("user_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    chatThreadId: p.uuid("chat_thread_id").notNull(),
    /**
     * The turn the undo was asked from; null once an edit removed that turn.
     * The restore stays, so the chat's next run is still told of it.
     */
    chatTurnId: p.uuid("chat_turn_id"),
    /** The run whose checkpoint the folder goes back to. */
    runId: p.uuid("run_id").notNull(),
    /** The run's computer and device key; only that socket is sent it. */
    desktopId: p.uuid("desktop_id").notNull(),
    deviceJkt: p.text("device_jkt").notNull(),
    state: p.text({ enum: CHAT_LOCAL_FILES_UNDO_STATES }).notNull(),
    /** Set with `refused`: why the computer refused it. */
    reason: p.text({ enum: CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** A `queued` request not sent by then is never sent. */
    expiresAt: timestamptz("expires_at").notNull(),
    /** When it was restored, refused or expired. */
    settledAt: timestamptz("settled_at"),
    /**
     * The latest run whose request carried the note that the folder went
     * back; it is told once the computer accepts that run.
     */
    notedRunId: p.uuid("noted_run_id"),
    /** When an accepted run of the chat was told the folder went back. */
    notedAt: timestamptz("noted_at"),
  },
  (table) => [
    p.primaryKey({
      name: "desktop_runner_folder_restores_pkey",
      columns: [table.id],
    }),
    p
      .foreignKey({
        name: "desktop_runner_folder_restores_chat_thread_fk",
        columns: [table.chatThreadId],
        foreignColumns: [chatThreads.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "desktop_runner_folder_restores_chat_turn_fk",
        columns: [table.chatTurnId],
        foreignColumns: [chatTurns.id],
      })
      .onDelete("set null"),
    p
      .foreignKey({
        name: "desktop_runner_folder_restores_run_fk",
        columns: [table.runId],
        foreignColumns: [desktopRunnerRuns.runId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "desktop_runner_folder_restores_runner_fk",
        columns: [
          table.userId,
          table.organizationId,
          table.desktopId,
          table.deviceJkt,
        ],
        foreignColumns: [
          desktopRunners.userId,
          desktopRunners.organizationId,
          desktopRunners.desktopId,
          desktopRunners.deviceJkt,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "desktop_runner_folder_restores_noted_run_fk",
        columns: [table.notedRunId],
        foreignColumns: [desktopRunnerRuns.runId],
      })
      .onDelete("set null"),
    p
      .uniqueIndex("desktop_runner_folder_restores_live_run_idx")
      .on(table.runId)
      .where(
        sql`${table.state} IN (${sqlValues(CHAT_LOCAL_FILES_UNDO_LIVE_STATES)})`,
      ),
    p
      .index("desktop_runner_folder_restores_runner_state_idx")
      .on(
        table.userId,
        table.organizationId,
        table.desktopId,
        table.deviceJkt,
        table.state,
      ),
    p
      .index("desktop_runner_folder_restores_chat_thread_idx")
      .on(table.chatThreadId, table.state),
    p
      .index("desktop_runner_folder_restores_chat_turn_idx")
      .on(table.chatTurnId, table.createdAt, table.id),
    p
      .index("desktop_runner_folder_restores_noted_run_idx")
      .on(table.notedRunId)
      .where(sql`${table.notedAt} IS NULL`),
    p.check(
      "desktop_runner_folder_restores_state_check",
      sql`${table.state} IN (${sqlValues(CHAT_LOCAL_FILES_UNDO_STATES)})`,
    ),
    p.check(
      "desktop_runner_folder_restores_reason_check",
      sql`(${table.state} = 'refused') = (${table.reason} IS NOT NULL) AND (${table.reason} IS NULL OR ${table.reason} IN (${sqlValues(CHAT_LOCAL_FILES_UNDO_COMPUTER_REFUSALS)}))`,
    ),
    p.check(
      "desktop_runner_folder_restores_settled_check",
      sql`(${table.state} IN (${sqlValues(CHAT_LOCAL_FILES_UNDO_SETTLED_STATES)})) = (${table.settledAt} IS NOT NULL)`,
    ),
    p.check(
      "desktop_runner_folder_restores_noted_check",
      sql`(${table.notedAt} IS NULL AND ${table.notedRunId} IS NULL) OR ${table.state} = 'restored'`,
    ),
    ...ownerOnlyPolicies("desktop_runner_folder_restores"),
  ],
);
