import type { SQLWrapper } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  CORRECTION_NUMBER_KINDS,
  CORRIGENDUM_STATES,
  READING_UNITS,
} from "@stll/api-contract/legislation-corrections";
import type { OtherLanguageReading } from "@stll/api-contract/legislation-corrections";
import {
  LEGISLATION_BINDING_NOT_STATED,
  LEGISLATION_BINDING_STATUSES,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_IDENTITY_MODES,
  LEGISLATION_WINDOW_DISPOSITION_BASES,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import type {
  LegislationBindingStatus,
  LegislationWindowDispositionBasis,
} from "@stll/api-contract/legislation-expression";
import type {
  LegislationApplicabilityDateEntry,
  LegislationValidityEndDateEntry,
} from "@stll/api-contract/legislation-publisher-evidence";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import type { LegislationWordingPublication } from "@stll/api-contract/legislation-wording-publication";
import { STATUTE_SLUG_PATTERN } from "@stll/api-contract/statute-route";
import type { StoredStatuteVersionChanges } from "@stll/api-contract/statute-version-changes";

import type { SafeId } from "@/api/lib/branded-types";
import { packKeyOfPointerSql } from "@/api/lib/legal-search/corpus-pack-pointer-sql";
import {
  LEGISLATION_AMENDMENT_CHANGE_KINDS,
  LEGISLATION_AMENDMENT_EFFECTIVE_TYPES,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import type {
  INLINE_SCRIPT_VERSION,
  LegislationAmendmentChannelObservation,
  LegislationAmendmentChannelSnapshot,
  LegislationAmendmentResolvedEffect,
  LegislationAmendmentStoredCoverage,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { redistributableLegislationSourceFor } from "@/api/lib/legal-search/legislation-redistribution-sql";
import {
  legislationVersionRef,
  notWithdrawn,
} from "@/api/lib/legal-search/legislation-validity-window";

import {
  caseLawIngestionOnlyPolicies,
  corpusSampleReaderPolicies,
  globalCaseLawPolicies,
  isNotNull,
  jsonb,
  namedWorkspacePolicies,
  publicLawReaderPolicies,
  pUuid,
  safeUuid,
  safeWorkspaceId,
  sql,
  stellaPublicLawReader,
  timestamptz,
  tsvector,
  user,
} from "./common";
import type {
  CorpusSourceDescriptor,
  DecisionSection,
  DocumentAst,
  EmptyAst,
} from "./common";
import { workspaces } from "./contacts";
import {
  CORPUS_INDEX_JOB_OPERATION_SQL_VALUES,
  CORPUS_INDEX_JOB_STATUS_SQL_VALUES,
  CORPUS_INDEX_JOB_SUCCEEDED_CHECKS,
  CORPUS_INDEX_JOB_SUCCEEDED_SQL_VALUE,
} from "./corpus-index-jobs";
import type {
  CorpusIndexJobOperation,
  CorpusIndexJobStatus,
} from "./corpus-index-jobs";

/**
 * Lifecycle of a legislative text at a given point in time. The column stays
 * an unnarrowed varchar (the search filter accepts a free-form status string);
 * the CHECK below is what actually constrains the values, from the same
 * declaration every client renders.
 */
const LEGISLATION_DOCUMENT_STATUS_SQL_VALUES =
  LEGISLATION_DOCUMENT_STATUSES.map((status) => sql.raw(`'${status}'`));

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql.raw(","),
  );

/**
 * Disposition and basis, paired: an effective version carries no basis, and
 * every other disposition names why. The IS NOT NULL is not redundant: a
 * CHECK passes on NULL, and `NULL IN (…)` is NULL.
 */
const WINDOW_DISPOSITION_BASIS_PAIRING = sql.join(
  [
    sql.raw(
      "(window_disposition = 'effective' AND window_disposition_basis IS NULL)",
    ),
    ...Object.entries(LEGISLATION_WINDOW_DISPOSITION_BASES).map(
      ([disposition, bases]) =>
        sql`(window_disposition = ${sql.raw(`'${disposition}'`)} AND (window_disposition_basis IS NOT NULL AND window_disposition_basis IN (${sqlValues(bases)})))`,
    ),
  ],
  sql.raw(" OR "),
);

/**
 * The stored publication evidence, exactly one of its two shapes: no missing,
 * extra or mistyped member. The coalesce keeps a malformed value, whose
 * comparisons are NULL, from passing the CHECK.
 *
 * The day has to exist. `pg_input_is_valid` follows the session's DateStyle
 * for ambiguous spellings only; the pattern before it admits year-month-day
 * alone, which reads the same under every setting.
 */
const WORDING_PUBLICATION_SHAPE = sql.raw(`wording_publication IS NULL
  OR wording_publication = '{"type": "incomplete-evidence"}'::jsonb
  OR coalesce(
    wording_publication->>'type' = 'published'
    AND wording_publication->>'on' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    AND pg_input_is_valid(wording_publication->>'on', 'date')
    AND jsonb_typeof(wording_publication->'act') = 'string'
    AND length(wording_publication->>'act') BETWEEN 1 AND 256
    AND wording_publication - 'type' - 'on' - 'act' = '{}'::jsonb,
    false
  )`);

/**
 * Derived publisher applicability dates: bounded non-empty JSON array of
 * `{ on, scope, part? }` entries derived by trigger from `metadata`.
 */
const APPLICABILITY_DATES_SHAPE = sql.raw(`applicability_dates IS NULL
  OR CASE
    WHEN pg_catalog.jsonb_typeof(applicability_dates) = 'array'
    THEN pg_catalog.jsonb_array_length(applicability_dates) BETWEEN 1 AND 64
    ELSE false
  END`);

/**
 * Derived publisher end dates: bounded non-empty JSON array of `{ on, scope,
 * part? }` entries derived by trigger from `metadata`.
 */
const VALIDITY_END_DATES_SHAPE = sql.raw(`validity_end_dates IS NULL
  OR CASE
    WHEN pg_catalog.jsonb_typeof(validity_end_dates) = 'array'
    THEN pg_catalog.jsonb_array_length(validity_end_dates) BETWEEN 1 AND 128
    ELSE false
  END`);

/**
 * The prefix a source's publisher expression ids carry. Lower-case and
 * colon-free, so the first colon of a stored id always ends the namespace.
 */
export const LEGISLATION_EXPRESSION_NAMESPACE_PATTERN =
  "^[a-z][a-z0-9-]{0,31}$";

/** Sitemap shards a jurisdiction splits into once it outgrows one file. */
export const STATUTE_SITEMAP_BUCKET_COUNT = 64;
const STATUTE_SITEMAP_BUCKET_WIDTH = 2;

/**
 * The sitemap shard a statute belongs to, hashed on the ELI.
 *
 * The ELI is the Work key: every consolidation carries it, and it survives a
 * title repair that changes the Work's slug. Hashing the slug instead would
 * scatter one Work's consolidations across shards, so the shard reading them
 * could not tell which slug is canonical.
 *
 * The sitemap predicate and the index below are this one expression, so the
 * predicate stays seekable instead of hashing every row of a jurisdiction.
 */
export const statuteSitemapBucket = (eli: SQLWrapper) =>
  sql<string>`lpad(mod(hashtext(${eli})::bigint + ${sql.raw("2147483648")}, ${sql.raw(String(STATUTE_SITEMAP_BUCKET_COUNT))})::text, ${sql.raw(String(STATUTE_SITEMAP_BUCKET_WIDTH))}, '0')`;

/** Bounded prefix that owns stable public-list ordering. */
export const LEGISLATION_TITLE_SORT_KEY_CHARS = 52;

export const legislationTitleSortKey = (title: SQLWrapper) =>
  sql<string>`left(${title}, ${sql.raw(String(LEGISLATION_TITLE_SORT_KEY_CHARS))})`;

/**
 * The title as a lawyer types it: lower-case, diacritics folded. Migration
 * `20260901130000_legislation_title_fold` owns the function; the query side
 * folds its input (a bound string) through the same function so both sides
 * cannot drift.
 */
export const legislationTitleFold = (value: SQLWrapper | string) =>
  sql<string>`legislation_title_fold(${value})`;

/**
 * The name part of an official title. Czech titles open with the number and
 * collection (`89/2012 Sb., občanský zákoník`); Slovak titles carry the name
 * alone. Matching a typed name against this rather than the full title is
 * what lets the code itself outrank the acts amending it.
 */
export const legislationTitleName = (title: SQLWrapper) =>
  sql<string>`regexp_replace(${title}, '^[0-9]+/[0-9]{4} [^,]*, ', '')`;

export const legislationSources = p.pgTable(
  "legislation_sources",
  {
    id: pUuid<"legislationSource">().primaryKey(),
    adapterKey: p.varchar("adapter_key", { length: 64 }).notNull(),
    name: p.varchar({ length: 256 }).notNull(),
    enabled: p.boolean().default(true).notNull(),
    /** Allocated before uploads so completion order cannot decide which observation wins. */
    observationOrder: p
      .bigint("observation_order", { mode: "bigint" })
      .default(0n)
      .notNull(),
    syncCursor: p.text("sync_cursor"),
    lastSyncAt: timestamptz("last_sync_at"),
    config: jsonb().$type<Record<string, unknown>>().default({}),
    descriptor: jsonb().$type<CorpusSourceDescriptor>(),
    /**
     * The prefix of every publisher expression id stored under this source
     * (`<namespace>:<publisher id>`). Set once, by whoever registers the
     * source, and never changed: a trigger (migration
     * `20261003120000_legislation_expression_identity`) refuses both a change
     * and an id whose prefix does not match.
     */
    expressionNamespace: p.varchar("expression_namespace", { length: 32 }),
    /** Selected before the first document; existing sources retain window identity. */
    identityMode: p
      .varchar("identity_mode", {
        length: 32,
        enum: [
          LEGISLATION_IDENTITY_MODES.legacy,
          LEGISLATION_IDENTITY_MODES.publisher,
        ],
      })
      .notNull()
      .default(LEGISLATION_IDENTITY_MODES.legacy),

    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.uniqueIndex("legislation_sources_adapter_key_idx").on(t.adapterKey),
    p.check(
      "legislation_sources_expression_namespace_shape",
      sql`${t.expressionNamespace} IS NULL OR ${t.expressionNamespace} ~ ${sql.raw(`'${LEGISLATION_EXPRESSION_NAMESPACE_PATTERN}'`)}`,
    ),
    p.check(
      "legislation_sources_identity_mode_values",
      sql`${t.identityMode} IN (${sqlValues(Object.values(LEGISLATION_IDENTITY_MODES))})`,
    ),
    p.check(
      "legislation_sources_publisher_namespace",
      sql`${t.identityMode} <> 'publisher-expression' OR ${t.expressionNamespace} IS NOT NULL`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
    ...corpusSampleReaderPolicies(),
  ],
);

export const legislationDocuments = p.pgTable(
  "legislation_documents",
  {
    id: pUuid<"legislationDocument">().primaryKey(),
    sourceId: safeUuid<"legislationSource">("source_id")
      .notNull()
      .references(() => legislationSources.id, { onDelete: "cascade" }),
    // European Legislation Identifier / national statute id — the work key
    // shared across consolidations.
    eli: p.varchar({ length: 512 }).notNull(),
    // Official titles can enumerate every amended act and have no bounded
    // maximum in the publisher's domain.
    title: p.text().notNull(),
    /**
     * The readable segment the public statute URL is addressed by, derived
     * from the citation and the short title (`89-2012-sb-obcansky-zakonik`).
     * Every Expression of a Work carries the same value, so a Work owns one
     * segment and its consolidations hang off it. Null for a document whose
     * ELI carries no citation tail; those stay reachable by id.
     */
    slug: p.varchar({ length: 256 }),
    country: p.varchar({ length: 3 }).notNull(),
    language: p.varchar({ length: 8 }).notNull(),
    documentType: p.varchar("document_type", { length: 128 }),
    status: p.varchar({ length: 32 }).notNull().default("current"),
    effectiveDate: p.date("effective_date"),
    versionValidFrom: p.date("version_valid_from"),
    versionValidTo: p.date("version_valid_to"),
    /** Derived by the database from the source, so partial identity indexes cannot drift. */
    identityMode: p
      .varchar("identity_mode", {
        length: 32,
        enum: [
          LEGISLATION_IDENTITY_MODES.legacy,
          LEGISLATION_IDENTITY_MODES.publisher,
        ],
      })
      .notNull()
      .default(LEGISLATION_IDENTITY_MODES.legacy),
    /**
     * The publisher's own identity for this version, prefixed with the
     * source's namespace. Set once, from null, and never changed afterwards
     * (trigger in migration `20261003120000_legislation_expression_identity`).
     * Null only on rows written before the writer supplied it; a scheduler
     * task claims those from the stored version IRI.
     */
    publisherExpressionId: p.varchar("publisher_expression_id", {
      length: 1024,
    }),
    expressionKind: p
      .varchar("expression_kind", {
        length: 16,
        enum: LEGISLATION_EXPRESSION_KINDS,
      })
      .notNull()
      .default("consolidation"),
    /** Whether the stored window can answer a point-in-time read. */
    windowDisposition: p
      .varchar("window_disposition", {
        length: 16,
        enum: LEGISLATION_WINDOW_DISPOSITIONS,
      })
      .notNull()
      .default("effective"),
    /** Why the version carries its disposition; see the pairing CHECK. */
    windowDispositionBasis: p
      .varchar("window_disposition_basis", { length: 32 })
      .$type<LegislationWindowDispositionBasis>(),
    /** First day an open version loses its in-force claim without closing its window. */
    claimCutoff: p.date("claim_cutoff"),
    /**
     * Publication date and act of the latest incorporated wording, if stated.
     * Evidence only. Neither version selection nor the cutoff uses this date.
     */
    wordingPublication: jsonb(
      "wording_publication",
    ).$type<LegislationWordingPublication>(),
    /**
     * Publisher-stated applicability dates derived by trigger from
     * `metadata.publisherEvidence.dates` where `meaning.type = "applicability"`.
     */
    applicabilityDates: jsonb("applicability_dates").$type<
      LegislationApplicabilityDateEntry[]
    >(),
    /**
     * Publisher-stated ends of an EU act and of its parts, derived by the same
     * trigger where `meaning.type = "end-of-validity"`. Null means not known,
     * never that no end is stated.
     */
    validityEndDates:
      jsonb("validity_end_dates").$type<LegislationValidityEndDateEntry[]>(),
    /**
     * The day a change of the publisher's own text was noticed. Empty on a
     * withdrawn version, which the same trigger sees to.
     */
    textChangedOn: p.date("text_changed_on", { mode: "string" }),
    /**
     * Whether this text is the legally binding one, as its source states;
     * `not-stated` where the source says nothing.
     */
    bindingStatus: p
      .varchar("binding_status", { length: 32 })
      .$type<LegislationBindingStatus>()
      .notNull()
      .default(LEGISLATION_BINDING_NOT_STATED),
    fulltext: p.text(),
    sections: jsonb().$type<DecisionSection[]>(),
    documentAst: jsonb("document_ast").$type<DocumentAst | EmptyAst>(),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    documentUrl: p.varchar("document_url", { length: 2048 }),
    metadata: jsonb().$type<Record<string, unknown>>().default({}),
    /** Trigger-maintained numeric mark from metadata. NULL means unknown. */
    inlineScriptVersion: p
      .smallint("inline_script_version")
      .$type<typeof INLINE_SCRIPT_VERSION>(),
    /** Last accepted observation, including unchanged observations. */
    sourceObservationOrder: p
      .bigint("source_observation_order", { mode: "bigint" })
      .default(0n)
      .notNull(),
    sourceHash: p.varchar("source_hash", { length: 64 }),
    /**
     * Where the publisher's response for this Expression is kept, so
     * a later parser can be replayed without re-crawling. Content-addressed;
     * the twin of `case_law_decisions.source_raw_s3_key`.
     */
    sourceRawS3Key: p.varchar("source_raw_s3_key", { length: 512 }),
    sourceRawContentType: p.varchar("source_raw_content_type", { length: 128 }),
    // Reuse the corpus ranking signal (cross-reference authority); 0 until
    // a legislation-specific signal is computed.
    citationAuthority: p
      .doublePrecision("citation_authority")
      .default(0)
      .notNull(),
    citationCount: p.integer("citation_count").default(0).notNull(),
    // Retained until the next schema release; remove with its case-law counterpart.
    citationAuthorityComputedAt: timestamptz("citation_authority_computed_at"),
    textS3Key: p.varchar("text_s3_key", { length: 512 }),
    normalizedS3Key: p.varchar("normalized_s3_key", { length: 512 }),
    astS3Key: p.varchar("ast_s3_key", { length: 512 }),
    contentHash: p.varchar("content_hash", { length: 64 }),
    /** The case-law twins' legislation counterparts; see that table. */
    indexedHash: p.varchar("indexed_hash", { length: 64 }),
    indexedGeneration: p.varchar("indexed_generation", { length: 64 }),
    indexedAt: timestamptz("indexed_at"),
    /** Monotonic order of the document's projection desired-state changes. */
    projectionEpoch: p
      .bigint("projection_epoch", { mode: "bigint" })
      .default(0n)
      .notNull(),
    /**
     * Advanced by the database whenever the payload or the version identity
     * changes (migration `20260926150000_legislation_payload_revision`); a
     * write that supplies a different value is refused.
     */
    payloadRevision: p
      .bigint("payload_revision", { mode: "bigint" })
      .default(1n)
      .notNull(),
    /**
     * What this consolidation changed against the eligible one before it, and
     * the payload revisions of both it was computed from; null until computed.
     * Derived state, owned by `legislation-version-changes.ts`: written after
     * ingestion stores a version and by its backfill, never by the payload
     * write itself, so it advances no payload revision.
     */
    changeSummary: jsonb("change_summary").$type<StoredStatuteVersionChanges>(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.check(
      "legislation_documents_projection_epoch_nonnegative",
      sql`${t.projectionEpoch} >= 0`,
    ),
    p.check(
      "legislation_documents_expression_kind_values",
      sql`${t.expressionKind} IN (${sqlValues(LEGISLATION_EXPRESSION_KINDS)})`,
    ),
    p.check(
      "legislation_documents_window_disposition_values",
      sql`${t.windowDisposition} IN (${sqlValues(LEGISLATION_WINDOW_DISPOSITIONS)})`,
    ),
    p.check(
      "legislation_documents_window_disposition_basis_pairing",
      WINDOW_DISPOSITION_BASIS_PAIRING,
    ),
    p.check(
      "legislation_documents_wording_publication_shape",
      WORDING_PUBLICATION_SHAPE,
    ),
    p.check(
      "legislation_documents_applicability_dates_shape",
      APPLICABILITY_DATES_SHAPE,
    ),
    p.check(
      "legislation_documents_validity_end_dates_shape",
      VALIDITY_END_DATES_SHAPE,
    ),
    p.check(
      "legislation_documents_binding_status_values",
      sql`${t.bindingStatus} IN (${sqlValues(LEGISLATION_BINDING_STATUSES)})`,
    ),
    p.check(
      "legislation_documents_identity_mode_values",
      sql`${t.identityMode} IN (${sqlValues(Object.values(LEGISLATION_IDENTITY_MODES))})`,
    ),
    p.check(
      "legislation_documents_publisher_identity_required",
      sql`${t.identityMode} <> 'publisher-expression' OR ${t.publisherExpressionId} IS NOT NULL`,
    ),
    p
      .uniqueIndex("legislation_documents_publisher_identity_idx")
      .on(t.sourceId, t.eli, t.language, t.publisherExpressionId)
      .where(sql`${t.identityMode} = 'publisher-expression'`),
    p
      .uniqueIndex("legislation_documents_legacy_version_lang_idx")
      .on(t.sourceId, t.eli, t.versionValidFrom, t.language)
      .where(
        sql`${t.identityMode} = 'legacy-window' AND ${t.versionValidFrom} IS NOT NULL`,
      ),
    p
      .uniqueIndex("legislation_documents_legacy_current_lang_idx")
      .on(t.sourceId, t.eli, t.language)
      .where(
        sql`${t.identityMode} = 'legacy-window' AND ${t.versionValidFrom} IS NULL`,
      ),
    p
      .index("legislation_documents_work_version_lang_idx")
      .on(t.sourceId, t.eli, t.versionValidFrom, t.language)
      .where(isNotNull(t.versionValidFrom)),
    // The work/version access path plus the two fields that
    // decide whether a version may apply, so the listing's per-Work probes of
    // its eligible dated versions (first opening, wording count, last change)
    // stay index-only. Trailing keys rather than INCLUDE because the Drizzle
    // version in use cannot express INCLUDE.
    p
      .index("legislation_documents_eli_version_eligibility_idx")
      .on(
        t.sourceId,
        t.eli,
        t.versionValidFrom,
        t.language,
        t.windowDisposition,
        t.expressionKind,
      )
      .where(isNotNull(t.versionValidFrom)),
    p.index("legislation_documents_eli_idx").on(t.eli),
    // The public reader addresses a Work by (country, slug). Not unique: a
    // Work's consolidations all carry the segment, and a title repaired
    // between consolidations leaves the Work answering to both of its slugs.
    p
      .index("legislation_documents_country_slug_idx")
      .on(t.country, t.slug)
      .where(isNotNull(t.slug)),
    // A sitemap shard seeks its bucket and walks the Works in it; without the
    // bucket in the index the predicate is computed per row and every shard
    // request scans the jurisdiction's whole slug range.
    p
      .index("legislation_documents_sitemap_bucket_idx")
      .on(t.country, statuteSitemapBucket(t.eli), t.eli)
      .where(isNotNull(t.slug)),
    // Superseded by the listed-versions index below; dropped once no running
    // release still plans the refresh without the withdrawn filter.
    p
      .index("legislation_documents_sitemap_refresh_idx")
      .on(
        t.country,
        t.sourceId,
        t.eli,
        t.language,
        sql`coalesce(${t.versionValidFrom}, DATE '0001-01-01') DESC`,
        sql`${t.id} DESC`,
        // Keep the base column too: index-only scans need it to evaluate the sort expression.
        t.versionValidFrom,
        t.slug,
        t.updatedAt,
      )
      .where(isNotNull(t.slug)),
    // The sitemap lists only versions the publisher still lists, so its
    // covering path carries the same predicate and a withdrawn tombstone never
    // reaches the Work grouping.
    p
      .index("legislation_documents_sitemap_refresh_v2_idx")
      .on(
        t.country,
        t.sourceId,
        t.eli,
        t.language,
        sql`coalesce(${t.versionValidFrom}, DATE '0001-01-01') DESC`,
        sql`${t.id} DESC`,
        // Keep the base column too: index-only scans need it to evaluate the sort expression.
        t.versionValidFrom,
        t.slug,
        t.updatedAt,
      )
      .where(
        sql`${t.slug} IS NOT NULL AND ${notWithdrawn(legislationVersionRef(t))}`,
      ),
    // The point-in-time read seeks a Work by its identifier and takes the
    // latest window that opened on or before the requested date, so the
    // access path has to carry the language and the opening as well.
    p
      .index("legislation_documents_eli_lang_valid_from_idx")
      .on(t.eli, t.language, t.versionValidFrom),
    p.index("legislation_documents_country_idx").on(t.country),
    // Full titles are not B-tree-safe and cannot travel in a bounded cursor.
    // The canonical expression also owns the handler's tagged ordering.
    p
      .index("legislation_documents_country_title_sort_id_idx")
      .on(t.country, legislationTitleSortKey(t.title), t.id),
    // Its search filter matches anywhere in the title or the identifier, so
    // the access path has to be trigram rather than btree.
    p
      .index("legislation_documents_title_trgm_idx")
      .using("gin", sql`${t.title} gin_trgm_ops`),
    p
      .index("legislation_documents_eli_trgm_idx")
      .using("gin", sql`${t.eli} gin_trgm_ops`),
    // Diacritics-insensitive title matching, on the fold the handler queries
    // through (see `legislationTitleFold`).
    p
      .index("legislation_documents_title_fold_trgm_idx")
      .using("gin", sql`legislation_title_fold(${t.title}) gin_trgm_ops`),
    // The default listing walks a country newest consolidation first; the
    // expression is the handler's sort key, so the walk is an index range.
    p
      .index("legislation_documents_country_valid_from_id_idx")
      .on(
        t.country,
        sql`coalesce(${t.versionValidFrom}, DATE '0001-01-01')`,
        t.id,
      ),
    // The same walk narrowed to one kind of act: without the type in the key
    // a rare kind (`ústavní zákon`) walks the whole jurisdiction to fill a page.
    p
      .index("legislation_documents_country_type_valid_from_id_idx")
      .on(
        t.country,
        t.documentType,
        sql`coalesce(${t.versionValidFrom}, DATE '0001-01-01')`,
        t.id,
      ),
    p.index("legislation_documents_status_idx").on(t.status),
    p.index("legislation_documents_effective_date_idx").on(t.effectiveDate),
    p.index("legislation_documents_created_at_idx").on(t.createdAt),
    p.index("legislation_documents_updated_id_idx").on(t.updatedAt, t.id),
    p
      .index("legislation_documents_citation_authority_idx")
      .on(t.citationAuthority),
    // Indexes of the retired projection's markers, dropped with the columns.
    p
      .index("legislation_documents_indexed_idx")
      .on(t.indexedHash, t.contentHash),
    p
      .index("legislation_documents_corpus_pending_idx")
      .on(t.id)
      .where(
        sql`${t.contentHash} is not null and ${t.indexedGeneration} is null`,
      ),
    p
      .index("legislation_documents_corpus_hash_pending_idx")
      .on(t.id)
      .where(sql`${t.contentHash} is not null and ${t.indexedHash} is null`),
    // Whether any version points into a pack, asked before the pack is removed.
    p
      .index("legislation_documents_text_pack_idx")
      .on(packKeyOfPointerSql(t.textS3Key))
      .where(sql`${packKeyOfPointerSql(t.textS3Key)} IS NOT NULL`),
    p
      .index("legislation_documents_normalized_pack_idx")
      .on(packKeyOfPointerSql(t.normalizedS3Key))
      .where(sql`${packKeyOfPointerSql(t.normalizedS3Key)} IS NOT NULL`),
    p
      .index("legislation_documents_ast_pack_idx")
      .on(packKeyOfPointerSql(t.astS3Key))
      .where(sql`${packKeyOfPointerSql(t.astS3Key)} IS NOT NULL`),
    p.check(
      "legislation_documents_status_values",
      sql`${t.status} IN (${sql.join(LEGISLATION_DOCUMENT_STATUS_SQL_VALUES, sql.raw(","))})`,
    ),
    // The column is a public URL segment: whatever writes it, only the shape
    // the resolver and the route param accept may land here.
    p.check(
      "legislation_documents_slug_shape",
      sql`${t.slug} IS NULL OR ${t.slug} ~ ${sql.raw(`'${STATUTE_SLUG_PATTERN}'`)}`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
    ...corpusSampleReaderPolicies(),
  ],
);

/** A reproducible provision version pinned to a tenant matter. */
export const legislationMatterLinks = p.pgTable(
  "legislation_matter_links",
  {
    id: pUuid<"legislationMatterLink">().primaryKey(),
    documentId: safeUuid<"legislationDocument">("document_id").notNull(),
    statuteId: p.varchar("statute_id", { length: 512 }).notNull(),
    provisionId: p.text("provision_id").notNull(),
    appliedVersion: p.date("applied_version").notNull(),
    jurisdiction: p.varchar({ length: 3 }).notNull(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    linkedBy: p
      .text("linked_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        name: "legislation_matter_links_document_fk",
        columns: [t.documentId],
        foreignColumns: [legislationDocuments.id],
      })
      .onDelete("restrict"),
    p
      .uniqueIndex("legislation_matter_links_provision_ws_idx")
      .on(t.documentId, t.provisionId, t.workspaceId),
    p.index("legislation_matter_links_workspace_idx").on(t.workspaceId),
    ...namedWorkspacePolicies({ columns: t }),
  ],
);

/** Publisher-stated aliases bound immutably to a source's language-neutral Work. */
export const legislationWorkIdentifiers = p.pgTable(
  "legislation_work_identifiers",
  {
    sourceId: safeUuid<"legislationSource">("source_id").notNull(),
    identifier: p.varchar({ length: 512 }).notNull(),
    eli: p.varchar({ length: 512 }).notNull(),
  },
  (t) => [
    p.primaryKey({ columns: [t.sourceId, t.identifier] }),
    p
      .foreignKey({
        name: "legislation_work_identifiers_source_fk",
        columns: [t.sourceId],
        foreignColumns: [legislationSources.id],
      })
      .onDelete("cascade"),
    p
      .index("legislation_work_identifiers_identifier_idx")
      .on(t.identifier, t.sourceId, t.eli),
    p.check(
      "legislation_work_identifiers_nonempty",
      sql`length(${t.identifier}) > 0 AND length(${t.eli}) > 0`,
    ),
    p.pgPolicy("legislation_work_identifier_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * How a name in `legislation_work_names` was derived from stored titles. The
 * publisher's own title is not one of them: it is stored in its own column,
 * and a derived name can never land there (see the pairing CHECK).
 *
 * - `derived_title_segment`: the name part of a work's own title, the
 *   citation it opens with set aside and cut at the first comma;
 * - `derived_parenthetical`: a parenthesis inside such a name;
 * - `derived_title_citation`: the citation a work's own title opens with.
 *   It resolves citations other titles make and never names a work to a
 *   query by itself;
 * - `derived_from_citation`: the name another stored title gives a work
 *   beside its citation. The work is resolved at read time through
 *   `cited_key`, so a citing act stored before the cited one still counts.
 */
export const LEGISLATION_WORK_NAME_DERIVATIONS = [
  "derived_title_segment",
  "derived_parenthetical",
  "derived_title_citation",
  "derived_from_citation",
] as const;

export type LegislationWorkNameDerivation =
  (typeof LEGISLATION_WORK_NAME_DERIVATIONS)[number];

/** Longest match key stored; a longer name is kept unmatched. */
export const LEGISLATION_WORK_NAME_KEY_MAX_CHARS = 512;

/**
 * The names each stored legislation version's title states, for recognising
 * a query that names an act. Rebuilt per version from its title alone
 * (`syncLegislationWorkNamesTx`), so it is display-side search data: nothing
 * here feeds an applicability read, and no legislation row is changed by it.
 *
 * Every row is either the publisher's title as stored (`official_title`) or
 * a derived name (`derived_name` + `derivation`), never both.
 */
export const legislationWorkNames = p.pgTable(
  "legislation_work_names",
  {
    id: pUuid<"legislationWorkName">().primaryKey(),
    /** The version whose stored title states the name. */
    documentId: safeUuid<"legislationDocument">("document_id")
      .notNull()
      .references(() => legislationDocuments.id, { onDelete: "cascade" }),
    country: p.varchar({ length: 3 }).notNull(),
    /** The title exactly as the publisher states it. */
    officialTitle: p.text("official_title"),
    /** A name derived from stored titles; see `derivation`. */
    derivedName: p.text("derived_name"),
    derivation: p.varchar("derivation", {
      length: 32,
      enum: LEGISLATION_WORK_NAME_DERIVATIONS,
    }),
    /**
     * For `derived_from_citation`: the match key of the citation the name was
     * written beside, resolved against `derived_title_citation` rows.
     */
    citedKey: p.varchar("cited_key", {
      length: LEGISLATION_WORK_NAME_KEY_MAX_CHARS,
    }),
    /**
     * The name as a query is compared with it: case-folded word tokens joined
     * by one space (`legislationNameMatchKey`). Null for a name too long to
     * be typed.
     */
    matchKey: p.varchar("match_key", {
      length: LEGISLATION_WORK_NAME_KEY_MAX_CHARS,
    }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "legislation_work_names_official_or_derived",
      sql`(${t.officialTitle} IS NOT NULL AND ${t.derivedName} IS NULL AND ${t.derivation} IS NULL) OR (${t.officialTitle} IS NULL AND ${t.derivedName} IS NOT NULL AND ${t.derivation} IS NOT NULL AND ${t.matchKey} IS NOT NULL)`,
    ),
    p.check(
      "legislation_work_names_derivation_values",
      sql`${t.derivation} IS NULL OR ${t.derivation} IN (${sqlValues(LEGISLATION_WORK_NAME_DERIVATIONS)})`,
    ),
    p.check(
      "legislation_work_names_cited_key_pairing",
      sql`(${t.derivation} IS NOT DISTINCT FROM 'derived_from_citation') = (${t.citedKey} IS NOT NULL)`,
    ),
    // One row per form a version states; also the per-version access path
    // the sync and the cascade read.
    p
      .unique("legislation_work_names_form_key")
      .on(t.documentId, t.derivation, t.citedKey, t.matchKey)
      .nullsNotDistinct(),
    // The name lookup and the citation resolution: equality on the key,
    // narrowed by country, answered from the index alone.
    p
      .index("legislation_work_names_match_key_idx")
      .on(t.matchKey, t.country, t.derivation, t.citedKey, t.documentId)
      .where(isNotNull(t.matchKey)),
    p.pgPolicy("legislation_work_name_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/** Public statute sitemap index, replaced as one snapshot by the scheduler. */
export const statuteSitemapShards = p.pgTable(
  "statute_sitemap_shards",
  {
    country: p.varchar({ length: 3 }).notNull(),
    bucket: p.varchar({ length: 3 }).notNull(),
    total: p.integer().notNull(),
    lastmod: p.varchar({ length: 10 }).notNull(),
    /** The shard read's items as one JSON array, or null: read live. */
    body: p.text(),
    /** The statement the body was built by (`statuteSitemapBodyFormat`). */
    bodyFormat: p.varchar("body_format", { length: 32 }),
    /** When the refresh that built the body started. */
    renderedAt: timestamptz("rendered_at"),
  },
  (t) => [
    p.primaryKey({
      name: "statute_sitemap_shards_pkey",
      columns: [t.country, t.bucket],
    }),
    p.check("statute_sitemap_shards_total_positive", sql`${t.total} > 0`),
    p.pgPolicy("statute_sitemap_shard_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * Works per kind of act, per jurisdiction and source, replaced as one snapshot
 * by the scheduler. Counted per source so a public read applies the live
 * redistribution policy instead of a policy frozen into the count.
 */
export const legislationFacetCounts = p.pgTable(
  "legislation_facet_counts",
  {
    country: p.varchar({ length: 3 }).notNull(),
    sourceId: safeUuid<"legislationSource">("source_id")
      .notNull()
      .references(() => legislationSources.id, { onDelete: "cascade" }),
    documentType: p.varchar("document_type", { length: 128 }).notNull(),
    works: p.integer().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "legislation_facet_counts_pkey",
      columns: [t.country, t.sourceId, t.documentType],
    }),
    p.check("legislation_facet_counts_works_positive", sql`${t.works} > 0`),
    p.pgPolicy("legislation_facet_count_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_facet_counts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_facet_counts'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (
        SELECT 1
        FROM ${legislationSources} AS facet_source
        WHERE facet_source.id = ${t.sourceId}
          AND ${redistributableLegislationSourceFor(sql`facet_source.descriptor`)}
      )`,
    }),
  ],
);

/**
 * When the statute facet snapshot last completed: one row, no source data.
 * Its presence, not the visibility of any bucket, is what tells a reader the
 * snapshot exists, so a source the reader may not see never sends it back to
 * the live aggregation.
 */
export const legislationFacetRefreshes = p.pgTable(
  "legislation_facet_refreshes",
  {
    singleton: p.boolean().primaryKey().default(true),
    refreshedAt: timestamptz("refreshed_at").notNull(),
  },
  (t) => [
    p.check("legislation_facet_refreshes_singleton", sql`${t.singleton}`),
    p.pgPolicy("legislation_facet_refresh_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_facet_refreshes'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_facet_refreshes'::regclass)`,
    }),
    ...publicLawReaderPolicies(),
  ],
);

const workChangeOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legislation_work_changes'::regclass)`;

type LawVersionPosition = {
  id: SafeId<"legislationDocument">;
  opening: string;
};

// A scan can pass organizations at their daily limit. Keep one return point
// in the existing queue JSON until the scan reaches the end of the work.
type LawWatchPosition =
  | LawVersionPosition
  | {
      version: LawVersionPosition | null;
      pending: {
        skillCursor: string | null;
        skillVersion: LawVersionPosition | null;
      };
    };

/**
 * Works whose versions changed, one row per affected `(country, eli)`. Filled
 * only by triggers on `legislation_documents`: every insert and delete, and
 * every update that advances `payload_revision`. A queue, not a watermark;
 * ids order nothing.
 */
export const legislationWorkChanges = p.pgTable(
  "legislation_work_changes",
  {
    id: p
      .bigint({ mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity({ name: "legislation_work_changes_id_seq" }),
    country: p.varchar({ length: 3 }).notNull(),
    eli: p.varchar({ length: 512 }).notNull(),
    skillCursor: p.uuid("skill_cursor"),
    skillVersion: jsonb("skill_version").$type<LawWatchPosition>(),
    changedAt: timestamptz("changed_at").defaultNow().notNull(),
  },
  () => [
    ...caseLawIngestionOnlyPolicies(),
    p.pgPolicy("legislation_work_change_read", {
      for: "select",
      to: "public",
      using: workChangeOwner,
    }),
    p.pgPolicy("legislation_work_change_consume", {
      for: "delete",
      to: "public",
      using: workChangeOwner,
    }),
    // Row security is forced on this table (migration
    // `20260926150000_legislation_payload_revision`), so owner-context writes
    // to legislation_documents need a policy to append; grants limit it.
    p.pgPolicy("legislation_work_change_append", {
      for: "insert",
      to: "public",
      withCheck: sql`true`,
    }),
  ],
);

export const legislationSearchDocuments = p.pgTable(
  "legislation_search_documents",
  {
    documentId: safeUuid<"legislationDocument">("document_id")
      .primaryKey()
      .references(() => legislationDocuments.id, { onDelete: "cascade" }),
    title: p.text().notNull().default(""),
    searchableText: p.text("searchable_text").notNull().default(""),
    language: p.varchar("language", { length: 10 }),
    regconfig: p.varchar({ length: 64 }).notNull().default("simple"),
    tsv: tsvector(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
    retryAfter: timestamptz("retry_after"),
  },
  (table) => [
    p.index("legislation_search_docs_tsv_idx").using("gin", table.tsv),
    p
      .index("legislation_search_docs_retry_idx")
      .on(table.retryAfter, table.documentId)
      .where(isNotNull(table.retryAfter)),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const legislationIndexJobs = p.pgTable(
  "legislation_index_jobs",
  {
    id: pUuid<"legislationIndexJob">().primaryKey(),
    documentId: safeUuid<"legislationDocument">("document_id").references(
      () => legislationDocuments.id,
      { onDelete: "cascade" },
    ),
    generation: p.varchar({ length: 64 }).notNull(),
    operation: p
      .varchar({ length: 16 })
      .notNull()
      .$type<CorpusIndexJobOperation>(),
    status: p.varchar({ length: 16 }).notNull().$type<CorpusIndexJobStatus>(),
    contentHash: p.varchar("content_hash", { length: 64 }),
    errorMessage: p.varchar("error_message", { length: 2048 }),
    /** Why a succeeded operation was performed; see the case-law twin. */
    detail: p.varchar("detail", { length: 2048 }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("legislation_index_jobs_document_idx").on(t.documentId),
    p.index("legislation_index_jobs_created_idx").on(t.createdAt),
    p.check(
      "legislation_index_jobs_operation_values",
      sql`${t.operation} IN (${sql.join(CORPUS_INDEX_JOB_OPERATION_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "legislation_index_jobs_status_values",
      sql`${t.status} IN (${sql.join(CORPUS_INDEX_JOB_STATUS_SQL_VALUES, sql.raw(","))})`,
    ),
    // The case-law twin's invariant, on the same declaration: a succeeded row
    // carries no failure.
    p.check(
      CORPUS_INDEX_JOB_SUCCEEDED_CHECKS.legislation_index_jobs,
      sql`${t.status} <> ${CORPUS_INDEX_JOB_SUCCEEDED_SQL_VALUE} OR ${t.errorMessage} IS NULL`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

// -- Chat --

/** Latest publisher observation of incoming amendments for one target Work. */
export const legislationAmendmentSnapshots = p.pgTable(
  "legislation_amendment_snapshots",
  {
    sourceId: safeUuid<"legislationSource">("source_id").notNull(),
    targetEli: p.varchar("target_eli", { length: 512 }).notNull(),
    language: p.varchar({ length: 16 }).notNull(),
    observedAt: timestamptz("observed_at").notNull(),
    coverage: jsonb().$type<LegislationAmendmentStoredCoverage>().notNull(),
    /** Independent channel watermarks; omitted by writers predating channels. */
    channelSnapshots:
      jsonb("channel_snapshots").$type<LegislationAmendmentChannelSnapshot[]>(),
  },
  (t) => [
    p.primaryKey({
      name: "legislation_amendment_snapshots_pk",
      columns: [t.sourceId, t.targetEli, t.language],
    }),
    p
      .foreignKey({
        name: "legislation_amendment_snapshots_source_fk",
        columns: [t.sourceId],
        foreignColumns: [legislationSources.id],
      })
      .onDelete("cascade"),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/** Publisher-stated provision effects, independent of consolidation windows. */
export const legislationAmendments = p.pgTable(
  "legislation_amendments",
  {
    sourceId: safeUuid<"legislationSource">("source_id")
      .notNull()
      .references(() => legislationSources.id, { onDelete: "cascade" }),
    targetEli: p.varchar("target_eli", { length: 512 }).notNull(),
    language: p.varchar({ length: 16 }).notNull(),
    publisherId: p.varchar("publisher_id", { length: 512 }).notNull(),
    amendingEli: p.varchar("amending_eli", { length: 512 }).notNull(),
    amendingTitle: p.text("amending_title"),
    amendingAnchor: p.text("amending_anchor"),
    affectedAnchor: p.text("affected_anchor").notNull(),
    changeKind: p
      .text("change_kind", { enum: LEGISLATION_AMENDMENT_CHANGE_KINDS })
      .notNull(),
    effectiveType: p
      .text("effective_type", { enum: LEGISLATION_AMENDMENT_EFFECTIVE_TYPES })
      .notNull(),
    effectiveDate: p.date("effective_date"),
    effectiveText: p.text("effective_text"),
    /** Resolved publisher effect; compatibility date columns contain actual dates only. */
    effectDetails:
      jsonb("effect_details").$type<LegislationAmendmentResolvedEffect>(),
    /** Latest source contributions, retained separately by publisher channel. */
    observations: jsonb().$type<LegislationAmendmentChannelObservation[]>(),
    publisherInstruction: p.text("publisher_instruction"),
  },
  (t) => [
    p.primaryKey({
      name: "legislation_amendments_pk",
      columns: [t.sourceId, t.targetEli, t.language, t.publisherId],
    }),
    p
      .index("legislation_amendments_amending_idx")
      .on(t.sourceId, t.amendingEli, t.language, t.targetEli, t.publisherId),
    p
      .index("legislation_amendments_target_date_idx")
      .on(t.sourceId, t.targetEli, t.language, t.effectiveDate, t.publisherId),
    p.check(
      "legislation_amendments_kind",
      sql`${t.changeKind} IN (${sqlValues(LEGISLATION_AMENDMENT_CHANGE_KINDS)})`,
    ),
    p.check(
      "legislation_amendments_effective",
      sql`(${t.effectiveType} = 'date' AND ${t.effectiveDate} IS NOT NULL AND ${t.effectiveText} IS NULL) OR (${t.effectiveType} = 'not-stated' AND ${t.effectiveDate} IS NULL)`,
    ),
    p.check(
      "legislation_amendments_identity",
      sql`${t.publisherId} <> '' AND ${t.amendingEli} <> '' AND ${t.affectedAnchor} <> ''`,
    ),
    p.check(
      "legislation_amendments_effect_projection",
      sql`${t.effectDetails} IS NULL OR COALESCE(CASE ${t.effectDetails}->>'type'
        WHEN 'date' THEN ${t.effectiveDate} IS NOT NULL AND ${t.effectiveDate}::text = ${t.effectDetails}->>'on'
        WHEN 'conditional' THEN ${t.effectiveDate}::text IS NOT DISTINCT FROM ${t.effectDetails}->>'actualDate'
        WHEN 'not-stated' THEN ${t.effectiveDate} IS NULL
        WHEN 'conflicting' THEN ${t.effectiveDate} IS NULL
        ELSE false END, false)`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * A publisher's corrections of one act in one language, each a document of its
 * own. The stored text stays as first printed. Keyed by the work and not by a
 * stored version, so they outlast a reload of the text.
 */
export const legislationCorrigenda = p.pgTable(
  "legislation_corrigenda",
  {
    sourceId: safeUuid<"legislationSource">("source_id").notNull(),
    eli: p.varchar({ length: 512 }).notNull(),
    language: p.varchar({ length: 16 }).notNull(),
    /** The publisher's own number of the corrigendum. */
    corrigendum: p.varchar({ length: 128 }).notNull(),
    /** The day it was published; null where the publisher states none. */
    publishedOn: p.date("published_on"),
    url: p.varchar({ length: 2048 }).notNull(),
    /** Whether it has been read, and whether it changes an amount or a date. */
    state: p.text({ enum: CORRIGENDUM_STATES }).notNull(),
    /** When it was first recorded; a place still open is counted from here. */
    recordedAt: timestamptz("recorded_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "legislation_corrigenda_pk",
      columns: [t.sourceId, t.eli, t.language, t.corrigendum],
    }),
    p
      .foreignKey({
        name: "legislation_corrigenda_source_fk",
        columns: [t.sourceId],
        foreignColumns: [legislationSources.id],
      })
      .onDelete("cascade"),
    p.check(
      "legislation_corrigenda_values",
      sql`btrim(${t.eli}) <> '' AND btrim(${t.language}) <> '' AND btrim(${t.corrigendum}) <> '' AND ${t.url} ~ '^https://[^/[:space:]]+[^[:space:]]*$' AND ${t.state} IN (${sqlValues(CORRIGENDUM_STATES)})`,
    ),
    p.pgPolicy("legislation_corrigenda_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Printed numbers of an act that a corrigendum changed, that its other
 * language versions print differently, or that can be read in two ways.
 * Addressed by the words around them, which are a piece of the act's text: a
 * trigger erases them when no version of the act in that language is left that
 * is not withdrawn.
 */
export const legislationCorrectionPlaces = p.pgTable(
  "legislation_correction_places",
  {
    sourceId: safeUuid<"legislationSource">("source_id").notNull(),
    eli: p.varchar({ length: 512 }).notNull(),
    language: p.varchar({ length: 16 }).notNull(),
    /** The place's position in the act's list; the list is written whole. */
    ordinal: p.integer().notNull(),
    numberKind: p
      .text("number_kind", { enum: CORRECTION_NUMBER_KINDS })
      .notNull(),
    /** The number as the stored text prints it, with words that belong to it. */
    printed: p.varchar({ length: 256 }).notNull(),
    wordsBefore: p.text("words_before").notNull(),
    wordsAfter: p.text("words_after").notNull(),
    /** The nearest provision, to name the place by; never used to find it. */
    anchor: p.varchar({ length: 256 }),
    /** The corrigendum that changed the number; null where none is known. */
    corrigendum: p.varchar({ length: 128 }),
    /** The number as the corrigendum prints it. */
    corrected: p.varchar({ length: 256 }),
    /** The whole words the corrigendum puts there, where it was read. */
    correctedPhrase: p.varchar("corrected_phrase", { length: 300 }),
    /** What other language versions print, where no corrigendum is known. */
    otherReadings: jsonb("other_readings").$type<OtherLanguageReading[]>(),
    /** How to read digits that are two numbers in one row; not a correction. */
    readUnit: p.text("read_unit", { enum: READING_UNITS }),
    readNumber: p.varchar("read_number", { length: 32 }),
    readValue: p.varchar("read_value", { length: 256 }),
  },
  (t) => [
    p.primaryKey({
      name: "legislation_correction_places_pk",
      columns: [t.sourceId, t.eli, t.language, t.ordinal],
    }),
    p
      .foreignKey({
        name: "legislation_correction_places_source_fk",
        columns: [t.sourceId],
        foreignColumns: [legislationSources.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "legislation_correction_places_corrigendum_fk",
        columns: [t.sourceId, t.eli, t.language, t.corrigendum],
        foreignColumns: [
          legislationCorrigenda.sourceId,
          legislationCorrigenda.eli,
          legislationCorrigenda.language,
          legislationCorrigenda.corrigendum,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "legislation_correction_places_basis",
      sql`CASE WHEN ${t.corrigendum} IS NOT NULL THEN ${t.corrected} IS NOT NULL AND ${t.otherReadings} IS NULL AND num_nonnulls(${t.readUnit}, ${t.readNumber}, ${t.readValue}) = 0 WHEN ${t.otherReadings} IS NOT NULL THEN CASE WHEN jsonb_typeof(${t.otherReadings}) = 'array' THEN jsonb_array_length(${t.otherReadings}) > 0 AND jsonb_array_length(${t.otherReadings}) = jsonb_array_length(jsonb_path_query_array(${t.otherReadings}, '$[*] ? (@.language like_regex "[^ ]" && @.reading like_regex "[^ ]")')) ELSE false END AND num_nonnulls(${t.corrected}, ${t.correctedPhrase}, ${t.readUnit}, ${t.readNumber}, ${t.readValue}) = 0 ELSE num_nonnulls(${t.readUnit}, ${t.readNumber}, ${t.readValue}) = 3 AND num_nonnulls(${t.corrected}, ${t.correctedPhrase}) = 0 END`,
    ),
    p.check(
      "legislation_correction_places_values",
      sql`${t.ordinal} >= 0 AND btrim(${t.anchor}) IS DISTINCT FROM '' AND btrim(${t.printed}) <> '' AND btrim(${t.corrected}) IS DISTINCT FROM '' AND btrim(${t.correctedPhrase}) IS DISTINCT FROM '' AND btrim(${t.readNumber}) IS DISTINCT FROM '' AND btrim(${t.readValue}) IS DISTINCT FROM '' AND ${t.readUnit} IN (${sqlValues(READING_UNITS)}) AND btrim(${t.wordsBefore} || ${t.wordsAfter}) <> '' AND length(${t.wordsBefore}) <= 400 AND length(${t.wordsAfter}) <= 400 AND ${t.numberKind} IN (${sqlValues(CORRECTION_NUMBER_KINDS)})`,
    ),
    p.pgPolicy("legislation_correction_places_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
