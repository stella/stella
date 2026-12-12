import { Result } from "better-result";
import { sql } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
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
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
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
} from "@/api/lib/library/process-revision";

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
  shard: IngestedLibrarySection;
};

const rebindPartToc = ({
  nodes,
  slugPrefix,
  idBySlug,
  sectionIndexOffset,
}: {
  nodes: readonly LibraryTocNode[];
  slugPrefix: string;
  idBySlug: ReadonlyMap<string, SafeId<"librarySection">>;
  sectionIndexOffset: number;
}): LibraryTocNode[] =>
  nodes.map((node) => {
    const slug =
      slugPrefix.length > 0 ? `${slugPrefix}--${node.slug}` : node.slug;
    return {
      ...node,
      slug,
      sectionIndex: node.sectionIndex + sectionIndexOffset,
      sectionId: idBySlug.get(slug) ?? node.sectionId,
      children: rebindPartToc({
        nodes: node.children,
        slugPrefix,
        idBySlug,
        sectionIndexOffset,
      }),
    };
  });

const commitAssembledRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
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
  assembledSections: readonly AssembledSection[];
  maxProcessorVersion: number;
  parseStatus: "incomplete" | "ready";
  completenessManifest: LibraryCompletenessManifest;
  combinedToc: LibraryTocNode[];
  recordAuditEvent: AuditRecorder;
}) =>
  await safeDb(async (tx) => {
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
          parentSectionId: null,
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
  });

/**
 * Assemble a single library revision from 1..N ordered source files (e.g.
 * multi-volume PDFs or 100 chapter DOCXs). Parses each unique file once per
 * batch (keyed by SHA-256), namespaces slugs deterministically, builds a
 * hierarchical TOC, commits atomically, and triggers citation extraction.
 */
export const assembleMultiPartLibraryRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  parts,
  caseLawExtractor,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  parts: readonly MultiPartRevisionInput[];
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
  recordAuditEvent: AuditRecorder;
}): Promise<
  Result<ProcessedLibraryRevision, IngestBookError | SafeDbError>
> => {
  const orderedParts = parts.toSorted((a, b) => a.ordinal - b.ordinal);
  const parseCache = new Map<
    string,
    { ingested: IngestedLibraryBook; processorVersion: number }
  >();

  const assembledSections: AssembledSection[] = [];
  const idBySlug = new Map<string, SafeId<"librarySection">>();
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
      const { result, processorVersion, errorCode } =
        await ingestLibrarySourceFile(part.file);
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
      cached = { ingested: result.value, processorVersion };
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

    for (const shard of ingested.sections) {
      const id = createSafeId<"librarySection">();
      const slug =
        slugPrefix.length > 0 ? `${slugPrefix}--${shard.slug}` : shard.slug;
      const globalIndex = assembledSections.length;
      idBySlug.set(slug, id);
      assembledSections.push({
        id,
        sourceFileId: part.sourceFileId,
        logicalPartId: part.logicalPartId,
        sectionIndex: globalIndex,
        slug,
        shard,
      });
    }

    const partTocNodes = rebindPartToc({
      nodes: ingested.toc,
      slugPrefix,
      idBySlug,
      sectionIndexOffset,
    });

    if (isMultiPart) {
      const firstPartSection = assembledSections.at(sectionIndexOffset);
      if (partTocNodes.length === 1 && partTocNodes[0]) {
        combinedToc.push(partTocNodes[0]);
      } else if (firstPartSection) {
        combinedToc.push({
          title: part.volumeLabel
            ? `${part.volumeLabel}: ${part.partLabel}`
            : part.partLabel,
          slug: firstPartSection.slug,
          sectionId: firstPartSection.id,
          sectionIndex: firstPartSection.sectionIndex,
          headingLevel: 1,
          children: partTocNodes,
        });
      }
    } else {
      combinedToc.push(...partTocNodes);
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
  const parseStatus = anyTruncated ? "incomplete" : "ready";

  const committed = await commitAssembledRevision({
    safeDb,
    organizationId,
    editionId,
    revisionId,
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

  await extractAndPersistCitations({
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
      scopeActEli: null,
    })),
    ...(caseLawExtractor === undefined ? {} : { caseLawExtractor }),
    recordAuditEvent,
  });

  return Result.ok({
    revisionId,
    parseStatus,
    sectionCount: completenessManifest.sectionCount,
    blockCount: completenessManifest.blockCount,
  });
};
