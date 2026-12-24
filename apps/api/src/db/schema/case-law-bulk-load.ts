import * as p from "drizzle-orm/pg-core";

import { caseLawSources } from "./case-law";
import {
  caseLawIngestionOnlyPolicies,
  jsonb,
  safeUuid,
  sql,
  timestamptz,
} from "./common";

/** A run, extract part or shard name: one key segment of the transform's output. */
const BULK_NAME_LENGTH = 64;
/** An extract name: release tags name extracts, so it is longer than a run name. */
const BULK_EXTRACT_LENGTH = 128;
/** The longest publisher id a decision row stores (`case_law_decisions.source_document_id`). */
export const CASE_LAW_BULK_LOAD_SOURCE_DOCUMENT_ID_LENGTH = 256;

export type BulkShardVersions = {
  manifest: string;
  members: string;
  decisions: string;
  quarantine: string;
};

/**
 * Why a record of a loaded shard did not become a row. The first seven are
 * the pre-check's (`bulk-load/precheck.ts`), read before the chunk's write:
 * six for a key already held, then `field-overlong` for text its rows cannot
 * hold; `row-exists` and `identity-held` are the settled writer's declines, met
 * when another write took the key between the pre-check and the chunk;
 * `quarantined` is the transform's own refusal, kept with its stage and
 * reason. The last six are a replace load's (`bulk-load/replace-chunk.ts`): a
 * decision it does not store, a stored one it may not replace, or one whose
 * new files would lie at addresses readers refuse (`upload-refused`). A
 * payload whose upload reservation ran out is no exception: its chunk commits
 * nothing and is staged again.
 */
export const CASE_LAW_BULK_LOAD_EXCEPTION_KINDS = [
  "stored",
  "redacted",
  "identity-reserved",
  "identity-retired",
  "identity-legacy",
  "slugs-exhausted",
  "field-overlong",
  "row-exists",
  "identity-held",
  "quarantined",
  "not-stored",
  "withdrawn",
  "newer-stored",
  "upload-pending",
  "stored-unreadable",
  "upload-refused",
] as const;
export type CaseLawBulkLoadExceptionKind =
  (typeof CASE_LAW_BULK_LOAD_EXCEPTION_KINDS)[number];

/**
 * What a load does with a shard's decisions: insert the ones nothing stores,
 * or replace the content of the ones already stored.
 */
export const CASE_LAW_BULK_LOAD_WRITES = ["insert", "replace"] as const;
export type CaseLawBulkLoadWrites = (typeof CASE_LAW_BULK_LOAD_WRITES)[number];

/** The shard file a ledger line names: its decisions or its quarantine. */
export const CASE_LAW_BULK_LOAD_LINE_FILES = [
  "decisions",
  "quarantine",
] as const;
export type CaseLawBulkLoadLineFile =
  (typeof CASE_LAW_BULK_LOAD_LINE_FILES)[number];

const sqlValues = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(", "));

/**
 * A bulk load's progress through one shard of the offline transform's
 * output. Opened before the shard's first chunk with the digest of the shard
 * manifest it read, so a resumed load refuses a shard written again since;
 * `nextRecord` counts the shard's decisions, in file order, whose outcome
 * committed (a row or an exception), and moves only in the chunk's own
 * transaction, from the value the chunk started at.
 */
