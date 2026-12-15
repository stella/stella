import * as p from "drizzle-orm/pg-core";

import type { AgentHarness } from "@stll/api-contract/agent-harness";

import { chatThreads } from "./chat";
import {
  organization,
  organizationOptionalWorkspacePolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
} from "./common";
import { workspaces } from "./contacts";
import { agentSkillProposals } from "./skills";

// The sweep deletes through the owner connection.
const OWNER_CONDITION = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.ai_execution_records'::regclass)`,
);

/** Where an AI action ran. */
export const AI_EXECUTION_TARGETS = ["desktop", "cloud"] as const;

const TARGET_SQL_VALUES = sql.raw(
  AI_EXECUTION_TARGETS.map((target) => `'${target}'`).join(", "),
);

/**
 * What an execution record is about: the stored result whose answer it
 * describes. A kind that persists its result into a new place adds its
 * subject here.
 */
export const AI_EXECUTION_SUBJECTS = ["chat_thread", "skill_proposal"] as const;
export type AIExecutionSubjectType = (typeof AI_EXECUTION_SUBJECTS)[number];

/**
 * Where one owned AI action's stored result was produced: the member's
 * computer (which desktop, harness and runner run) or stella's cloud (and why
 * not the computer). Metadata only: no prompt, answer or customer content is
 * ever kept here; the result itself stays with its subject.
 *
 * Written only by `recordAIExecution` (`lib/ai-execution/execution-records`),
 * in the transaction that stores the result. Rows are append-only. A record
 * lives as long as the stored result it describes: it holds a link to the
 * subject that the subject's deletion clears. Only a record older than the
 * retention window whose link is cleared, or that a newer record for the same
 * subject and action kind replaced, is swept (`db/retention.ts`,
 * `AI_EXECUTION_RECORD_RETENTION_MS`, `pruneAIExecutionRecords`). So a
 * subject deleted inside a matter leaves its rows, metadata only, until that
 * window ends. Rows cascade with their organization and, when the subject
 * lives in a matter, with that matter.
 */
export const aiExecutionRecords = p.pgTable(
  "ai_execution_records",
  {
    id: pUuid<"aiExecutionRecord">().primaryKey(),
    /** The organization the action ran for. */
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The matter the subject lives in; null for an organization-level subject. */
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      { onDelete: "cascade" },
    ),
    /** The admitted action kind (`ACTION_KINDS`). */
    actionKind: p.text("action_kind").notNull(),
    /** What kind of stored result the subject is (`AI_EXECUTION_SUBJECTS`). */
    subjectType: p
      .text("subject_type")
      .$type<AIExecutionSubjectType>()
      .notNull(),
    /** The stored result's id. */
    subjectId: p.text("subject_id").notNull(),
    /**
     * The chat the result is stored with, while it exists: the chat's
     * deletion clears it, which makes the record sweepable.
     */
    chatThreadId: safeUuid<"chatThread">("chat_thread_id").references(
      () => chatThreads.id,
      { onDelete: "set null" },
    ),
    /**
     * The skill proposal the result is stored as, while it exists: the
     * proposal's deletion clears it, which makes the record sweepable.
     */
    agentSkillProposalId: safeUuid<"agentSkillProposal">(
      "agent_skill_proposal_id",
    ),
    /** Where the answer came from: the member's computer or stella's cloud. */
    target: p.text({ enum: AI_EXECUTION_TARGETS }).notNull(),
    /** The coding-agent harness that answered on the computer. */
    harness: p.text().$type<AgentHarness>(),
    /** The model that answered, as its runner or provider named it. */
    model: p.text().notNull(),
    /** The member's computer that answered. */
    desktopId: p.text("desktop_id"),
    /** The runner run that carried the answer. */
    runId: p.text("run_id"),
    /** Why the computer did not answer, for a cloud answer. */
    fallbackReason: p.text("fallback_reason"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "ai_execution_records_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .index("ai_execution_records_subject_idx")
      .on(table.organizationId, table.subjectType, table.subjectId),
    p.index("ai_execution_records_workspace_idx").on(table.workspaceId),
    p
      .index("ai_execution_records_org_created_idx")
      .on(table.organizationId, table.createdAt),
    p.index("ai_execution_records_chat_thread_idx").on(table.chatThreadId),
    p
      .foreignKey({
        columns: [table.agentSkillProposalId],
        foreignColumns: [agentSkillProposals.id],
        name: "ai_execution_records_agent_skill_proposal_fk",
      })
      .onDelete("set null"),
    p
      .index("ai_execution_records_agent_skill_proposal_idx")
      .on(table.agentSkillProposalId),
    // The sweep reads records past the window, then keeps those still needed.
    p.index("ai_execution_records_created_idx").on(table.createdAt),
    p.check(
      "ai_execution_records_target_check",
      sql`${table.target} IN (${TARGET_SQL_VALUES})`,
    ),
    // A subject's link names that subject, until it is deleted.
    p.check(
      "ai_execution_records_agent_skill_proposal_check",
      sql`${table.agentSkillProposalId} IS NULL OR (${table.subjectType} = 'skill_proposal' AND ${table.agentSkillProposalId}::text = ${table.subjectId})`,
    ),
    p.check(
      "ai_execution_records_chat_thread_check",
      sql`${table.chatThreadId} IS NULL OR (${table.subjectType} = 'chat_thread' AND ${table.chatThreadId}::text = ${table.subjectId})`,
    ),
    // A computer's answer names its desktop, harness and run; a cloud answer
    // names why the computer did not take it, and nothing of a computer.
    p.check(
      "ai_execution_records_target_fields_check",
      sql`(
        (${table.target} = 'desktop'
          AND ${table.harness} IS NOT NULL
          AND ${table.desktopId} IS NOT NULL
          AND ${table.runId} IS NOT NULL
          AND ${table.fallbackReason} IS NULL)
        OR (${table.target} = 'cloud'
          AND ${table.harness} IS NULL
          AND ${table.desktopId} IS NULL
          AND ${table.runId} IS NULL
          AND ${table.fallbackReason} IS NOT NULL)
      )`,
    ),
    p.pgPolicy("ai_execution_records_owner", {
      for: "all",
      to: "public",
      using: OWNER_CONDITION,
      withCheck: OWNER_CONDITION,
    }),
    ...organizationOptionalWorkspacePolicies("ai_execution_records"),
  ],
);
