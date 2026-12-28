import { panic } from "better-result";
import * as p from "drizzle-orm/pg-core";

import { LIST_PURPOSES } from "@stll/api-contract/list-purposes";
import { LIST_SOURCE_KINDS } from "@stll/api-contract/list-source-kinds";
import {
  type ReadsExactly,
  REVIEW_DECISION,
  type ReviewDecision,
} from "@stll/api-contract/review-decision";

import { timestamptz } from "@/api/db/columns";
import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";
import { ENTITY_PRIORITIES, TASK_STATUSES } from "@/api/lib/entity-constants";

import {
  FACT_CONFIDENCES,
  FACT_DATE_PRECISIONS,
  FACT_DETAIL_LIMITS,
  FACT_SCORING,
} from "../../lib/lists/fact-details";
import {
  LIST_GENERATION_PRODUCERS,
  LIST_GENERATION_RUN_ERROR_CODES,
} from "../../lib/lists/generation/contract";
import type { LegalListSourceLocator } from "../../lib/lists/types";
import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  jsonb,
  LIST_ITEM_TYPES,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stella,
  user,
  workspaceCheck,
  wsPolicies,
  wsRecordedOrganizationPolicies,
} from "./common";
import type { SafeId } from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";
import { properties } from "./properties";

const toNonEmptyEnum = <T extends string>(
  values: readonly T[],
): [T, ...T[]] => {
  const first = values[0];
  if (first === undefined) {
    panic("Database enum values must not be empty");
  }
  return [first, ...values.slice(1)];
};

export const LEGAL_LIST_STATUSES = ["active", "archived"] as const;
export type LegalListStatus = (typeof LEGAL_LIST_STATUSES)[number];

export const LEGAL_LIST_ITEM_REVIEW_STATUSES = [
  "unreviewed",
  "in_review",
  "verified",
  "changes_requested",
  "rejected",
] as const;
export type LegalListItemReviewStatus =
  (typeof LEGAL_LIST_ITEM_REVIEW_STATUSES)[number];

export const LEGAL_LIST_SOURCE_VERIFICATION_STATUSES = [
  "unverified",
  "verified",
  "rejected",
] as const;
export type LegalListSourceVerificationStatus =
  (typeof LEGAL_LIST_SOURCE_VERIFICATION_STATUSES)[number];

export const LEGAL_LIST_GENERATION_STATUSES = [
  "queued",
  "running",
  "review",
  "committed",
  "failed",
  "cancelled",
] as const;
export type LegalListGenerationStatus =
  (typeof LEGAL_LIST_GENERATION_STATUSES)[number];

export const LEGAL_LIST_GENERATION_CANDIDATE_STATUSES = [
  "pending",
  "accepting",
  "accepted",
  "rejected",
] as const;
export type LegalListGenerationCandidateStatus =
  (typeof LEGAL_LIST_GENERATION_CANDIDATE_STATUSES)[number];

export const LEGAL_LIST_REVIEW_DECISIONS = [
  "verified",
  "changes_requested",
  "rejected",
] as const;
export type LegalListReviewDecision =
  (typeof LEGAL_LIST_REVIEW_DECISIONS)[number];

// What each list status means in the shared review vocabulary is the
// owner's (`REVIEW_STATUS_DECISION`), and it reads exactly these.
true satisfies ReadsExactly<"listItem", LegalListReviewDecision>;
true satisfies ReadsExactly<
  "listItemSource",
  LegalListSourceVerificationStatus
>;
true satisfies ReadsExactly<
  "listGenerationCandidate",
  LegalListGenerationCandidateStatus
>;

const LEGAL_LIST_STATUS_SQL_VALUES = LEGAL_LIST_STATUSES.map((status) =>
  sql.raw(`'${status}'`),
);

const LIST_PURPOSE_SQL_VALUES = LIST_PURPOSES.map((purpose) =>
  sql.raw(`'${purpose}'`),
);

const LEGAL_LIST_ITEM_REVIEW_STATUS_SQL_VALUES =
  LEGAL_LIST_ITEM_REVIEW_STATUSES.map((status) => sql.raw(`'${status}'`));

const LEGAL_LIST_SOURCE_VERIFICATION_STATUS_SQL_VALUES =
  LEGAL_LIST_SOURCE_VERIFICATION_STATUSES.map((status) =>
    sql.raw(`'${status}'`),
  );
