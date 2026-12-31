import { Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";

import type { LibraryParseErrorCode } from "@stll/api-contract/library";
import { pushEach } from "@stll/collections";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  type DocumentProcessingMode,
  type LibraryCompletenessManifest,
  librarySections,
  type LibraryTocNode,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { lockLibraryEdition } from "@/api/lib/db/aggregate-lock";
import {
  DOCUMENT_PARSER_LIMIT_CODE,
  DOCUMENT_PARSER_LIMIT_MESSAGE,
  isDocumentParserLimitError,
  isTransientDocxParserError,
} from "@/api/lib/file-scan/docx-parser-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { LibraryCaseLawCitationExtractor } from "@/api/lib/library/extract-citations";
import {
  IngestDocxError,
  type IngestedLibraryBook,
  type IngestedLibrarySection,
} from "@/api/lib/library/ingest-docx";
import {
  extractAndPersistCitations,
  type IngestBookError,
  ingestLibrarySourceFile,
  markRevisionParseFailed,
  type ProcessedLibraryRevision,
  publishParsedLibraryRevision,
  type RevisionParseFailure,
  startLibraryRevisionParse,
  startLibraryRevisionPart,
} from "@/api/lib/library/process-revision";
import { WorkRefusal } from "@/api/lib/load/work-admission";

import { bindBookSections } from "./bind-book-sections";
import type { LawReaders } from "./stated-law-before-saving";

export const libraryParseErrorCodeOf = (
  error: unknown,
): LibraryParseErrorCode | null => {
  const cause = error instanceof Error ? error.cause : undefined;
  if (WorkRefusal.is(cause)) {
    return "service_busy";
  }
  if (isDocumentParserLimitError(cause)) {
    return cause.reason === "timeout"
      ? "document_parser_timeout"
      : DOCUMENT_PARSER_LIMIT_CODE;
  }
  return null;
};

/** Another revision became the edition's text while this one was read. */
export class LibraryRevisionSupersededError extends TaggedError(
  "LibraryRevisionSupersededError",
)<{ message: string }> {}

export const supersededLibraryRevision = () =>
  new LibraryRevisionSupersededError({
    message: "Another file was added to this edition at the same time.",
  });

export type MultiPartRevisionInput = {
  sourceFileId: SafeId<"librarySourceFile">;
  logicalPartId: string;
  ordinal: number;
  partLabel: string;
  volumeLabel: string | null;
  sha256Hex: string;
  file: ScannedFile;
};

type AssembledSection = {
  id: SafeId<"librarySection">;
  sourceFileId: SafeId<"librarySourceFile">;
  logicalPartId: string;
  sectionIndex: number;
  slug: string;
  parentSectionId: SafeId<"librarySection"> | null;
  shard: IngestedLibrarySection;
};

/** The text of a revision, read from its files. */
export type AssembledLibraryBook = {
  sections: readonly AssembledSection[];
  processorVersion: number;
  parseStatus: "incomplete" | "ready";
  completenessManifest: LibraryCompletenessManifest;
  toc: LibraryTocNode[];
};

type ReplacedRevision = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  replacesRevisionId: SafeId<"libraryRevision"> | null;
};

/**
 * Whether another revision became the edition's text since `replacesRevisionId`
 * was read. It may hold a file the new one was built without. Holds the edition
 * until the transaction ends.
 */
export const isLibraryRevisionSuperseded = async ({
  tx,
  organizationId,
  editionId,
  replacesRevisionId,
}: ReplacedRevision): Promise<boolean> => {
  const edition = await lockLibraryEdition(tx, { organizationId, editionId });
  return (edition?.activeRevisionId ?? null) !== replacesRevisionId;
};

type WriteAssembledBookOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  book: AssembledLibraryBook;
  recordAuditEvent: AuditRecorder;
};

