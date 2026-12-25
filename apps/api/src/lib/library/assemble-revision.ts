import { Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";

import { pushEach } from "@stll/collections";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  type DocumentProcessingMode,
  type LibraryCompletenessManifest,
  librarySections,
  type LibraryTocNode,
} from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { lockLibraryEdition } from "@/api/lib/db/aggregate-lock";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import type { LibraryCaseLawCitationExtractor } from "@/api/lib/library/extract-citations";
import type {
  IngestedLibraryBook,
  IngestedLibrarySection,
} from "@/api/lib/library/ingest-docx";
import {
  extractAndPersistCitations,
  type IngestBookError,
  ingestLibrarySourceFile,
  markRevisionParseFailed,
  type ProcessedLibraryRevision,
  publishParsedLibraryRevision,
  startLibraryRevisionParse,
  startLibraryRevisionPart,
} from "@/api/lib/library/process-revision";

import { bindBookSections } from "./bind-book-sections";
import type { LawReaders } from "./stated-law-before-saving";

/** Another revision became the edition's text while this one was read. */
export class LibraryRevisionSupersededError extends TaggedError(
  "LibraryRevisionSupersededError",
)<{ message: string }> {}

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

const commitAssembledRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  replacesRevisionId,
  assembledSections,
  maxProcessorVersion,
  parseStatus,
  completenessManifest,
  combinedToc,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  replacesRevisionId: SafeId<"libraryRevision"> | null;
  assembledSections: readonly AssembledSection[];
  maxProcessorVersion: number;
  parseStatus: "incomplete" | "ready";
  completenessManifest: LibraryCompletenessManifest;
  combinedToc: LibraryTocNode[];
  recordAuditEvent: AuditRecorder;
}) =>
  await safeDb(async (tx) => {
    if (parseStatus === "ready") {
      const edition = await lockLibraryEdition(tx, {
        organizationId,
        editionId,
      });
      // The other revision may hold a file this one was built without.
      if ((edition?.activeRevisionId ?? null) !== replacesRevisionId) {
        return "superseded" as const;
      }
    }
    const CHUNK = 100;
    for (let i = 0; i < assembledSections.length; i += CHUNK) {
      const batch = assembledSections.slice(i, i + CHUNK);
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
      processorVersion: maxProcessorVersion,
      parseStatus,
      completenessManifest,
      toc: combinedToc,
      recordAuditEvent,
    });
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      resourceId: editionId,
      changes: {
        sectionsPersisted: {
          old: null,
          new: { revisionId, count: assembledSections.length },
        },
      },
    });
    return "published" as const;
  });

/**
 * Assemble a single library revision from 1..N ordered source files (e.g.
 * multi-volume PDFs or 100 chapter DOCXs). Parses each unique file once per
 * batch (keyed by SHA-256), namespaces slugs deterministically, builds a
 * hierarchical TOC, commits atomically, and triggers citation extraction.
 */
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

type ReadPartOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  revisionId: SafeId<"libraryRevision">;
  part: MultiPartRevisionInput;
  processingMode: DocumentProcessingMode;
};

/** Reads one file of a revision, which fails with it. */
const readPart = async ({
  safeDb,
  organizationId,
  revisionId,
  part,
  processingMode,
}: ReadPartOptions): Promise<
  Result<ReadPart, IngestBookError | SafeDbError>
> => {
  const started = await startLibraryRevisionPart({
    safeDb,
    organizationId,
    revisionId,
  });
  if (Result.isError(started)) {
    return started;
  }
  const { result, processorVersion, errorCode } = await ingestLibrarySourceFile(
    part.file,
    processingMode,
  );
  if (Result.isError(result)) {
    await markRevisionParseFailed({
      safeDb,
      organizationId,
      revisionId,
      errorCode,
      errorMessage: `${part.partLabel}: ${result.error.message}`,
    });
    return result;
  }
  return Result.ok({ ingested: result.value, processorVersion });
};

export const assembleMultiPartLibraryRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  replacesRevisionId,
  unitsMissingBefore = null,
  parts,
  processingMode,
  lawReaders,
  caseLawExtractor,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  /** The active revision whose files `parts` was built from. */
  replacesRevisionId: SafeId<"libraryRevision"> | null;
  /**
   * For the same files read again: how many of their units the text people read
   * is without. A reading that is without more, as when text recognition is off
   * now, is not published in its place.
   */
  unitsMissingBefore?: number | null;
  parts: readonly MultiPartRevisionInput[];
  processingMode: DocumentProcessingMode;
  /** What was read of the law before the revision was stored. */
  lawReaders: LawReaders;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
  recordAuditEvent: AuditRecorder;
}): Promise<
  Result<
    ProcessedLibraryRevision,
    IngestBookError | LibraryRevisionSupersededError | SafeDbError
  >
> => {
  const started = await startLibraryRevisionParse({
    safeDb,
    organizationId,
    revisionId,
  });
  if (Result.isError(started)) {
    return started;
  }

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
      // db-await-in-loop: each file says when its own reading begins, which may be long after the one before it
      const read = await readPart({
        safeDb,
        organizationId,
        revisionId,
        part,
        processingMode,
      });
      if (Result.isError(read)) {
        return read;
      }
      cached = read.value;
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
  const parseStatus = anyTruncated || losesUnits ? "incomplete" : "ready";

  const committed = await commitAssembledRevision({
    safeDb,
    organizationId,
    editionId,
    revisionId,
    replacesRevisionId,
    assembledSections,
    maxProcessorVersion,
    parseStatus,
    completenessManifest,
    combinedToc,
    recordAuditEvent,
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
    const superseded = new LibraryRevisionSupersededError({
      message: "Another file was added to this edition at the same time.",
    });
    await markRevisionParseFailed({
      safeDb,
      organizationId,
      revisionId,
      errorCode: "revision_superseded",
      errorMessage: superseded.message,
    });
    return Result.err(superseded);
  }

  const citations = await extractAndPersistCitations({
    safeDb,
    organizationId,
    editionId,
    revisionId,
    sections: assembledSections.map((item) => ({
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
    recordAuditEvent,
  });

  return Result.ok({
    revisionId,
    parseStatus,
    sectionCount: completenessManifest.sectionCount,
    blockCount: completenessManifest.blockCount,
    citations,
  });
};