const REVIEW_DECISION_SQL_VALUES = REVIEW_DECISION.map((decision) =>
  sql.raw(`'${decision}'`),
);

const LEGAL_LIST_GENERATION_STATUS_SQL_VALUES =
  LEGAL_LIST_GENERATION_STATUSES.map((status) => sql.raw(`'${status}'`));

const LEGAL_LIST_GENERATION_CANDIDATE_STATUS_SQL_VALUES =
  LEGAL_LIST_GENERATION_CANDIDATE_STATUSES.map((status) =>
    sql.raw(`'${status}'`),
  );

const LIST_GENERATION_PRODUCER_SQL_VALUES = LIST_GENERATION_PRODUCERS.map(
  (producer) => sql.raw(`'${producer}'`),
);

const LIST_GENERATION_RUN_ERROR_CODE_SQL_VALUES =
  LIST_GENERATION_RUN_ERROR_CODES.map((code) => sql.raw(`'${code}'`));

const LEGAL_LIST_REVIEW_DECISION_SQL_VALUES = LEGAL_LIST_REVIEW_DECISIONS.map(
  (decision) => sql.raw(`'${decision}'`),
);

const LIST_ITEM_TYPE_SQL_VALUES = LIST_ITEM_TYPES.map((itemType) =>
  sql.raw(`'${itemType}'`),
);

const FACT_CONFIDENCE_SQL_VALUES = FACT_CONFIDENCES.map((confidence) =>
  sql.raw(`'${confidence}'`),
);

const SOURCE_KIND_SQL_VALUES = LIST_SOURCE_KINDS.map((kind) =>
  sql.raw(`'${kind}'`),
);

const FACT_SCORING_SQL_VALUES = FACT_SCORING.map((scoring) =>
  sql.raw(`'${scoring}'`),
);

const FACT_DATE_PRECISION_SQL_VALUES = FACT_DATE_PRECISIONS.map((precision) =>
  sql.raw(`'${precision}'`),
);

const TASK_STATUS_SQL_VALUES = TASK_STATUSES.map((status) =>
  sql.raw(`'${status}'`),
);

const ENTITY_PRIORITY_SQL_VALUES = ENTITY_PRIORITIES.map((priority) =>
  sql.raw(`'${priority}'`),
);

export type LegalListSampleCase = {
  documentEntityId: SafeId<"entity">;
  fileFieldId: SafeId<"field">;
  /** The sample facts; the receipt is stale once any is no longer an item. */
  factEntityIds: SafeId<"entity">[];
};