/** Stores the text of a recorded revision and publishes it when it is ready. */
export const writeAssembledBook = async ({
  tx,
  organizationId,
  editionId,
  revisionId,
  book: { sections, processorVersion, parseStatus, completenessManifest, toc },
  recordAuditEvent,
}: WriteAssembledBookOptions): Promise<void> => {
  const CHUNK = 100;
  for (let i = 0; i < sections.length; i += CHUNK) {
    const batch = sections.slice(i, i + CHUNK);
    await tx.insert(librarySections).values(
      batch.map((item) => ({
        id: item.id,
        organizationId,
        editionId,
        revisionId,
        sectionIndex: item.sectionIndex,
        slug: item.slug,
        title: item.shard.title,
        headingLevel: item.shard.headingLevel,
        parentSectionId: item.parentSectionId,
        blocks: item.shard.blocks,
        notes: item.shard.notes,
        pageProvenance: arrayOrEmpty(item.shard.pageProvenance),
        plainText: item.shard.plainText,
        searchVector: sql`to_tsvector('simple', ${item.shard.plainText})`,
        sourceFileId: item.sourceFileId,
        logicalPartId: item.logicalPartId,
      })),
    );
  }

  await publishParsedLibraryRevision({
    tx,
    organizationId,
    editionId,
    revisionId,
    processorVersion,
    parseStatus,
    completenessManifest,
    toc,
    recordAuditEvent,
  });
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
    resourceId: editionId,
    changes: {
      sectionsPersisted: {
        old: null,
        new: { revisionId, count: sections.length },
      },
    },
  });
};

type PartTocOptions = {
  part: MultiPartRevisionInput;
  firstPartSection: AssembledSection;
  children: LibraryTocNode[];
};

/** The entry a file of several top-level headings gets in the contents. */
const tocNodeOfPart = ({
  part: { partLabel, volumeLabel },
  firstPartSection: { id, sectionIndex, slug },
  children,
}: PartTocOptions): LibraryTocNode => ({
  title: volumeLabel ? `${volumeLabel}: ${partLabel}` : partLabel,
  slug,
  sectionId: id,
  sectionIndex,
  headingLevel: 1,
  children,
});

type ReadPart = { ingested: IngestedLibraryBook; processorVersion: number };

/** A file that could not be read, and what its revision records of that. */
export type UnreadableLibraryPart = RevisionParseFailure & {
  type: "unreadable";
  error: IngestBookError;
};

type AssembleLibraryBookOptions<TStartError> = {
  parts: readonly MultiPartRevisionInput[];
  processingMode: DocumentProcessingMode;
  /**
   * For the same files read again: how many of their units the text people read
   * is without. A reading that is without more, as when text recognition is off
   * now, is not published in its place.
   */
  unitsMissingBefore?: number | null;
  /** Called before each file is read. */
  startPart?: () => Promise<Result<void, TStartError>>;
};

/**
 * Reads one book from 1..N ordered source files (e.g. multi-volume PDFs or 100
 * chapter DOCXs) and stores nothing. Parses each unique file once per batch
 * (keyed by SHA-256), namespaces slugs deterministically and builds a
 * hierarchical TOC.
 */
export const assembleLibraryBook = async <TStartError = never>({
  parts,
  processingMode,
  unitsMissingBefore = null,
  startPart,
}: AssembleLibraryBookOptions<TStartError>): Promise<
  Result<AssembledLibraryBook, TStartError | UnreadableLibraryPart>
