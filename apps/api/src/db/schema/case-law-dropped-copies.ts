import { inArray } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  caseLawIngestionOnlyPolicies,
  safeUuid,
  sql,
  timestamptz,
} from "./common";

/** The stored files a case-law row can name. */
export const CASE_LAW_DROPPED_COPY_KINDS = [
  "text",
  "sections",
  "ast",
  "raw",
  "parsed-raw",
  /** An attachment's document. */
  "body",
] as const;

/**
 * Set when an erasure asks for the object, and until it is removed. While a
 * save that may still come is looked for, `owedSince` is the next look.
 */
const removalOwed = {
  owedSince: timestamptz("owed_since"),
  nextAttemptAt: timestamptz("next_attempt_at"),
  attemptCount: p.integer("attempt_count").default(0).notNull(),
};

/**
 * Stored objects a decision, its publisher identities, its supplements and
 * its attachments no longer name: a replacement, a replay or a repair pointed
 * the row elsewhere, or the row left. Written only by owner-run triggers
 * (migration `20261223140000_case_law_dropped_copies`).
 *
 * An erasure takes the rows of its decision: a packed address becomes a
 * tombstone in the same commit, a standalone object is owed a removal and
 * keeps its row until it is gone. No foreign key: the record outlives the row
 * it came from. A supplement and an attachment may have no decision yet, so
 * the publisher's document id finds them as well.
 */
export const caseLawDroppedCopies = p.pgTable(
  "case_law_dropped_copies",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    decisionId: safeUuid<"caseLawDecision">("decision_id"),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p.varchar("source_document_id", { length: 256 }),
    /**
     * The source of the decision a publisher document joined. Read as a
     * standalone address is dropped: by the removal the decision may be gone.
     */
    hostSourceId: safeUuid<"caseLawSource">("host_source_id"),
    kind: p
      .varchar({ length: 16, enum: CASE_LAW_DROPPED_COPY_KINDS })
      .notNull(),
    address: p.varchar({ length: 512 }).notNull(),
    droppedAt: timestamptz("dropped_at").defaultNow().notNull(),
    ...removalOwed,
  },
  (t) => [
    p.index("case_law_dropped_copies_decision_idx").on(t.decisionId),
    p
      .index("case_law_dropped_copies_document_idx")
      .on(t.sourceId, t.sourceDocumentId),
    p
      .index("case_law_dropped_copies_due_idx")
      .on(t.nextAttemptAt, t.id)
      .where(sql`${t.nextAttemptAt} IS NOT NULL`),
    p.check(
      "case_law_dropped_copies_kind_values",
      inArray(
        t.kind,
        CASE_LAW_DROPPED_COPY_KINDS.map((kind) => sql.raw(`'${kind}'`)),
      ),
    ),
    p.check(
      "case_law_dropped_copies_owed_whole",
      sql`(${t.owedSince} IS NULL) = (${t.nextAttemptAt} IS NULL)`,
    ),
    p.check(
      "case_law_dropped_copies_attempts_nonnegative",
      sql`${t.attemptCount} >= 0`,
    ),
    // Forced row security binds the owner's trigger functions as well.
    p.pgPolicy("case_law_dropped_copy_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Which saved states of a replacing load hold a decision's former row. The
 * load commits the rows before it uploads the object, so an object that was
 * stored is always known here; the reverse may not hold.
 */
export const caseLawSavedStates = p.pgTable(
  "case_law_saved_states",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    saveKey: p.varchar("save_key", { length: 512 }).notNull(),
    savedAt: timestamptz("saved_at").defaultNow().notNull(),
    ...removalOwed,
  },
  (t) => [
    p.primaryKey({
      name: "case_law_saved_states_pk",
      columns: [t.decisionId, t.saveKey],
    }),
    p
      .index("case_law_saved_states_due_idx")
      .on(t.nextAttemptAt, t.decisionId, t.saveKey)
      .where(sql`${t.nextAttemptAt} IS NOT NULL`),
    p
      .index("case_law_saved_states_saved_idx")
      .on(t.savedAt)
      .where(sql`${t.nextAttemptAt} IS NULL`),
    p.check(
      "case_law_saved_states_owed_whole",
      sql`(${t.owedSince} IS NULL) = (${t.nextAttemptAt} IS NULL)`,
    ),
    p.check(
      "case_law_saved_states_attempts_nonnegative",
      sql`${t.attemptCount} >= 0`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