export const legalLists = p.pgTable(
  "legal_lists",
  {
    id: pUuid<"legalList">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 256 }).notNull(),
    description: p.text(),
    /** What the list was made for; null when nobody recorded it, as on every
     *  list made before this column. */
    purpose: p.text("purpose", { enum: LIST_PURPOSES }),
    /** Receipt of the atomically loaded AVT sample; independent of its name. */
    sampleCase: jsonb("sample_case").$type<LegalListSampleCase>(),
    status: p
      .text("status", { enum: LEGAL_LIST_STATUSES })
      .notNull()
      .default("active"),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.unique("legal_lists_id_ws_unq").on(table.id, table.workspaceId),
    p
      .uniqueIndex("legal_lists_sample_workspace_uidx")
      .on(table.workspaceId)
      .where(sql`${table.sampleCase} IS NOT NULL`),
    p.check(
      "legal_lists_status_check",
      sql`${table.status} in (${sql.join(LEGAL_LIST_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_lists_purpose_check",
      sql`${table.purpose} in (${sql.join(LIST_PURPOSE_SQL_VALUES, sql`, `)})`,
    ),
    p
      .index("legal_lists_workspace_status_created_idx")
      .on(table.workspaceId, table.status, table.createdAt, table.id),
    ...wsPolicies({ columns: table }),
  ],
);

export const legalListSections = p.pgTable(
  "legal_list_sections",
  {
    id: pUuid<"legalListSection">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    name: p.varchar({ length: 256 }).notNull(),
    position: p.varchar({ length: 64 }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "legal_list_sections_list_fk",
        columns: [table.listId, table.workspaceId],
        foreignColumns: [legalLists.id, legalLists.workspaceId],
      })
      .onDelete("cascade"),
    p
      .unique("legal_list_sections_id_list_ws_unq")
      .on(table.id, table.listId, table.workspaceId),
    p
      .index("legal_list_sections_list_position_idx")
      .on(table.workspaceId, table.listId, table.position, table.id),
    ...wsPolicies({ columns: table }),
  ],
);

export const legalListColumns = p.pgTable(
  "legal_list_columns",
  {
    id: pUuid<"legalListColumn">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    propertyId: safeUuid<"property">("property_id").notNull(),
    position: p.integer().notNull(),
    required: p.boolean().notNull().default(false),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "legal_list_columns_list_fk",
        columns: [table.listId, table.workspaceId],
        foreignColumns: [legalLists.id, legalLists.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_columns_property_fk",
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("legal_list_columns_list_property_uidx")
      .on(table.listId, table.propertyId),
    p
      .index("legal_list_columns_list_position_idx")
      .on(table.workspaceId, table.listId, table.position, table.id),
    ...wsPolicies({ columns: table }),
  ],
);

export const legalListItems = p.pgTable(
  "legal_list_items",
  {
    ...entityFeatureGateColumns(),
    entityId: safeUuid<"entity">("entity_id").primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    sectionId: safeUuid<"legalListSection">("section_id"),
    position: p.varchar({ length: 64 }).notNull(),
    description: p.text(),
    reviewStatus: p
      .text("review_status", { enum: LEGAL_LIST_ITEM_REVIEW_STATUSES })
      .notNull()
      .default("unreviewed"),
    addedBy: p.text("added_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "legal_list_items_entity_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_items_list_fk",
        columns: [table.listId, table.workspaceId],
        foreignColumns: [legalLists.id, legalLists.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_items_section_fk",
        columns: [table.sectionId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListSections.id,
          legalListSections.listId,
          legalListSections.workspaceId,
        ],
      })
      .onDelete("restrict"),
    p
      .unique("legal_list_items_entity_list_ws_unq")
      .on(table.entityId, table.listId, table.workspaceId),
    p
      .index("legal_list_items_list_section_position_idx")
      .on(
        table.workspaceId,
        table.listId,
        table.sectionId,
        table.position,
        table.entityId,
      ),
    p
      .index("legal_list_items_list_review_idx")
      .on(table.workspaceId, table.listId, table.reviewStatus, table.entityId),
    p.check(
      "legal_list_items_review_status_check",
      sql`${table.reviewStatus} in (${sql.join(LEGAL_LIST_ITEM_REVIEW_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

/**
 * Evidential detail of a fact item, one row per fact. The fact's wording is
 * the item entity's name and its provenance is `legal_list_item_sources`;
 * this row says when it happened, what carries it, and how far its meaning
 * can be relied on. Only `fact` items carry one (checked by the handler: the
 * item type lives on `entities`).
 */
export const legalListFactDetails = p.pgTable(
  "legal_list_fact_details",
  {
    ...entityFeatureGateColumns(),
    itemEntityId: safeUuid<"entity">("item_entity_id").primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    occurredOn: p.date("occurred_on", { mode: "string" }),
    occurredOnPrecision: p.text("occurred_on_precision", {
      enum: FACT_DATE_PRECISIONS,
    }),
    evidenceKind: p.varchar("evidence_kind", {
      length: FACT_DETAIL_LIMITS.EVIDENCE_KIND_MAX,
    }),
    medium: p.varchar({ length: FACT_DETAIL_LIMITS.MEDIUM_MAX }),
    // Null means the interpretive confidence has not been stated.
    confidence: p.text("confidence", { enum: FACT_CONFIDENCES }),
    // Set only where the meaning is genuinely contested; its presence is what
    // makes a claim citing this fact need a human.
    interpretationNote: p.varchar("interpretation_note", {
      length: FACT_DETAIL_LIMITS.INTERPRETATION_NOTE_MAX,
    }),
    scoring: p
      .text("scoring", { enum: FACT_SCORING })
      .notNull()
      .default("included"),
    updatedBy: p.text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.itemEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_fact_details_item_fk",
        columns: [table.itemEntityId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListItems.entityId,
          legalListItems.listId,
          legalListItems.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_fact_details_list_idx")
      .on(table.workspaceId, table.listId, table.itemEntityId),
    p.check(
      "legal_list_fact_details_confidence_check",
      sql`${table.confidence} in (${sql.join(FACT_CONFIDENCE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_fact_details_scoring_check",
      sql`${table.scoring} in (${sql.join(FACT_SCORING_SQL_VALUES, sql`, `)})`,
    ),
    // A partial date is stored as its first day, so July 2021 has exactly
    // one spelling and two facts about the same month compare equal.
    p.check(
      "legal_list_fact_details_occurred_on_canonical_check",
      sql`${table.occurredOnPrecision} is null or ${table.occurredOnPrecision} = 'day' or (extract(day from ${table.occurredOn}) = 1 and (${table.occurredOnPrecision} = 'month' or extract(month from ${table.occurredOn}) = 1))`,
    ),
    // A date and its precision are one value stated in two columns.
    p.check(
      "legal_list_fact_details_occurred_on_check",
      sql`(${table.occurredOn} is null) = (${table.occurredOnPrecision} is null) and (${table.occurredOnPrecision} is null or ${table.occurredOnPrecision} in (${sql.join(FACT_DATE_PRECISION_SQL_VALUES, sql`, `)}))`,
    ),
    p.pgPolicy("legal_list_fact_details_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_fact_details'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_fact_details'::regclass)`,
    }),
    ...wsPolicies({ columns: table }),
  ],
);

export const legalListItemSources = p.pgTable(
  "legal_list_item_sources",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"legalListItemSource">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    itemEntityId: safeUuid<"entity">("item_entity_id").notNull(),
    sourceEntityId: safeUuid<"entity">("source_entity_id").notNull(),
    sourceEntityVersionId: safeUuid<"entityVersion">(
      "source_entity_version_id",
    ).notNull(),
    locator: jsonb().$type<LegalListSourceLocator>().notNull(),
    quote: p.text(),
    verificationStatus: p
      .text("verification_status", {
        enum: LEGAL_LIST_SOURCE_VERIFICATION_STATUSES,
      })
      .notNull()
      .default("unverified"),
    verifiedBy: p.text("verified_by").references(() => user.id, {
      onDelete: "set null",
    }),
    verifiedAt: timestamptz("verified_at"),
    createdBy: p.text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.itemEntityId, { target: "entities", kind: "owned-content" }],
        [
          table.sourceEntityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.sourceEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_item_sources_item_fk",
        columns: [table.itemEntityId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListItems.entityId,
          legalListItems.listId,
          legalListItems.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_item_sources_version_fk",
        columns: [
          table.sourceEntityVersionId,
          table.sourceEntityId,
          table.workspaceId,
        ],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "legal_list_item_sources_verification_status_check",
      sql`${table.verificationStatus} in (${sql.join(LEGAL_LIST_SOURCE_VERIFICATION_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p
      .foreignKey({
        name: "legal_list_item_sources_source_entity_fk",
        columns: [table.sourceEntityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_item_sources_item_created_idx")
      .on(table.workspaceId, table.itemEntityId, table.createdAt, table.id),
    p
      .index("legal_list_item_sources_source_version_idx")
      .on(table.workspaceId, table.sourceEntityVersionId, table.id),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceCheck,
    }),
    p.pgPolicy("workspace_update", {
      for: "update",
      to: stella,
      using: workspaceCheck,
      withCheck: workspaceCheck,
    }),
    p.pgPolicy("legal_list_item_sources_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_item_sources'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_item_sources'::regclass)`,
    }),
    p.pgPolicy("legal_list_item_sources_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
    p
      .index("legal_list_item_sources_ef_source_entity_id_idx")
      .on(table.workspaceId, table.sourceEntityId),
  ],
);

/** Immutable history of human verification decisions for a list source. */
export const legalListItemSourceDecisions = p.pgTable(
  "legal_list_item_source_decisions",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"legalListItemSourceDecision">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    sourceId: safeUuid<"legalListItemSource">("source_id").notNull(),
    decision: p.text("decision").$type<ReviewDecision | null>(),
    reason: p.text("reason"),
    actorId: p
      .text("actor_id")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`clock_timestamp()`),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [
          table.sourceId,
          { kind: "owned-by-parent", parent: legalListItemSources },
        ],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_item_source_decisions_source_fk",
        columns: [table.sourceId],
        foreignColumns: [legalListItemSources.id],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_item_source_decisions_source_created_idx")
      .on(table.sourceId, table.createdAt),
    p.check(
      "legal_list_item_source_decisions_decision_check",
      sql`${table.decision} IN (${sql.join(REVIEW_DECISION_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_item_source_decisions_reason_length_check",
      sql`char_length(${table.reason}) <= 2000`,
    ),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      // The foreign key checks only the source's id: the source must also be
      // in the event's workspace, or one workspace could write another's
      // history. Outer columns are named by table, since both have them.
      withCheck: sql`(${workspaceCheck}) AND EXISTS (
        SELECT 1 FROM public.legal_list_item_sources decided_source
        WHERE decided_source.id = legal_list_item_source_decisions.source_id
          AND decided_source.workspace_id = legal_list_item_source_decisions.workspace_id
      )`,
    }),
    p.pgPolicy("legal_list_item_source_decisions_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_item_source_decisions'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_item_source_decisions'::regclass)`,
    }),
    p.pgPolicy("legal_list_item_source_decisions_no_update", {
      as: "restrictive",
      for: "update",
      to: stella,
      using: sql`false`,
    }),
    p.pgPolicy("legal_list_item_source_decisions_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
  ],
);

/**
 * What a document is to one list's facts, as a reviewer classified it: a
 * record of what happened or a person's account of it. One row per document
 * a reviewer has classified on the list; every source of the list citing
 * the document inherits its kind, and an unclassified document is
 * `document` (`lib/lists/source-kind.ts`). Kept per list because the
 * classification is part of one evidence list's method, not a property of
 * the file.
 */
export const legalListSourceDocuments = p.pgTable(
  "legal_list_source_documents",
  {
    ...entityFeatureGateColumns(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    documentEntityId: safeUuid<"entity">("document_entity_id").notNull(),
    sourceKind: p.text("source_kind", { enum: LIST_SOURCE_KINDS }).notNull(),
    updatedBy: p.text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "legal_list_source_documents_pkey",
      columns: [table.listId, table.documentEntityId],
    }),
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "legal_list_source_documents_list_fk",
        columns: [table.listId, table.workspaceId],
        foreignColumns: [legalLists.id, legalLists.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_source_documents_document_fk",
        columns: [table.documentEntityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p.check(
      "legal_list_source_documents_source_kind_check",
      sql`${table.sourceKind} in (${sql.join(SOURCE_KIND_SQL_VALUES, sql`, `)})`,
    ),
    p.pgPolicy("legal_list_source_documents_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_source_documents'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_list_source_documents'::regclass)`,
    }),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.documentEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    p
      .index("legal_list_source_documents_ef_document_entity_id_idx")
      .on(table.workspaceId, table.documentEntityId),
  ],
);

export const legalListGenerationRuns = p.pgTable(
  "legal_list_generation_runs",
  {
    id: pUuid<"legalListGenerationRun">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    status: p
      .text("status", { enum: LEGAL_LIST_GENERATION_STATUSES })
      .notNull()
      .default("queued"),
    instruction: p.varchar({ length: 4000 }).notNull(),
    // Who writes the candidates. Only `external` runs accept submitted
    // candidates; only `stella` runs are claimed by the extraction worker.
    producer: p
      .text("producer", { enum: LIST_GENERATION_PRODUCERS })
      .notNull()
      .default("external"),
    // The worker rebuilds its tenant scope from the row, so the organization
    // is recorded rather than looked up. Null only on runs started before it
    // was recorded.
    organizationId: safeOrganizationId("organization_id"),
    // The one item type a `stella` run proposes; external runs may mix types.
    itemType: p.text("item_type", { enum: LIST_ITEM_TYPES }),
    errorCode: p.text("error_code", {
      enum: LIST_GENERATION_RUN_ERROR_CODES,
    }),
    requestedBy: p.text("requested_by").references(() => user.id, {
      onDelete: "set null",
    }),
    error: p.text(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
    startedAt: timestamptz("started_at"),
    completedAt: timestamptz("completed_at"),
  },
  (table) => [
    p
      .foreignKey({
        name: "legal_list_generation_runs_list_fk",
        columns: [table.listId, table.workspaceId],
        foreignColumns: [legalLists.id, legalLists.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_generation_runs_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .unique("legal_list_generation_runs_id_list_ws_unq")
      .on(table.id, table.listId, table.workspaceId),
    p
      .index("legal_list_generation_runs_list_created_idx")
      .on(table.workspaceId, table.listId, table.createdAt, table.id),
    p
      .index("legal_list_generation_runs_status_idx")
      .on(table.workspaceId, table.status, table.createdAt, table.id),
    // The reconciler's keyset walk over unfinished runs stella produces;
    // built online (indexes-legal-list-generation-runs-stella-active-idx).
    p
      .index("legal_list_generation_runs_stella_active_idx")
      .on(table.createdAt, table.id)
      .where(
        sql`${table.producer} = 'stella' AND ${table.status} IN ('queued', 'running')`,
      ),
    p.check(
      "legal_list_generation_runs_status_check",
      sql`${table.status} in (${sql.join(LEGAL_LIST_GENERATION_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_runs_producer_check",
      sql`${table.producer} in (${sql.join(LIST_GENERATION_PRODUCER_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_runs_item_type_check",
      sql`${table.itemType} is null or ${table.itemType} in (${sql.join(LIST_ITEM_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    // A stella run is claimed by a worker that needs its organization and
    // the one item type it proposes.
    p.check(
      "legal_list_generation_runs_stella_shape_check",
      sql`${table.producer} = 'external' or (${table.organizationId} is not null and ${table.itemType} is not null)`,
    ),
    // A failed stella run says why; nothing else carries a code.
    p.check(
      "legal_list_generation_runs_error_code_check",
      sql`(${table.errorCode} is null or (${table.status} = 'failed' and ${table.errorCode} in (${sql.join(LIST_GENERATION_RUN_ERROR_CODE_SQL_VALUES, sql`, `)}))) and (${table.producer} = 'external' or (${table.status} = 'failed') = (${table.errorCode} is not null))`,
    ),
    // Runs started before the organization was recorded carry none.
    ...wsRecordedOrganizationPolicies(),
  ],
);

export const legalListGenerationSources = p.pgTable(
  "legal_list_generation_sources",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"legalListGenerationSource">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    runId: safeUuid<"legalListGenerationRun">("run_id").notNull(),
    sourceEntityId: safeUuid<"entity">("source_entity_id").notNull(),
    sourceEntityVersionId: safeUuid<"entityVersion">(
      "source_entity_version_id",
    ).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [
          table.sourceEntityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.sourceEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_generation_sources_run_fk",
        columns: [table.runId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListGenerationRuns.id,
          legalListGenerationRuns.listId,
          legalListGenerationRuns.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_generation_sources_version_fk",
        columns: [
          table.sourceEntityVersionId,
          table.sourceEntityId,
          table.workspaceId,
        ],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_generation_sources_entity_fk",
        columns: [table.sourceEntityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("legal_list_generation_sources_run_entity_uidx")
      .on(table.runId, table.sourceEntityId),
    p
      .index("legal_list_generation_sources_run_idx")
      .on(table.workspaceId, table.runId, table.id),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceCheck,
    }),
    p.pgPolicy("legal_list_generation_sources_no_update", {
      as: "restrictive",
      for: "update",
      to: stella,
      using: sql`false`,
    }),
    p.pgPolicy("legal_list_generation_sources_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
    p
      .index("legal_list_generation_sources_ef_source_entity_id_idx")
      .on(table.workspaceId, table.sourceEntityId),
    p
      .index("legal_list_generation_sources_ef_source_entity_version_id_idx")
      .on(table.workspaceId, table.sourceEntityVersionId),
  ],
);

export const legalListGenerationCandidates = p.pgTable(
  "legal_list_generation_candidates",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"legalListGenerationCandidate">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    runId: safeUuid<"legalListGenerationRun">("run_id").notNull(),
    position: p.integer().notNull(),
    name: p.varchar({ length: 2000 }).notNull(),
    description: p.text(),
    itemType: p.text("item_type", { enum: LIST_ITEM_TYPES }).notNull(),
    itemStatus: p.text("item_status", {
      enum: toNonEmptyEnum(TASK_STATUSES),
    }),
    priority: p.text("priority", {
      enum: toNonEmptyEnum(ENTITY_PRIORITIES),
    }),
    dueDate: p.date("due_date", { mode: "string" }),
    suggestedAssigneeUserIds: jsonb("suggested_assignee_user_ids")
      .$type<SafeId<"user">[]>()
      .notNull()
      .default([]),
    // The proposed `legal_list_fact_details` of a fact candidate, written
    // onto the item when it is accepted. Same columns and checks; all null
    // on other item types.
    occurredOn: p.date("occurred_on", { mode: "string" }),
    occurredOnPrecision: p.text("occurred_on_precision", {
      enum: FACT_DATE_PRECISIONS,
    }),
    evidenceKind: p.varchar("evidence_kind", {
      length: FACT_DETAIL_LIMITS.EVIDENCE_KIND_MAX,
    }),
    medium: p.varchar({ length: FACT_DETAIL_LIMITS.MEDIUM_MAX }),
    confidence: p.text("confidence", { enum: FACT_CONFIDENCES }),
    interpretationNote: p.varchar("interpretation_note", {
      length: FACT_DETAIL_LIMITS.INTERPRETATION_NOTE_MAX,
    }),
    // Null means not stated; acceptance then writes `included`.
    scoring: p.text("scoring", { enum: FACT_SCORING }),
    status: p
      .text("status", { enum: LEGAL_LIST_GENERATION_CANDIDATE_STATUSES })
      .notNull()
      .default("pending"),
    acceptedEntityId: safeUuid<"entity">("accepted_entity_id"),
    acceptedEntityWorkspaceId: safeWorkspaceId("accepted_entity_workspace_id"),
    reservedEntityId: safeUuid<"entity">("reserved_entity_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "legal_list_generation_candidates_run_fk",
        columns: [table.runId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListGenerationRuns.id,
          legalListGenerationRuns.listId,
          legalListGenerationRuns.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_gen_candidates_accepted_entity_fk",
        columns: [table.acceptedEntityId, table.acceptedEntityWorkspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("set null"),
    p
      .unique("legal_list_gen_candidates_id_run_list_ws_unq")
      .on(table.id, table.runId, table.listId, table.workspaceId),
    p
      .uniqueIndex("legal_list_generation_candidates_run_position_uidx")
      .on(table.runId, table.position),
    p
      .index("legal_list_generation_candidates_run_status_idx")
      .on(
        table.workspaceId,
        table.runId,
        table.status,
        table.position,
        table.id,
      ),
    p.check(
      "legal_list_generation_candidates_item_type_check",
      sql`${table.itemType} in (${sql.join(LIST_ITEM_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_item_status_check",
      sql`${table.itemStatus} is null or ${table.itemStatus} in (${sql.join(TASK_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_priority_check",
      sql`${table.priority} is null or ${table.priority} in (${sql.join(ENTITY_PRIORITY_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_status_check",
      sql`${table.status} in (${sql.join(LEGAL_LIST_GENERATION_CANDIDATE_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_confidence_check",
      sql`${table.confidence} in (${sql.join(FACT_CONFIDENCE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_scoring_check",
      sql`${table.scoring} in (${sql.join(FACT_SCORING_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "legal_list_generation_candidates_occurred_on_canonical_check",
      sql`${table.occurredOnPrecision} is null or ${table.occurredOnPrecision} = 'day' or (extract(day from ${table.occurredOn}) = 1 and (${table.occurredOnPrecision} = 'month' or extract(month from ${table.occurredOn}) = 1))`,
    ),
    p.check(
      "legal_list_generation_candidates_occurred_on_check",
      sql`(${table.occurredOn} is null) = (${table.occurredOnPrecision} is null) and (${table.occurredOnPrecision} is null or ${table.occurredOnPrecision} in (${sql.join(FACT_DATE_PRECISION_SQL_VALUES, sql`, `)}))`,
    ),
    // Only a fact carries fact details.
    p.check(
      "legal_list_generation_candidates_fact_details_check",
      sql`${table.itemType} = 'fact' or (${table.occurredOn} is null and ${table.evidenceKind} is null and ${table.medium} is null and ${table.confidence} is null and ${table.interpretationNote} is null and ${table.scoring} is null)`,
    ),
    p.check(
      "legal_list_generation_candidates_accepted_entity_scope_check",
      sql`(${table.acceptedEntityId} is null and ${table.acceptedEntityWorkspaceId} is null) or (${table.acceptedEntityId} is not null and ${table.acceptedEntityWorkspaceId} = ${table.workspaceId})`,
    ),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.acceptedEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    p
      .index("legal_list_generation_candidates_ef_accepted_entity_id_idx")
      .on(table.acceptedEntityId),
  ],
);

export const legalListGenerationCandidateSources = p.pgTable(
  "legal_list_generation_candidate_sources",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"legalListGenerationCandidateSource">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    runId: safeUuid<"legalListGenerationRun">("run_id").notNull(),
    candidateId:
      safeUuid<"legalListGenerationCandidate">("candidate_id").notNull(),
    sourceEntityId: safeUuid<"entity">("source_entity_id").notNull(),
    sourceEntityVersionId: safeUuid<"entityVersion">(
      "source_entity_version_id",
    ).notNull(),
    locator: jsonb().$type<LegalListSourceLocator>().notNull(),
    quote: p.text(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [
          table.sourceEntityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.sourceEntityId, { target: "entities", kind: "owned-content" }],
        [
          table.candidateId,
          { kind: "owned-by-parent", parent: legalListGenerationCandidates },
        ],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_candidate_sources_candidate_fk",
        columns: [
          table.candidateId,
          table.runId,
          table.listId,
          table.workspaceId,
        ],
        foreignColumns: [
          legalListGenerationCandidates.id,
          legalListGenerationCandidates.runId,
          legalListGenerationCandidates.listId,
          legalListGenerationCandidates.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_candidate_sources_run_fk",
        columns: [table.runId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListGenerationRuns.id,
          legalListGenerationRuns.listId,
          legalListGenerationRuns.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_candidate_sources_version_fk",
        columns: [
          table.sourceEntityVersionId,
          table.sourceEntityId,
          table.workspaceId,
        ],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legal_list_candidate_sources_entity_fk",
        columns: [table.sourceEntityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_generation_candidate_sources_candidate_idx")
      .on(table.workspaceId, table.candidateId, table.id),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceCheck,
    }),
    p.pgPolicy("legal_list_generation_candidate_sources_no_update", {
      as: "restrictive",
      for: "update",
      to: stella,
      using: sql`false`,
    }),
    p.pgPolicy("legal_list_generation_candidate_sources_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
    p
      .index("legal_list_generation_candidate_sources_ef_source_enti_1530c551")
      .on(table.workspaceId, table.sourceEntityVersionId),
    p
      .index("legal_list_generation_candidate_sources_ef_source_entity_id_idx")
      .on(table.workspaceId, table.sourceEntityId),
  ],
);

export const legalListItemComments = p.pgTable(
  "legal_list_item_comments",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"legalListItemComment">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    itemEntityId: safeUuid<"entity">("item_entity_id").notNull(),
    body: p.varchar({ length: 10_000 }).notNull(),
    authorId: p.text("author_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.itemEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_item_comments_item_fk",
        columns: [table.itemEntityId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListItems.entityId,
          legalListItems.listId,
          legalListItems.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_item_comments_item_created_idx")
      .on(table.workspaceId, table.itemEntityId, table.createdAt, table.id),
    ...wsPolicies({ columns: table }),
  ],
);

export const legalListItemReviews = p.pgTable(
  "legal_list_item_reviews",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"legalListItemReview">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    listId: safeUuid<"legalList">("list_id").notNull(),
    itemEntityId: safeUuid<"entity">("item_entity_id").notNull(),
    decision: p
      .text("decision", { enum: LEGAL_LIST_REVIEW_DECISIONS })
      .notNull(),
    note: p.varchar({ length: 10_000 }),
    reviewerId: p.text("reviewer_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.itemEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    ),
    p
      .foreignKey({
        name: "legal_list_item_reviews_item_fk",
        columns: [table.itemEntityId, table.listId, table.workspaceId],
        foreignColumns: [
          legalListItems.entityId,
          legalListItems.listId,
          legalListItems.workspaceId,
        ],
      })
      .onDelete("cascade"),
    p
      .index("legal_list_item_reviews_item_created_idx")
      .on(table.workspaceId, table.itemEntityId, table.createdAt, table.id),
    p.check(
      "legal_list_item_reviews_decision_check",
      sql`${table.decision} in (${sql.join(LEGAL_LIST_REVIEW_DECISION_SQL_VALUES, sql`, `)})`,
    ),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: workspaceCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceCheck,
    }),
    p.pgPolicy("legal_list_item_reviews_no_update", {
      as: "restrictive",
      for: "update",
      to: stella,
      using: sql`false`,
    }),
    p.pgPolicy("legal_list_item_reviews_no_delete", {
      as: "restrictive",
      for: "delete",
      to: stella,
      using: sql`false`,
    }),
  ],
);