> => {
  const orderedParts = parts.toSorted((a, b) => a.ordinal - b.ordinal);
  const parseCache = new Map<string, ReadPart>();

  const assembledSections: AssembledSection[] = [];
  const combinedToc: LibraryTocNode[] = [];
  const combinedWarnings: string[] = [];

  let totalExpectedUnits = 0;
  let totalExtractedUnits = 0;
  let totalBlockCount = 0;
  let totalFootnotes = 0;
  let totalEndnotes = 0;
  let anyTruncated = false;
  let maxProcessorVersion = 1;
  let primarySourceFormat: LibraryCompletenessManifest["sourceFormat"] = "docx";

  const isMultiPart = orderedParts.length > 1;

  for (const part of orderedParts) {
    let cached = parseCache.get(part.sha256Hex);
    if (!cached) {
      // Each file says when its own reading begins, which may be long after the one before it
      const started = await startPart?.();
      if (started !== undefined && Result.isError(started)) {
        return started;
      }
      const read = await ingestLibrarySourceFile(part.file, processingMode);
      if (Result.isError(read.result)) {
        return Result.err({
          type: "unreadable",
          error: read.result.error,
          errorCode: read.errorCode,
          errorMessage: `${part.partLabel}: ${read.result.error.message}`,
        });
      }
      cached = {
        ingested: read.result.value,
        processorVersion: read.processorVersion,
      };
      parseCache.set(part.sha256Hex, cached);
    }

    const { ingested, processorVersion } = cached;
    if (processorVersion > maxProcessorVersion) {
      maxProcessorVersion = processorVersion;
    }
    if (assembledSections.length === 0) {
      primarySourceFormat = ingested.completenessManifest.sourceFormat;
    }

    const slugPrefix = isMultiPart ? part.logicalPartId : "";
    const sectionIndexOffset = assembledSections.length;

    const { rows, toc: partTocNodes } = bindBookSections(ingested, {
      slugPrefix,
      sectionIndexOffset,
    });
    for (const { section: shard, ...identity } of rows) {
      assembledSections.push({
        ...identity,
        sourceFileId: part.sourceFileId,
        logicalPartId: part.logicalPartId,
        shard,
      });
    }

    if (isMultiPart) {
      const firstPartSection = assembledSections.at(sectionIndexOffset);
      if (partTocNodes.length === 1 && partTocNodes[0]) {
        combinedToc.push(partTocNodes[0]);
      } else if (firstPartSection) {
        combinedToc.push(
          tocNodeOfPart({ part, firstPartSection, children: partTocNodes }),
        );
      }
    } else {
      pushEach(combinedToc, partTocNodes);
    }

    totalExpectedUnits += ingested.completenessManifest.expectedUnits;
    totalExtractedUnits += ingested.completenessManifest.extractedUnits;
    totalBlockCount += ingested.completenessManifest.blockCount;
    totalFootnotes += ingested.completenessManifest.footnoteCount;
    totalEndnotes += ingested.completenessManifest.endnoteCount;
    if (ingested.completenessManifest.truncated) {
      anyTruncated = true;
    }
    for (const warning of ingested.completenessManifest.warnings) {
      combinedWarnings.push(
        isMultiPart ? `${part.partLabel}: ${warning}` : warning,
      );
    }
  }

  const completenessManifest: LibraryCompletenessManifest = {
    sourceFormat: primarySourceFormat,
    expectedUnits: totalExpectedUnits,
    extractedUnits: totalExtractedUnits,
    sectionCount: assembledSections.length,
    blockCount: totalBlockCount,
    footnoteCount: totalFootnotes,
    endnoteCount: totalEndnotes,
    truncated: anyTruncated,
    warnings: combinedWarnings,
  };
  const losesUnits =
    unitsMissingBefore !== null &&
    totalExpectedUnits - totalExtractedUnits > unitsMissingBefore;
  return Result.ok({
    sections: assembledSections,
    processorVersion: maxProcessorVersion,
    parseStatus: anyTruncated || losesUnits ? "incomplete" : "ready",
    completenessManifest,
    toc: combinedToc,
  });
};

type StoreBookCitationsOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  book: AssembledLibraryBook;
  /** What was read of the law before the revision was stored. */
  lawReaders: LawReaders;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
  recordAuditEvent: AuditRecorder;
};

