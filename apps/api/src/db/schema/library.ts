import type { SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import * as p from "drizzle-orm/pg-core";

import {
  LIBRARY_ACT_CONTEXT_BASES,
  LIBRARY_CITATION_EVIDENCES,
  LIBRARY_CITATION_ORIGINS,
  LIBRARY_CITATION_RELATIONS,
  LIBRARY_CITATION_RESOLUTION_REASONS,
  LIBRARY_CITATION_RESOLUTION_STATUSES,
  LIBRARY_CITATION_STATUSES,
  LIBRARY_CITATION_TARGET_KINDS,
  LIBRARY_COLLECTION_COLORS,
  LIBRARY_EDITORIAL_COVERAGE_SOURCES,
  LIBRARY_INGESTION_JOB_STATUSES,
  LIBRARY_INGESTION_STAGES,
  LIBRARY_PARSE_STATUSES,
  LIBRARY_STATED_ADDRESS_MAX_LENGTH,
  LIBRARY_TEMPORAL_BASES,
  LIBRARY_WORK_KINDS,
} from "@stll/api-contract/library";
import type { LibraryNoteKind } from "@stll/api-contract/library";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import type { Block, HeadingLevel } from "@stll/legal-ast/document-ast";

import type { FileKey } from "@/api/lib/file-key";

import {
  jsonb,
  organization,
  orgPolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  sql,
  storedFileScanState,
  storedFileScanStateCheck,
  timestamptz,
  tsvector,
  user,
} from "./common";
import {
  byteOrdered,
  libraryIsbnKey,
  libraryRevisionUnfinished,
  libraryTitleKey,
} from "./library-keys";

const sqlEnumList = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql.raw(", "),
  );

export type LibraryTocNode = {
  sectionId: string;
  slug: string;
  title: string;
  headingLevel: HeadingLevel;
  sectionIndex: number;
  children: LibraryTocNode[];
};

export type LibraryCompletenessManifest = {
  sourceFormat: "docx" | "pdf" | "epub" | "markdown";
  expectedUnits: number;
  extractedUnits: number;
  sectionCount: number;
  blockCount: number;
  footnoteCount: number;
  endnoteCount: number;
  truncated: boolean;
  warnings: string[];
};

export type LibraryShardNote = {
  noteId: string;
  kind: LibraryNoteKind;
  label: string;
  blocks: Block[];
};

export type LibraryPageProvenanceEntry = {
  startBlockAnchorId: string;
  endBlockAnchorId: string;
  printedPage?: string | undefined;
  pdfPageIndex?: number | undefined;
};

/**
 * Organization-owned reference work (statutory commentary, monograph, textbook,
 * or manual) in Knowledge → Library.
 */