export const caseLawBulkLoadShards = p.pgTable(
  "case_law_bulk_load_shards",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    runId: p.varchar("run_id", { length: BULK_NAME_LENGTH }).notNull(),
    shardId: p.varchar("shard_id", { length: BULK_NAME_LENGTH }).notNull(),
    /** The scope extract the part was cut from. */
    extract: p.varchar({ length: BULK_EXTRACT_LENGTH }).notNull(),
    /** The extract part whose claim admitted the shard. */
    part: p.varchar({ length: BULK_NAME_LENGTH }).notNull(),
    /** SHA-256 of the shard manifest's bytes, as the load first read them. */
    manifestSha256: p.varchar("manifest_sha256", { length: 64 }).notNull(),
    /** Decision lines the manifest states. */
    decisions: p.integer().notNull(),
    /** Quarantine lines the manifest states; recorded when the shard opens. */
    quarantined: p.integer().notNull(),
    /** Decisions, in file order, whose outcome committed. */
    nextRecord: p.integer("next_record").default(0).notNull(),
    /** Of those, the decisions inserted as rows. */
    inserted: p.integer().default(0).notNull(),
    /** What the load does with the shard's decisions, fixed when it opens. */
    writes: p
      .varchar({ length: 16, enum: CASE_LAW_BULK_LOAD_WRITES })
      .default("insert")
      .notNull(),
    /** Of those, the stored decisions whose content was replaced. */
    replaced: p.integer().default(0).notNull(),
    /** Of those, the stored decisions that already held this content. */
    unchanged: p.integer().default(0).notNull(),
    /** Of those, the decisions recorded as exceptions. */
    excepted: p.integer().default(0).notNull(),
    /** When the last decision's outcome committed. */
    loadedAt: timestamptz("loaded_at"),
    /** Verified inventory and location recorded before tagging the output for expiry. */
    finalization: jsonb().$type<{
      location: string;
      manifest: unknown;
      /** Absent on pre-inventory checkpoints. A shared raw pack is never eligible. */
      versions?: BulkShardVersions;
      pack?: "shared" | "disposable";
      /** `restored`: a restore wrote saved states back over this load. */
      outcome?: "retained-unversioned" | "restored";
    }>(),
    /** When the shard's objects were marked loaded for expiry. */
    objectsMarkedAt: timestamptz("objects_marked_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.runId, t.shardId],
      name: "case_law_bulk_load_shards_pk",
    }),
    p
      .foreignKey({
        name: "case_law_bulk_load_shards_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("restrict"),
    p
      .index("case_law_bulk_load_shards_part_idx")
      .on(t.sourceId, t.extract, t.part),
    p.check(
      "case_law_bulk_load_shards_counts",
      sql`${t.decisions} >= 0 AND ${t.quarantined} >= 0
        AND ${t.nextRecord} BETWEEN 0 AND ${t.decisions}
        AND ${t.inserted} >= 0 AND ${t.replaced} >= 0
        AND ${t.unchanged} >= 0 AND ${t.excepted} >= 0
        AND ${t.inserted} + ${t.replaced} + ${t.unchanged} + ${t.excepted} = ${t.nextRecord}`,
    ),
    // A replace load adds no decision, and an insert load changes no stored one.
    p.check(
      "case_law_bulk_load_shards_writes",
      sql`(${t.writes} = 'insert' AND ${t.replaced} = 0 AND ${t.unchanged} = 0)
        OR (${t.writes} = 'replace' AND ${t.inserted} = 0)`,
    ),
    p.check(
      "case_law_bulk_load_shards_loaded",
      sql`(${t.loadedAt} IS NOT NULL) = (${t.nextRecord} = ${t.decisions})`,
    ),
    p.check(
      "case_law_bulk_load_shards_marked",
      sql`${t.objectsMarkedAt} IS NULL OR ${t.loadedAt} IS NOT NULL`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * A record of a loaded shard that did not become a row, kept for the online
 * path: the publisher document it names, why, and the line it was read from.
 * A quarantined record keeps the transform's stage and reason; it may name
 * no publisher document, when the transform could not read one.
 */
export const caseLawBulkLoadExceptions = p.pgTable(
  "case_law_bulk_load_exceptions",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    runId: p.varchar("run_id", { length: BULK_NAME_LENGTH }).notNull(),
    shardId: p.varchar("shard_id", { length: BULK_NAME_LENGTH }).notNull(),
    /** The shard file holding the record. */
    lineFile: p
      .varchar("line_file", {
        length: 16,
        enum: CASE_LAW_BULK_LOAD_LINE_FILES,
      })
      .notNull(),
    /** The record's line in that file, from zero. */
    line: p.integer().notNull(),
    /**
     * The publisher's id of the decision, as long as a decision row stores
     * one; null only for a quarantined record that named none, or one longer
     * than any row's.
     */
    sourceDocumentId: p.varchar("source_document_id", {
      length: CASE_LAW_BULK_LOAD_SOURCE_DOCUMENT_ID_LENGTH,
    }),
    kind: p
      .varchar({ length: 32, enum: CASE_LAW_BULK_LOAD_EXCEPTION_KINDS })
      .notNull(),
    /** The transform step that refused a quarantined record. */
    quarantineStage: p.varchar("quarantine_stage", { length: 16 }),
    /** The refusing error's tag, for a quarantined record. */
    quarantineReason: p.text("quarantine_reason"),
    /** The refusing error's message, for a quarantined record. */
    quarantineMessage: p.text("quarantine_message"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.runId, t.shardId, t.lineFile, t.line],
      name: "case_law_bulk_load_exceptions_pk",
    }),
    p
      .foreignKey({
        name: "case_law_bulk_load_exceptions_shard_fk",
        columns: [t.sourceId, t.runId, t.shardId],
        foreignColumns: [
          caseLawBulkLoadShards.sourceId,
          caseLawBulkLoadShards.runId,
          caseLawBulkLoadShards.shardId,
        ],
      })
      .onDelete("restrict"),
    p
      .index("case_law_bulk_load_exceptions_document_idx")
      .on(t.sourceId, t.sourceDocumentId),
    p.check(
      "case_law_bulk_load_exceptions_kind_values",
      sql`${t.kind} IN (${sqlValues(CASE_LAW_BULK_LOAD_EXCEPTION_KINDS)})`,
    ),
    p.check(
      "case_law_bulk_load_exceptions_line_file_values",
      sql`${t.lineFile} IN (${sqlValues(CASE_LAW_BULK_LOAD_LINE_FILES)})`,
    ),
    p.check("case_law_bulk_load_exceptions_line", sql`${t.line} >= 0`),
    // A quarantine line is a quarantined record and only that; it alone
    // carries a stage and reason, and only it may name no document.
    p.check(
      "case_law_bulk_load_exceptions_quarantine_shape",
      sql`CASE WHEN ${t.lineFile} = 'quarantine'
        THEN ${t.kind} = 'quarantined' AND ${t.quarantineStage} IS NOT NULL AND ${t.quarantineReason} IS NOT NULL AND ${t.quarantineMessage} IS NOT NULL
        ELSE ${t.kind} <> 'quarantined' AND ${t.sourceDocumentId} IS NOT NULL AND ${t.quarantineStage} IS NULL AND ${t.quarantineReason} IS NULL AND ${t.quarantineMessage} IS NULL
        END`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