/** Reads the citations of a stored book, and says what became of the book. */
export const storeBookCitations = async ({
  book: { sections, parseStatus, completenessManifest },
  revisionId,
  lawReaders,
  caseLawExtractor,
  ...scope
}: StoreBookCitationsOptions): Promise<ProcessedLibraryRevision> => ({
  revisionId,
  parseStatus,
  sectionCount: completenessManifest.sectionCount,
  blockCount: completenessManifest.blockCount,
  citations: await extractAndPersistCitations({
    ...scope,
    revisionId,
    sections: sections.map((item) => ({
      id: item.id,
      sectionIndex: item.sectionIndex,
      slug: item.slug,
      title: item.shard.title,
      blocks: item.shard.blocks,
      notes: item.shard.notes,
      stated: item.shard.stated,
    })),
    ...lawReaders,
    ...(caseLawExtractor === undefined ? {} : { caseLawExtractor }),
  }),
});

type AssembleRevisionOptions = Omit<StoreBookCitationsOptions, "book"> &
  Pick<
    AssembleLibraryBookOptions<never>,
    "parts" | "processingMode" | "unitsMissingBefore"
  > & {
    /** The active revision whose files `parts` was built from. */
    replacesRevisionId: SafeId<"libraryRevision"> | null;
  };

/**
 * Reads the files of a recorded revision, which is shown as being read
 * meanwhile, publishes its text and reads its citations.
 */
export const assembleMultiPartLibraryRevision = async ({
  replacesRevisionId,
  unitsMissingBefore = null,
  parts,
  processingMode,
  ...storing
}: AssembleRevisionOptions): Promise<
  Result<
    ProcessedLibraryRevision,
    IngestBookError | LibraryRevisionSupersededError | SafeDbError
  >
> => {
  const { safeDb, organizationId, editionId, revisionId, recordAuditEvent } =
    storing;
  const started = await startLibraryRevisionParse({
    safeDb,
    organizationId,
    revisionId,
  });
  if (Result.isError(started)) {
    return started;
  }
  const assembled = await assembleLibraryBook({
    parts,
    processingMode,
    unitsMissingBefore,
    startPart: async () =>
      (
        await startLibraryRevisionPart({ safeDb, organizationId, revisionId })
      ).mapError((error) => ({ type: "not-started" as const, error })),
  });
  if (Result.isError(assembled)) {
    const failure = assembled.error;
    if (failure.type === "unreadable") {
      const transient = isTransientDocxParserError(failure.error.cause);
      const terminalLimit =
        !transient && isDocumentParserLimitError(failure.error.cause);
      let errorCode = failure.errorCode;
      let errorMessage = failure.errorMessage;
      if (transient) {
        errorCode = WorkRefusal.is(failure.error.cause)
          ? "service_busy"
          : "document_parser_timeout";
        errorMessage =
          "Could not be read just now. Try reading this edition again shortly.";
      } else if (terminalLimit) {
        errorCode = DOCUMENT_PARSER_LIMIT_CODE;
        errorMessage = DOCUMENT_PARSER_LIMIT_MESSAGE;
      }
      await markRevisionParseFailed({
        safeDb,
        organizationId,
        revisionId,
        errorCode,
        errorMessage,
      });
      if (transient || terminalLimit) {
        return Result.err(
          new IngestDocxError({
            message: errorMessage,
            cause: failure.error.cause,
          }),
        );
      }
    }
    return Result.err(failure.error);
  }
  const book = assembled.value;

  const committed = await safeDb(async (tx) => {
    const scope = { tx, organizationId, editionId };
    if (
      book.parseStatus === "ready" &&
      (await isLibraryRevisionSuperseded({ ...scope, replacesRevisionId }))
    ) {
      return "superseded" as const;
    }
    await writeAssembledBook({ ...scope, revisionId, book, recordAuditEvent });
    return "published" as const;
  });

  if (Result.isError(committed)) {
    await markRevisionParseFailed({
      safeDb,
      organizationId,
      revisionId,
      errorCode: "revision_commit_failed",
      errorMessage: committed.error.message,
    });
    return committed;
  }
  if (committed.value === "superseded") {
    const superseded = supersededLibraryRevision();
    await markRevisionParseFailed({
      safeDb,
      organizationId,
      revisionId,
      errorCode: "revision_superseded",
      errorMessage: superseded.message,
    });
    return Result.err(superseded);
  }

  return Result.ok(await storeBookCitations({ ...storing, book }));
};