export const libraryWorks = p.pgTable(
  "library_works",
  {
    id: pUuid<"libraryWork">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Display title of the reference work. */
    title: p.varchar({ length: 512 }).notNull(),
    /** Title without case, accents and punctuation; sorts and matches books. */
    titleKey: p
      .text("title_key")
      .notNull()
      .generatedAlwaysAs((): SQL => libraryTitleKey(libraryWorks.title)),
    /** Ordered author names for bibliographic display and citation. */
    authors: jsonb().$type<string[]>().notNull().default([]),
    /**
     * People and organizations behind the work, in order, with their roles.
     * Null where only `authors` was ever given; a write goes through
     * `libraryPeopleColumns`, which keeps the two in step.
     */
    contributors: jsonb().$type<LibraryContributor[]>(),
    /** Classification of the work; commentaries carry a primary statutory act. */
    workKind: p
      .text("work_kind", { enum: LIBRARY_WORK_KINDS })
      .notNull()
      .default("commentary"),
    /** BCP-47 / ISO-639 language tag of the work's body text. */
    language: p.varchar({ length: 16 }),
    /** Primary legal jurisdiction code (e.g. cz, sk, eu). */
    jurisdiction: p.varchar({ length: 16 }),
    /** Logical ELI of the statute this work primarily comments on; no cross-DB FK. */
    primaryActEli: p.varchar("primary_act_eli", { length: 512 }),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    updatedBy: p
      .text("updated_by")
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("library_works_organization_id_idx").on(table.organizationId),
    p
      .uniqueIndex("library_works_org_id_uidx")
      .on(table.organizationId, table.id),
    p
      .index("library_works_org_updated_idx")
      .on(table.organizationId, table.updatedAt, table.id),
    p
      .index("library_works_org_title_idx")
      .on(table.organizationId, byteOrdered(table.titleKey), table.id),
    p
      .index("library_works_org_act_idx")
      .on(table.organizationId, table.primaryActEli),
    p.check(
      "library_works_work_kind_check",
      sql`${table.workKind} IN (${sqlEnumList(LIBRARY_WORK_KINDS)})`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * One immutable uploaded edition of a library work, owning its scanned source
 * bytes and pointing at its currently active processing revision.
 */
export const libraryEditions = p.pgTable(
  "library_editions",
  {
    id: pUuid<"libraryEdition">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workId: safeUuid<"libraryWork">("work_id").notNull(),
    /** Edition label the book states (e.g. "2nd edition, 2025"); null when unknown. */
    editionLabel: p.varchar("edition_label", { length: 128 }),
    publicationYear: p.integer("publication_year"),
    publisher: p.varchar({ length: 160 }),
    /** Place of publication as the title page states it (e.g. "Praha"). */
    publicationPlace: p.varchar("publication_place", { length: 160 }),
    isbn: p.varchar({ length: 32 }),
    /** ISBN without spaces and hyphens; finds an edition by it. */
    isbnKey: p
      .text("isbn_key")
      .generatedAlwaysAs((): SQL => libraryIsbnKey(libraryEditions.isbn)),
    /** Optional edition-level override for the commented statute ELI. */
    primaryActEliOverride: p.varchar("primary_act_eli_override", {
      length: 512,
    }),
    /** Editorial legal-state cutoff date used for temporal provision matching. */
    editorialCutoffDate: p.date("editorial_cutoff_date"),
    /** S3 object key storing the immutable uploaded source bytes. */
    sourceObjectKey: p.varchar("source_object_key", { length: 512 }).notNull(),
    scanState: storedFileScanState(),
    /** Lowercase hex SHA-256 of the immutable source bytes. */
    sourceSha256Hex: p.varchar("source_sha256_hex", { length: 64 }).notNull(),
    sourceMime: p.varchar("source_mime", { length: 128 }).notNull(),
    sourceFilename: p.varchar("source_filename", { length: 256 }).notNull(),
    sourceByteSize: p.integer("source_byte_size").notNull(),
    /** Active published revision for readers and search; null until first ready revision. */
    activeRevisionId: safeUuid<"libraryRevision">("active_revision_id"),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    updatedBy: p
      .text("updated_by")
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_editions_org_work_fk",
        columns: [table.organizationId, table.workId],
        foreignColumns: [libraryWorks.organizationId, libraryWorks.id],
      })
      .onDelete("cascade"),
    p
      .index("library_editions_org_work_idx")
      .on(table.organizationId, table.workId),
    p
      .uniqueIndex("library_editions_org_id_uidx")
      .on(table.organizationId, table.id),
    p
      .index("library_editions_org_sha_idx")
      .on(table.organizationId, table.workId, table.sourceSha256Hex),
    p
      .index("library_editions_org_year_idx")
      .on(table.organizationId, table.publicationYear, table.id)
      .where(sql`${table.publicationYear} IS NOT NULL`),
    p
      .index("library_editions_org_isbn_idx")
      .on(table.organizationId, table.isbnKey)
      .where(sql`${table.isbnKey} IS NOT NULL`),
    p
      .index("library_editions_org_source_sha_idx")
      .on(table.organizationId, table.sourceSha256Hex),
    storedFileScanStateCheck(
      "library_editions_scan_state_check",
      table.scanState,
    ),
    p.check(
      "library_editions_source_key_org_check",
      sql`starts_with(${table.sourceObjectKey}, ${table.organizationId} || '/')`,
    ),
    p.check(
      "library_editions_source_byte_size_positive_check",
      sql`${table.sourceByteSize} > 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * One immutable processing snapshot of an edition, tracking parse completeness
 * and citation extraction readiness independently.
 */
export const libraryRevisions = p.pgTable(
  "library_revisions",
  {
    id: pUuid<"libraryRevision">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    revisionNumber: p.integer("revision_number").notNull(),
    processorVersion: p.integer("processor_version").notNull().default(1),
    extractorVersion: p.integer("extractor_version"),
    parseStatus: p
      .text("parse_status", { enum: LIBRARY_PARSE_STATUSES })
      .notNull()
      .default("queued"),
    citationStatus: p
      .text("citation_status", { enum: LIBRARY_CITATION_STATUSES })
      .notNull()
      .default("pending"),
    completenessManifest: jsonb(
      "completeness_manifest",
    ).$type<LibraryCompletenessManifest | null>(),
    toc: jsonb().$type<LibraryTocNode[]>().notNull().default([]),
    errorCode: p.varchar("error_code", { length: 64 }),
    errorMessage: p.text("error_message"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_revisions_org_edition_fk",
        columns: [table.organizationId, table.editionId],
        foreignColumns: [libraryEditions.organizationId, libraryEditions.id],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("library_revisions_org_edition_id_uidx")
      .on(table.organizationId, table.editionId, table.id),
    p
      .uniqueIndex("library_revisions_edition_number_uidx")
      .on(table.editionId, table.revisionNumber),
    p
      .index("library_revisions_org_unfinished_idx")
      .on(table.organizationId, table.editionId)
      .where(libraryRevisionUnfinished(table)),
    p.check(
      "library_revisions_parse_status_check",
      sql`${table.parseStatus} IN (${sqlEnumList(LIBRARY_PARSE_STATUSES)})`,
    ),
    p.check(
      "library_revisions_citation_status_check",
      sql`${table.citationStatus} IN (${sqlEnumList(LIBRARY_CITATION_STATUSES)})`,
    ),
    p.check(
      "library_revisions_revision_number_positive_check",
      sql`${table.revisionNumber} > 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Deterministic metadata snapshot extracted from one scanned library source
 * file before or during import, preserving provenance per field.
 */
export type LibraryDerivedMetadataSnapshot = {
  title: string | null;
  authors: string[];
  editionLabel: string | null;
  publicationYear: number | null;
  publisher: string | null;
  isbn: string | null;
  language: string | null;
  jurisdiction: string | null;
  primaryActEli: string | null;
  partLabel: string | null;
  volumeLabel: string | null;
};

/**
 * Immutable scanned source file belonging to an organization's internal
 * library. Referenced by one or more `library_revision_parts` so multi-file
 * books (volumes or chapter-per-file commentaries) can be assembled, reordered,
 * or partially replaced without duplicating stored bytes.
 */
export const librarySourceFiles = p.pgTable(
  "library_source_files",
  {
    id: pUuid<"librarySourceFile">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    objectKey: p
      .varchar("object_key", { length: 512 })
      .$type<FileKey>()
      .notNull(),
    scanState: storedFileScanState(),
    sha256Hex: p.varchar("sha256_hex", { length: 64 }).notNull(),
    mime: p.varchar({ length: 128 }).notNull(),
    filename: p.varchar({ length: 256 }).notNull(),
    byteSize: p.integer("byte_size").notNull(),
    derivedMetadata: jsonb(
      "derived_metadata",
    ).$type<LibraryDerivedMetadataSnapshot | null>(),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("library_source_files_org_id_uidx")
      .on(table.organizationId, table.id),
    p
      .index("library_source_files_org_sha_idx")
      .on(table.organizationId, table.sha256Hex),
    storedFileScanStateCheck(
      "library_source_files_scan_state_check",
      table.scanState,
    ),
    p.check(
      "library_source_files_object_key_org_check",
      sql`starts_with(${table.objectKey}, ${table.organizationId} || '/')`,
    ),
    p.check(
      "library_source_files_byte_size_positive_check",
      sql`${table.byteSize} > 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Revision-owned ordered part manifest joining a `library_revisions` snapshot
 * to one or more immutable `library_source_files`. Replacing or appending a
 * single chapter creates a new revision while leaving the active revision
 * untouched until publication completes.
 */
export const libraryRevisionParts = p.pgTable(
  "library_revision_parts",
  {
    id: pUuid<"libraryRevisionPart">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    revisionId: safeUuid<"libraryRevision">("revision_id").notNull(),
    sourceFileId: safeUuid<"librarySourceFile">("source_file_id").notNull(),
    /** Stable logical part identifier preserved across partial re-uploads (e.g. "p-001"). */
    logicalPartId: p.varchar("logical_part_id", { length: 64 }).notNull(),
    ordinal: p.integer().notNull(),
    partLabel: p.varchar("part_label", { length: 256 }).notNull(),
    volumeLabel: p.varchar("volume_label", { length: 128 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_revision_parts_org_revision_fk",
        columns: [table.organizationId, table.editionId, table.revisionId],
        foreignColumns: [
          libraryRevisions.organizationId,
          libraryRevisions.editionId,
          libraryRevisions.id,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "library_revision_parts_org_source_file_fk",
        columns: [table.organizationId, table.sourceFileId],
        foreignColumns: [
          librarySourceFiles.organizationId,
          librarySourceFiles.id,
        ],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("library_revision_parts_revision_ordinal_uidx")
      .on(table.revisionId, table.ordinal),
    p
      .uniqueIndex("library_revision_parts_revision_logical_part_uidx")
      .on(table.revisionId, table.logicalPartId),
    p
      .index("library_revision_parts_org_source_file_idx")
      .on(table.organizationId, table.sourceFileId),
    p.check(
      "library_revision_parts_ordinal_nonnegative_check",
      sql`${table.ordinal} >= 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Durable worker queue entry for parsing or extracting citations from one
 * library revision, independent of matter-bound document processing runs.
 */
export const libraryIngestionJobs = p.pgTable(
  "library_ingestion_jobs",
  {
    id: pUuid<"libraryIngestionJob">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    revisionId: safeUuid<"libraryRevision">("revision_id").notNull(),
    stage: p.text("stage", { enum: LIBRARY_INGESTION_STAGES }).notNull(),
    status: p
      .text("status", { enum: LIBRARY_INGESTION_JOB_STATUSES })
      .notNull()
      .default("queued"),
    attemptCount: p.integer("attempt_count").notNull().default(0),
    leaseToken: p.uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    nextAttemptAt: timestamptz("next_attempt_at"),
    lastErrorCode: p.varchar("last_error_code", { length: 64 }),
    lastErrorMessage: p.text("last_error_message"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_ingestion_jobs_org_revision_fk",
        columns: [table.organizationId, table.editionId, table.revisionId],
        foreignColumns: [
          libraryRevisions.organizationId,
          libraryRevisions.editionId,
          libraryRevisions.id,
        ],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("library_ingestion_jobs_revision_stage_uidx")
      .on(table.revisionId, table.stage),
    p
      .index("library_ingestion_jobs_claim_idx")
      .on(table.status, table.nextAttemptAt, table.createdAt),
    p.check(
      "library_ingestion_jobs_stage_check",
      sql`${table.stage} IN (${sqlEnumList(LIBRARY_INGESTION_STAGES)})`,
    ),
    p.check(
      "library_ingestion_jobs_status_check",
      sql`${table.status} IN (${sqlEnumList(LIBRARY_INGESTION_JOB_STATUSES)})`,
    ),
    p.check(
      "library_ingestion_jobs_attempt_count_nonnegative_check",
      sql`${table.attemptCount} >= 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * One bounded semantic section shard of a processed library revision.
 */
export const librarySections = p.pgTable(
  "library_sections",
  {
    id: pUuid<"librarySection">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    revisionId: safeUuid<"libraryRevision">("revision_id").notNull(),
    sectionIndex: p.integer("section_index").notNull(),
    slug: p.varchar({ length: 256 }).notNull(),
    title: p.varchar({ length: 512 }).notNull(),
    headingLevel: p.integer("heading_level").notNull().default(1),
    parentSectionId: safeUuid<"librarySection">("parent_section_id"),
    blocks: jsonb().$type<Block[]>().notNull(),
    notes: jsonb().$type<LibraryShardNote[]>().notNull().default([]),
    pageProvenance: jsonb("page_provenance")
      .$type<LibraryPageProvenanceEntry[]>()
      .notNull()
      .default([]),
    plainText: p.text("plain_text").notNull(),
    searchVector: tsvector("search_vector"),
    /** Optional section-level statute ELI override for implicit citation resolution. */
    scopeActEli: p.varchar("scope_act_eli", { length: 512 }),
    /** Optional provenance pointing to the immutable source file & logical part that produced this shard. */
    sourceFileId: safeUuid<"librarySourceFile">("source_file_id"),
    logicalPartId: p.varchar("logical_part_id", { length: 64 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_sections_org_revision_fk",
        columns: [table.organizationId, table.editionId, table.revisionId],
        foreignColumns: [
          libraryRevisions.organizationId,
          libraryRevisions.editionId,
          libraryRevisions.id,
        ],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("library_sections_org_edition_rev_id_uidx")
      .on(table.organizationId, table.editionId, table.revisionId, table.id),
    p
      .uniqueIndex("library_sections_revision_index_uidx")
      .on(table.revisionId, table.sectionIndex),
    p
      .uniqueIndex("library_sections_revision_slug_uidx")
      .on(table.revisionId, table.slug),
    p
      .index("library_sections_search_vector_gin_idx")
      .using("gin", table.searchVector),
    p.check(
      "library_sections_heading_level_check",
      sql`${table.headingLevel} BETWEEN 1 AND 6`,
    ),
    p.check(
      "library_sections_section_index_nonnegative_check",
      sql`${table.sectionIndex} >= 0`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Human-reviewed section-to-provision coverage mappings, stored separately from
 * automated citation extraction so re-extraction never overwrites editorial work.
 */
export const libraryEditorialCoverages = p.pgTable(
  "library_editorial_coverages",
  {
    id: pUuid<"libraryEditorialCoverage">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    sectionSlug: p.varchar("section_slug", { length: 256 }).notNull(),
    targetJurisdiction: p
      .varchar("target_jurisdiction", { length: 16 })
      .notNull(),
    targetEli: p.varchar("target_eli", { length: 512 }).notNull(),
    targetProvisionAnchor: p
      .varchar("target_provision_anchor", { length: 256 })
      .notNull(),
    coverageSource: p
      .text("coverage_source", { enum: LIBRARY_EDITORIAL_COVERAGE_SOURCES })
      .notNull()
      .default("editorial_review"),
    rangeLabel: p.varchar("range_label", { length: 128 }),
    reviewedBy: p
      .text("reviewed_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    reviewedAt: timestamptz("reviewed_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_editorial_coverages_org_edition_fk",
        columns: [table.organizationId, table.editionId],
        foreignColumns: [libraryEditions.organizationId, libraryEditions.id],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("library_editorial_coverages_edition_target_uidx")
      .on(
        table.editionId,
        table.sectionSlug,
        table.targetJurisdiction,
        table.targetEli,
        table.targetProvisionAnchor,
      ),
    p
      .index("library_editorial_coverages_reverse_provision_idx")
      .on(
        table.organizationId,
        table.targetJurisdiction,
        table.targetEli,
        sql`${table.targetProvisionAnchor} COLLATE "C"`,
      ),
    p.check(
      "library_editorial_coverages_source_check",
      sql`${table.coverageSource} IN (${sqlEnumList(LIBRARY_EDITORIAL_COVERAGE_SOURCES)})`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Occurrence-level links from a library section block or note to a public
 * statutory provision or court decision, stored with logical targets (no
 * cross-DB FKs) and COLLATE "C" indexing for hierarchical provision lookups.
 */
export const libraryCitationOccurrences = p.pgTable(
  "library_citation_occurrences",
  {
    id: pUuid<"libraryCitationOccurrence">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    editionId: safeUuid<"libraryEdition">("edition_id").notNull(),
    revisionId: safeUuid<"libraryRevision">("revision_id").notNull(),
    sectionId: safeUuid<"librarySection">("section_id").notNull(),
    blockAnchorId: p.varchar("block_anchor_id", { length: 256 }).notNull(),
    noteId: p.varchar("note_id", { length: 128 }),
    startOffset: p.integer("start_offset").notNull(),
    endOffset: p.integer("end_offset").notNull(),
    rawText: p.varchar("raw_text", { length: 512 }).notNull(),
    relation: p
      .text("relation", { enum: LIBRARY_CITATION_RELATIONS })
      .notNull(),
    evidence: p
      .text("evidence", { enum: LIBRARY_CITATION_EVIDENCES })
      .notNull(),
    resolutionStatus: p
      .text("resolution_status", { enum: LIBRARY_CITATION_RESOLUTION_STATUSES })
      .notNull(),
    targetKind: p
      .text("target_kind", { enum: LIBRARY_CITATION_TARGET_KINDS })
      .notNull(),
    targetJurisdiction: p.varchar("target_jurisdiction", { length: 16 }),
    targetEli: p.varchar("target_eli", { length: 512 }),
    targetProvisionAnchor: p.varchar("target_provision_anchor", {
      length: 256,
    }),
    /** Logical decision UUID in the public-law corpus; deliberately no SQL FK. */
    targetDecisionId: p.uuid("target_decision_id"),
    targetReferenceLabel: p.varchar("target_reference_label", { length: 512 }),
    actContextBasis: p
      .text("act_context_basis", { enum: LIBRARY_ACT_CONTEXT_BASES })
      .notNull()
      .default("none"),
    temporalBasis: p
      .text("temporal_basis", { enum: LIBRARY_TEMPORAL_BASES })
      .notNull()
      .default("unknown"),
    origin: p
      .text("origin", { enum: LIBRARY_CITATION_ORIGINS })
      .notNull()
      .default("detected"),
    /** Why a stated target is not confirmed; null for a detected citation. */
    resolutionReason: p.text("resolution_reason", {
      enum: LIBRARY_CITATION_RESOLUTION_REASONS,
    }),
    /** The address the author wrote, kept as it stands in the book. */
    statedAddress: p.varchar("stated_address", {
      length: LIBRARY_STATED_ADDRESS_MAX_LENGTH,
    }),
    /**
     * The day whose wording a statute citation was read against. Null on rows
     * written before it was stored; `temporal_basis` and `created_at` tell it.
     */
    appliedOn: p.date("applied_on"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "library_citation_occurrences_org_section_fk",
        columns: [
          table.organizationId,
          table.editionId,
          table.revisionId,
          table.sectionId,
        ],
        foreignColumns: [
          librarySections.organizationId,
          librarySections.editionId,
          librarySections.revisionId,
          librarySections.id,
        ],
      })
      .onDelete("cascade"),
    p
      .index("library_citation_occurrences_revision_section_idx")
      .on(table.revisionId, table.sectionId),
    p
      .index("library_citation_occurrences_reverse_provision_idx")
      .on(
        table.organizationId,
        table.targetJurisdiction,
        table.targetEli,
        sql`${table.targetProvisionAnchor} COLLATE "C"`,
      )
      .where(
        sql`${table.targetKind} = 'statute_provision' AND ${table.targetEli} IS NOT NULL AND ${table.targetProvisionAnchor} IS NOT NULL`,
      ),
    p
      .index("library_citation_occurrences_reverse_decision_idx")
      .on(table.organizationId, table.targetDecisionId)
      .where(
        sql`${table.targetKind} = 'case_law_decision' AND ${table.targetDecisionId} IS NOT NULL`,
      ),
    p.check(
      "library_citation_occurrences_offsets_check",
      sql`${table.startOffset} >= 0 AND ${table.endOffset} >= ${table.startOffset}`,
    ),
    p.check(
      "library_citation_occurrences_relation_check",
      sql`${table.relation} IN (${sqlEnumList(LIBRARY_CITATION_RELATIONS)})`,
    ),
    p.check(
      "library_citation_occurrences_evidence_check",
      sql`${table.evidence} IN (${sqlEnumList(LIBRARY_CITATION_EVIDENCES)})`,
    ),
    p.check(
      "library_citation_occurrences_resolution_status_check",
      sql`${table.resolutionStatus} IN (${sqlEnumList(LIBRARY_CITATION_RESOLUTION_STATUSES)})`,
    ),
    p.check(
      "library_citation_occurrences_target_kind_check",
      sql`${table.targetKind} IN (${sqlEnumList(LIBRARY_CITATION_TARGET_KINDS)})`,
    ),
    p.check(
      "library_citation_occurrences_act_context_basis_check",
      sql`${table.actContextBasis} IN (${sqlEnumList(LIBRARY_ACT_CONTEXT_BASES)})`,
    ),
    p.check(
      "library_citation_occurrences_temporal_basis_check",
      sql`${table.temporalBasis} IN (${sqlEnumList(LIBRARY_TEMPORAL_BASES)})`,
    ),
    p.check(
      "library_citation_occurrences_origin_check",
      sql`${table.origin} IN (${sqlEnumList(LIBRARY_CITATION_ORIGINS)})`,
    ),
    p.check(
      "library_citation_occurrences_resolution_reason_check",
      sql`${table.resolutionReason} IN (${sqlEnumList(LIBRARY_CITATION_RESOLUTION_REASONS)})`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Zotero-style organization-wide collection for grouping internal library works.
 * Supports nested subcollections up to a bounded depth; deleting a collection
 * removes memberships without deleting the underlying books.
 */
export const libraryCollections = p.pgTable(
  "library_collections",
  {
    id: pUuid<"libraryCollection">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Optional parent collection for Zotero-style nested subcollections. */
    parentId: safeUuid<"libraryCollection">("parent_id").references(
      (): AnyPgColumn => libraryCollections.id,
      { onDelete: "cascade" },
    ),
    /** Display name of the collection. */
    name: p.varchar({ length: 120 }).notNull(),
    /** Optional curated color token for visual grouping. */
    color: p.text("color", { enum: LIBRARY_COLLECTION_COLORS }),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("library_collections_org_id_uidx")
      .on(table.organizationId, table.id),
    p
      .index("library_collections_org_parent_idx")
      .on(table.organizationId, table.parentId),
    p.check(
      "library_collections_color_check",
      sql`${table.color} IS NULL OR ${table.color} IN (${sqlEnumList(LIBRARY_COLLECTION_COLORS)})`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * Many-to-many membership linking an internal library work to one or more
 * collections. A book may appear in multiple collections simultaneously.
 */
export const libraryCollectionWorks = p.pgTable(
  "library_collection_works",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    collectionId: safeUuid<"libraryCollection">("collection_id").notNull(),
    workId: safeUuid<"libraryWork">("work_id").notNull(),
    addedBy: p
      .text("added_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      name: "library_collection_works_pk",
      columns: [table.collectionId, table.workId],
    }),
    p
      .foreignKey({
        name: "library_collection_works_org_collection_fk",
        columns: [table.organizationId, table.collectionId],
        foreignColumns: [
          libraryCollections.organizationId,
          libraryCollections.id,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "library_collection_works_org_work_fk",
        columns: [table.organizationId, table.workId],
        foreignColumns: [libraryWorks.organizationId, libraryWorks.id],
      })
      .onDelete("cascade"),
    p
      .index("library_collection_works_org_work_idx")
      .on(table.organizationId, table.workId),
    ...orgPolicies(),
  ],
);

export type LibraryWork = typeof libraryWorks.$inferSelect;
export type LibraryCollection = typeof libraryCollections.$inferSelect;
export type LibraryCollectionWork = typeof libraryCollectionWorks.$inferSelect;
export type LibraryEdition = typeof libraryEditions.$inferSelect;
export type LibraryRevision = typeof libraryRevisions.$inferSelect;
export type LibraryIngestionJob = typeof libraryIngestionJobs.$inferSelect;
export type LibrarySection = typeof librarySections.$inferSelect;
export type LibraryEditorialCoverage =
  typeof libraryEditorialCoverages.$inferSelect;
export type LibraryCitationOccurrence =
  typeof libraryCitationOccurrences.$inferSelect;
