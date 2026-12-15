import * as p from "drizzle-orm/pg-core";

import {
  MATTER_DEADLINE_HOLIDAY_COVERAGES,
  MATTER_DEADLINE_JURISDICTIONS,
  MATTER_DEADLINE_PERIOD_UNITS,
  MATTER_DEADLINE_SOURCE_TYPES,
  MATTER_DEADLINE_STATUSES,
} from "@stll/api-contract/matter-deadlines";
import type { MatterDeadlineShift } from "@stll/api-contract/matter-deadlines";

import {
  jsonb,
  pUuid,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
  wsPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";

const sqlValues = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(", "));

/**
 * A statutory deadline on a matter: the period the deadline engine counted
 * from a trigger date, the provision that sets it, and where it came from (a
 * quoted passage of one document version, or a member's instruction). It is
 * a proposal until a member confirms it; confirming files the matter's
 * deadline task, which then owns the live due date. The computation and its
 * source never change after the row is written.
 */
export const matterDeadlines = p.pgTable(
  "matter_deadlines",
  {
    id: pUuid<"matterDeadline">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** What falls due, in the member's words (for example "Appeal"). */
    label: p.varchar("label", { length: 500 }).notNull(),
    status: p
      .text("status", { enum: MATTER_DEADLINE_STATUSES })
      .notNull()
      .default("proposed"),
    jurisdiction: p
      .varchar("jurisdiction", {
        length: 2,
        enum: MATTER_DEADLINE_JURISDICTIONS,
      })
      .notNull(),
    /** The day the period runs from (excluded from the count). */
    triggerDate: p.date("trigger_date", { mode: "string" }).notNull(),
    periodAmount: p.integer("period_amount").notNull(),
    periodUnit: p
      .text("period_unit", { enum: MATTER_DEADLINE_PERIOD_UNITS })
      .notNull(),
    /** The day the period ends before moving past non-working days. */
    nominalEndDate: p.date("nominal_end_date", { mode: "string" }).notNull(),
    /** The last day of the period, on a working day, as the engine computed it. */
    computedDate: p.date("computed_date", { mode: "string" }).notNull(),
    /** Non-working days the end moved past, from the nominal end onward. */
    shifts: jsonb("shifts").$type<MatterDeadlineShift[]>().notNull(),
    /** The counting rule's statutory basis as the engine states it. */
    ruleSource: p.text("rule_source").notNull(),
    holidayCoverage: p
      .text("holiday_coverage", { enum: MATTER_DEADLINE_HOLIDAY_COVERAGES })
      .notNull(),
    /** Statute of the provision that sets the period; all four or none. */
    provisionStatuteId: p.varchar("provision_statute_id", { length: 512 }),
    provisionId: p.varchar("provision_id", { length: 512 }),
    /** The consolidated version of the provision applied. */
    provisionAppliedVersion: p.date("provision_applied_version", {
      mode: "string",
    }),
    provisionJurisdiction: p.varchar("provision_jurisdiction", { length: 3 }),
    sourceType: p
      .text("source_type", { enum: MATTER_DEADLINE_SOURCE_TYPES })
      .notNull(),
    /** The document quoted; null once that document is deleted. */
    sourceEntityId: safeUuid<"entity">("source_entity_id").references(
      () => entities.id,
      { onDelete: "set null" },
    ),
    /** The document version whose text holds the quote. */
    sourceEntityVersionId: safeUuid<"entityVersion">(
      "source_entity_version_id",
    ),
    /** The quoted passage, kept even after its document is deleted. */
    sourceQuote: p.text("source_quote"),
    /** UTF-16 offset of the quote in the version's text. */
    sourceQuoteStart: p.integer("source_quote_start"),
    /** UTF-16 offset just past the quote in the version's text. */
    sourceQuoteEnd: p.integer("source_quote_end"),
    /** What the member said the deadline is, for an instructed deadline. */
    sourceInstruction: p.text("source_instruction"),
    proposedByUserId: p
      .text("proposed_by_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    proposedAt: timestamptz("proposed_at").notNull().defaultNow(),
    /** Who confirmed or dismissed the proposal. */
    decidedByUserId: p
      .text("decided_by_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamptz("decided_at"),
    /** The deadline task a confirmation filed; deleting it deletes this row. */
    taskEntityId: safeUuid<"entity">("task_entity_id").references(
      () => entities.id,
      { onDelete: "cascade" },
    ),
  },
  (table) => [
    p.foreignKey({
      columns: [table.sourceEntityId, table.workspaceId],
      foreignColumns: [entities.id, entities.workspaceId],
      name: "matter_deadlines_source_entity_workspace_fk",
    }),
    p
      .foreignKey({
        columns: [table.sourceEntityVersionId],
        foreignColumns: [entityVersions.id],
        name: "matter_deadlines_source_version_fk",
      })
      .onDelete("set null"),
    p.foreignKey({
      columns: [table.taskEntityId, table.workspaceId],
      foreignColumns: [entities.id, entities.workspaceId],
      name: "matter_deadlines_task_entity_workspace_fk",
    }),
    p
      .index("matter_deadlines_ws_computed_id_idx")
      .on(table.workspaceId, table.computedDate, table.id),
    p
      .uniqueIndex("matter_deadlines_task_entity_uidx")
      .on(table.taskEntityId)
      .where(sql`${table.taskEntityId} IS NOT NULL`),
    p
      .index("matter_deadlines_source_entity_idx")
      .on(table.sourceEntityId)
      .where(sql`${table.sourceEntityId} IS NOT NULL`),
    p
      .index("matter_deadlines_source_version_idx")
      .on(table.sourceEntityVersionId)
      .where(sql`${table.sourceEntityVersionId} IS NOT NULL`),
    p
      .index("matter_deadlines_proposed_by_idx")
      .on(table.proposedByUserId)
      .where(sql`${table.proposedByUserId} IS NOT NULL`),
    p
      .index("matter_deadlines_decided_by_idx")
      .on(table.decidedByUserId)
      .where(sql`${table.decidedByUserId} IS NOT NULL`),
    p.check(
      "matter_deadlines_status_check",
      sql`${table.status} IN (${sqlValues(MATTER_DEADLINE_STATUSES)})`,
    ),
    p.check(
      "matter_deadlines_jurisdiction_check",
      sql`${table.jurisdiction} IN (${sqlValues(MATTER_DEADLINE_JURISDICTIONS)})`,
    ),
    p.check(
      "matter_deadlines_period_check",
      sql`${table.periodAmount} > 0 AND ${table.periodUnit} IN (${sqlValues(MATTER_DEADLINE_PERIOD_UNITS)})`,
    ),
    p.check(
      "matter_deadlines_dates_check",
      sql`${table.nominalEndDate} >= ${table.triggerDate} AND ${table.computedDate} >= ${table.nominalEndDate}`,
    ),
    p.check(
      "matter_deadlines_holiday_coverage_check",
      sql`${table.holidayCoverage} IN (${sqlValues(MATTER_DEADLINE_HOLIDAY_COVERAGES)})`,
    ),
    p.check(
      "matter_deadlines_provision_check",
      sql`num_nonnulls(${table.provisionStatuteId}, ${table.provisionId}, ${table.provisionAppliedVersion}, ${table.provisionJurisdiction}) IN (0, 4)`,
    ),
    p.check(
      "matter_deadlines_source_check",
      sql`(${table.sourceType} = 'document_excerpt'
        AND ${table.sourceQuote} IS NOT NULL
        AND ${table.sourceQuoteStart} IS NOT NULL
        AND ${table.sourceQuoteEnd} IS NOT NULL
        AND ${table.sourceQuoteStart} >= 0
        AND ${table.sourceQuoteEnd} > ${table.sourceQuoteStart}
        AND ${table.sourceInstruction} IS NULL)
      OR (${table.sourceType} = 'lawyer_instruction'
        AND ${table.sourceInstruction} IS NOT NULL
        AND num_nonnulls(${table.sourceEntityId}, ${table.sourceEntityVersionId}, ${table.sourceQuote}, ${table.sourceQuoteStart}, ${table.sourceQuoteEnd}) = 0)`,
    ),
    p.check(
      "matter_deadlines_decision_check",
      sql`(${table.status} = 'proposed' AND ${table.decidedAt} IS NULL AND ${table.decidedByUserId} IS NULL AND ${table.taskEntityId} IS NULL)
      OR (${table.status} = 'confirmed' AND ${table.decidedAt} IS NOT NULL AND ${table.taskEntityId} IS NOT NULL)
      OR (${table.status} = 'dismissed' AND ${table.decidedAt} IS NOT NULL AND ${table.taskEntityId} IS NULL)`,
    ),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.sourceEntityId, { target: "entities", kind: "context" }],
        [
          table.sourceEntityVersionId,
          { target: "entity_versions", kind: "context" },
        ],
        [table.taskEntityId, { target: "entities", kind: "context" }],
      ]),
    }),
  ],
);
