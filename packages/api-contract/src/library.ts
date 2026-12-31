/** Kinds of reference works stored in an organization's internal library. */
export const LIBRARY_WORK_KINDS = [
  "commentary",
  "monograph",
  "textbook",
  "manual",
  "other",
] as const;
export type LibraryWorkKind = (typeof LIBRARY_WORK_KINDS)[number];

/** Longest search of the book list. */
export const LIBRARY_WORK_SEARCH_MAX_LENGTH = 200;

/**
 * Orders of the book list: last changed first, title from A, or the year of a
 * book's latest edition from the newest, books without a year last.
 */
export const LIBRARY_WORK_SORTS = ["updated", "title", "year"] as const;
export type LibraryWorkSort = (typeof LIBRARY_WORK_SORTS)[number];

/** Parts of the book list; `processing` holds books not read to the end. */
export const LIBRARY_WORK_SHELVES = [
  "commentaries",
  "references",
  "processing",
] as const;
export type LibraryWorkShelf = (typeof LIBRARY_WORK_SHELVES)[number];

/** In place of a collection: the books that are in none. */
export const LIBRARY_UNFILED = "unfiled";

/** Parse lifecycle of one immutable library processing revision. */
export const LIBRARY_PARSE_STATUSES = [
  "queued",
  "processing",
  "ready",
  "incomplete",
  "failed",
] as const;
export type LibraryParseStatus = (typeof LIBRARY_PARSE_STATUSES)[number];

/** Citation extraction lifecycle of one library processing revision. */
export const LIBRARY_CITATION_STATUSES = [
  "pending",
  "processing",
  "ready",
  "failed",
] as const;
export type LibraryCitationStatus = (typeof LIBRARY_CITATION_STATUSES)[number];

/**
 * Where the reading of an edition stands, from all its revisions. One that
 * ended without saying so, or was never recorded, has failed: only `queued`
 * and `processing` move on by themselves.
 */
export type LibraryEditionReading =
  | { status: "ready"; citationStatus: LibraryCitationStatus }
  | { status: Exclude<LibraryParseStatus, "ready"> };

/** Durable worker stage for library ingestion. */
export const LIBRARY_INGESTION_STAGES = ["parse", "citations"] as const;
export type LibraryIngestionStage = (typeof LIBRARY_INGESTION_STAGES)[number];

/** Execution status of one durable library ingestion job. */
export const LIBRARY_INGESTION_JOB_STATUSES = [
  "queued",
  "processing",
  "completed",
  "failed",
] as const;
export type LibraryIngestionJobStatus =
  (typeof LIBRARY_INGESTION_JOB_STATUSES)[number];

/** Relationship strength between a library passage and a public legal target. */
export const LIBRARY_CITATION_RELATIONS = [
  "comments_on",
  "cites",
  "discusses",
] as const;
export type LibraryCitationRelation =
  (typeof LIBRARY_CITATION_RELATIONS)[number];

/** Where in the source book an automated citation occurrence was observed. */
export const LIBRARY_CITATION_EVIDENCES = [
  "heading",
  "prose",
  "footnote",
] as const;
export type LibraryCitationEvidence =
  (typeof LIBRARY_CITATION_EVIDENCES)[number];

/** Resolution outcome for a citation occurrence against the public legal corpus. */
export const LIBRARY_CITATION_RESOLUTION_STATUSES = [
  "resolved",
  "ambiguous",
  "unresolved",
] as const;
export type LibraryCitationResolutionStatus =
  (typeof LIBRARY_CITATION_RESOLUTION_STATUSES)[number];

/** Whether a citation was read from the text or linked by the book's author. */
export const LIBRARY_CITATION_ORIGINS = ["detected", "stated"] as const;
export type LibraryCitationOrigin = (typeof LIBRARY_CITATION_ORIGINS)[number];

/** Why the target of a stated link could not be confirmed. */
export const LIBRARY_CITATION_RESOLUTION_REASONS = [
  "act_not_held",
  "no_text_on_date",
  "provision_not_found",
  "decision_not_held",
  "address_not_understood",
  "reference_not_found",
  /** The target is understood, and nothing held here can confirm it. */
  "not_checked",
] as const;
export type LibraryCitationResolutionReason =
  (typeof LIBRARY_CITATION_RESOLUTION_REASONS)[number];

/** Why a citation read from the text is left open on purpose. */
export const LIBRARY_OPEN_CITATION_REASONS = [
  /** An older act bore the name too, and the text does not say which it means. */
  "act_name_shared",
] as const;

/** Why a stored citation is not confirmed, stated or detected. */
export const LIBRARY_STORED_RESOLUTION_REASONS = [
  ...LIBRARY_CITATION_RESOLUTION_REASONS,
  ...LIBRARY_OPEN_CITATION_REASONS,
] as const;
export type LibraryStoredResolutionReason =
  (typeof LIBRARY_STORED_RESOLUTION_REASONS)[number];

/** Public legal corpus target kind referenced by a library occurrence. */
export const LIBRARY_CITATION_TARGET_KINDS = [
  "statute_provision",
  "case_law_decision",
] as const;
export type LibraryCitationTargetKind =
  (typeof LIBRARY_CITATION_TARGET_KINDS)[number];

/** How an implicit statutory act reference was resolved. */
export const LIBRARY_ACT_CONTEXT_BASES = [
  "explicit",
  "nearest_act",
  "section_scope",
  "edition_primary_act",
  "none",
] as const;
export type LibraryActContextBasis = (typeof LIBRARY_ACT_CONTEXT_BASES)[number];

/** Temporal basis recorded alongside a statutory provision reference. */
export const LIBRARY_TEMPORAL_BASES = [
  "explicit_version",
  "editorial_cutoff",
  "unknown",
] as const;
export type LibraryTemporalBasis = (typeof LIBRARY_TEMPORAL_BASES)[number];

