import * as p from "drizzle-orm/pg-core";

import {
  SKILL_BLIND_TEST_CONTAMINATIONS,
  SKILL_BLIND_TEST_ERROR_CODES,
  SKILL_BLIND_TEST_STATUSES,
} from "@stll/api-contract/skill-blind-test";
import type {
  SkillBlindTestContamination,
  SkillBlindTestDecision,
  SkillBlindTestErrorCode,
  SkillBlindTestStatus,
} from "@stll/api-contract/skill-blind-test";

import { stateFieldsCheck } from "../state-fields";
import {
  bytea,
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  skillBlindTestPolicies,
  sql,
  timestamptz,
  user,
} from "./common";
import { workspaces } from "./contacts";
import { agentSkills } from "./skills";

const sqlValues = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(", "));

/**
 * One blind test of a skill on a matter, private to its author. Everything
 * that quotes the matter is encrypted, one column pair per step, so a step
 * reads only the columns it may know and a failed test continues from the
 * first step it lacks. A test goes with its matter or at `expires_at`.
 */
export const skillBlindTests = p.pgTable(
  "skill_blind_tests",
  {
    id: pUuid<"skillBlindTest">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    /** Null once the skill is deleted: the next sweep then removes the test,
     *  unless a legal hold keeps it. */
    skillId: safeUuid<"agentSkill">("skill_id").references(
      () => agentSkills.id,
      {
        onDelete: "set null",
      },
    ),
    /** The skill as it was tested; a changed skill is not run further. */
    skillContentHash: p.varchar("skill_content_hash", { length: 64 }).notNull(),
    status: p
      .varchar({ length: 24, enum: SKILL_BLIND_TEST_STATUSES })
      .$type<SkillBlindTestStatus>()
      .notNull(),
    errorCode: p
      .varchar("error_code", {
        length: 32,
        enum: SKILL_BLIND_TEST_ERROR_CODES,
      })
      .$type<SkillBlindTestErrorCode>(),
    contaminations: p
      .text({ enum: SKILL_BLIND_TEST_CONTAMINATIONS })
      .$type<SkillBlindTestContamination>()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    documentCount: p.integer("document_count").notNull(),
    promptVersion: p.integer("prompt_version").notNull(),
    modelRef: p.text("model_ref"),
    /** Usage units the author agreed to before anything ran. */
    confirmedUnits: p.integer("confirmed_units").notNull(),
    /**
     * The worker run that holds the test, from its claim to its last write. A
     * stopped test keeps its holder until the call it was in is over.
     */
    runToken: p.uuid("run_token"),
    /**
     * Tokens counted against the test's ceiling: what each finished call used,
     * and what was set aside for one that reported nothing.
     */
    reservedTokens: p.integer("reserved_tokens").notNull().default(0),
    /** The documents the skill works from. */
    packetCiphertext: bytea("packet_ciphertext").notNull(),
    packetIv: bytea("packet_iv").notNull(),
    /** The document the matter ended in. Never read by a step that answers. */
    outcomeCiphertext: bytea("outcome_ciphertext").notNull(),
    outcomeIv: bytea("outcome_iv").notNull(),
    pointsCiphertext: bytea("points_ciphertext"),
    pointsIv: bytea("points_iv"),
    pointsConfirmedAt: timestamptz("points_confirmed_at"),
    skillAnswerCiphertext: bytea("skill_answer_ciphertext"),
    skillAnswerIv: bytea("skill_answer_iv"),
    plainAnswerCiphertext: bytea("plain_answer_ciphertext"),
    plainAnswerIv: bytea("plain_answer_iv"),
    comparisonCiphertext: bytea("comparison_ciphertext"),
    comparisonIv: bytea("comparison_iv"),
    /** The author's word on a verdict, by point and answer
     *  (`blindTestDecisionKey`); the verdict itself stays. */
    decisions: jsonb()
      .$type<Record<string, SkillBlindTestDecision>>()
      .notNull()
      .default({}),
    startedAt: timestamptz("started_at"),
    finishedAt: timestamptz("finished_at"),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "skill_blind_tests_workspace_organization_fk",
      })
      .onDelete("cascade"),
    // One test at a time per organization: each spends many model calls.
    p
      .uniqueIndex("skill_blind_tests_active_uidx")
      .on(table.organizationId)
      .where(sql`status IN ('queued', 'running')`),
    p
      .index("skill_blind_tests_active_created_idx")
      .on(table.createdAt, table.id)
      .where(sql`status IN ('queued', 'running')`),
    p
      .index("skill_blind_tests_skill_idx")
      .on(table.skillId, table.userId, table.id)
      .where(sql`skill_id IS NOT NULL`),
    p
      .index("skill_blind_tests_skill_deleted_idx")
      .on(table.id)
      .where(sql`skill_id IS NULL`),
    p
      .index("skill_blind_tests_org_user_idx")
      .on(table.organizationId, table.userId, table.id),
    p.index("skill_blind_tests_user_idx").on(table.userId),
    p
      .index("skill_blind_tests_workspace_idx")
      .on(table.workspaceId, table.organizationId),
    p.index("skill_blind_tests_expires_idx").on(table.expiresAt, table.id),
    p.check(
      "skill_blind_tests_status_check",
      sql`${table.status} IN (${sqlValues(SKILL_BLIND_TEST_STATUSES)})`,
    ),
    p.check(
      "skill_blind_tests_error_code_check",
      sql`${table.errorCode} IN (${sqlValues(SKILL_BLIND_TEST_ERROR_CODES)})`,
    ),
    p.check(
      "skill_blind_tests_steps_check",
      sql`num_nulls(${table.pointsCiphertext}, ${table.pointsIv}) <> 1 AND num_nulls(${table.skillAnswerCiphertext}, ${table.skillAnswerIv}) <> 1 AND num_nulls(${table.plainAnswerCiphertext}, ${table.plainAnswerIv}) <> 1 AND num_nulls(${table.comparisonCiphertext}, ${table.comparisonIv}) <> 1`,
    ),
    // No answer exists before the author settled what it is held against.
    p.check(
      "skill_blind_tests_points_first_check",
      sql`${table.pointsConfirmedAt} IS NOT NULL OR num_nonnulls(${table.skillAnswerCiphertext}, ${table.plainAnswerCiphertext}, ${table.comparisonCiphertext}) = 0`,
    ),
    stateFieldsCheck({
      name: "skill_blind_tests_state_fields_check",
      state: table.status,
      rules: {
        queued: { absent: [table.errorCode, table.finishedAt] },
        running: {
          required: [table.startedAt],
          absent: [table.errorCode, table.finishedAt],
        },
        awaiting_points: {
          required: [table.startedAt, table.pointsCiphertext],
          absent: [table.errorCode, table.finishedAt, table.pointsConfirmedAt],
        },
        completed: {
          required: [
            table.finishedAt,
            table.pointsCiphertext,
            table.pointsConfirmedAt,
            table.skillAnswerCiphertext,
            table.plainAnswerCiphertext,
            table.comparisonCiphertext,
          ],
          absent: [table.errorCode],
        },
        // It may have failed before a worker took it.
        failed: { required: [table.errorCode, table.finishedAt] },
        stopped: { required: [table.finishedAt], absent: [table.errorCode] },
      },
    }),
    ...skillBlindTestPolicies(),
  ],
);