/** Distinct note streams preserved per library section shard. */
export const LIBRARY_NOTE_KINDS = ["footnote", "endnote"] as const;
export type LibraryNoteKind = (typeof LIBRARY_NOTE_KINDS)[number];

/** Provenance of a human-reviewed section-to-provision coverage row. */
export const LIBRARY_EDITORIAL_COVERAGE_SOURCES = ["editorial_review"] as const;
export type LibraryEditorialCoverageSource =
  (typeof LIBRARY_EDITORIAL_COVERAGE_SOURCES)[number];

/** Refusal code returned when an uploaded source format is not enabled yet. */
export const LIBRARY_UNSUPPORTED_FORMAT_CODE =
  "library_unsupported_source_format" as const;

/** Refusal code returned when a library work does not exist in the org. */
export const LIBRARY_WORK_NOT_FOUND_CODE = "library_work_not_found" as const;

/** Refusal code returned when a library edition does not exist in the org. */
export const LIBRARY_EDITION_NOT_FOUND_CODE =
  "library_edition_not_found" as const;

/**
 * Refusal code returned when a file cannot be added to an edition, because
 * the files its text was read from cannot all be listed.
 */
export const LIBRARY_EDITION_FILES_INCOMPLETE_CODE =
  "library_edition_files_incomplete" as const;

/**
 * Refusal code returned when another file was added to an edition while the
 * request read its own.
 */
export const LIBRARY_EDITION_CHANGED_CODE = "library_edition_changed" as const;

/** Refusal code returned when an edition is being read and cannot be read again yet. */
export const LIBRARY_EDITION_BEING_READ_CODE =
  "library_edition_being_read" as const;

/** Refusal code returned when an edition has no text and is not being read. */
export const LIBRARY_EDITION_WITHOUT_TEXT_CODE =
  "library_edition_without_text" as const;

/** Refusal code returned when a library section shard does not exist. */
export const LIBRARY_SECTION_NOT_FOUND_CODE =
  "library_section_not_found" as const;

/** Refusal code returned when an uploaded library source file is empty. */
export const LIBRARY_SOURCE_EMPTY_CODE = "library_source_empty" as const;

/** Refusal code returned when a book's first pages hold no text to read. */
export const LIBRARY_TITLE_PAGE_UNREADABLE_CODE =
  "library_title_page_unreadable" as const;

/**
 * Closed union of structured parse-failure codes a library import or
 * "read again" response may return in optional `parseErrorCode`.
 */
export const LIBRARY_PARSE_ERROR_CODES = [
  "service_busy",
  "document_parser_timeout",
  "document_processing_limit_exceeded",
] as const;

export type LibraryParseErrorCode = (typeof LIBRARY_PARSE_ERROR_CODES)[number];

const LIBRARY_PARSE_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  LIBRARY_PARSE_ERROR_CODES,
);

export const isLibraryParseErrorCode = (
  value: unknown,
): value is LibraryParseErrorCode =>
  typeof value === "string" && LIBRARY_PARSE_ERROR_CODE_SET.has(value);

/** Refusal code returned when a library collection does not exist in the org. */
export const LIBRARY_COLLECTION_NOT_FOUND_CODE =
  "library_collection_not_found" as const;

/** Refusal code returned when reparenting a collection would form a cycle. */
export const LIBRARY_COLLECTION_CYCLE_CODE =
  "library_collection_cycle" as const;

/** Refusal code returned when nesting a collection exceeds the maximum depth. */
export const LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE =
  "library_collection_depth_exceeded" as const;

/** Refusal code returned when the organization holds no room for a collection. */
export const LIBRARY_COLLECTION_LIMIT_REACHED_CODE =
  "library_collection_limit_reached" as const;

export const LIBRARY_COLLECTION_NAME_MAX_LENGTH = 120;
export const LIBRARY_COLLECTION_MAX_DEPTH = 4;

/** Curated color tokens for Zotero-style library collections. */
export const LIBRARY_COLLECTION_COLORS = [
  "slate",
  "blue",
  "emerald",
  "amber",
  "rose",
  "violet",
  "teal",
  "orange",
] as const;
export type LibraryCollectionColor = (typeof LIBRARY_COLLECTION_COLORS)[number];

export const LIBRARY_WORK_TITLE_MAX_LENGTH = 512;
export const LIBRARY_WORK_AUTHOR_MAX_LENGTH = 256;
export const LIBRARY_WORK_AUTHORS_MAX_COUNT = 32;
export const LIBRARY_EDITION_LABEL_MAX_LENGTH = 128;
export const LIBRARY_PUBLICATION_YEAR_MIN = 1400;
export const LIBRARY_PUBLICATION_YEAR_MAX = 2100;
export const LIBRARY_PUBLISHER_MAX_LENGTH = 160;
export const LIBRARY_PUBLICATION_PLACE_MAX_LENGTH = 160;
export const LIBRARY_ISBN_MAX_LENGTH = 32;
export const LIBRARY_JURISDICTION_MIN_LENGTH = 2;
export const LIBRARY_JURISDICTION_MAX_LENGTH = 16;
export const LIBRARY_LANGUAGE_MAX_LENGTH = 16;
export const LIBRARY_ELI_MAX_LENGTH = 512;
export const LIBRARY_STATED_ADDRESS_MAX_LENGTH = 2048;
export const LIBRARY_ANCHOR_MAX_LENGTH = 256;
export const LIBRARY_SEARCH_QUERY_MAX_LENGTH = 200;
export const LIBRARY_MIN_NON_EMPTY_LENGTH = 1;
export const LIBRARY_SEARCH_MIN_LIMIT = 1;
