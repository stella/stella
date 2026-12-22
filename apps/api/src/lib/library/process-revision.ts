import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import {
  EPUB_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  DEFAULT_DOCUMENT_PROCESSING_MODE,
  DOCUMENT_PROCESSING_MODE,
  type DocumentProcessingMode,
  libraryCitationOccurrences,
  type LibraryCompletenessManifest,
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
  type LibraryTocNode,
  libraryWorks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resolvePublishedDecisionIdsByKeys } from "@/api/lib/case-law/resolve-decision-ids-by-keys";
import { transitionLifecycle } from "@/api/lib/db/transitions";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  findLibraryParseJobId,
  LIBRARY_INGESTION_JOB_LIFECYCLE,
  LIBRARY_REVISION_CITATION_LIFECYCLE,
  LIBRARY_REVISION_PARSE_LIFECYCLE,
  NOOP_LIBRARY_TRANSITION_AUDIT,
} from "@/api/lib/library/revision-transitions";
import { getAppOrigins } from "@/api/lib/mcp-connectors/app-origins";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import { readPublicActProvisions } from "./act-provisions";
import { bindBookSections } from "./bind-book-sections";
import type { ActProvisionsReader } from "./cited-acts";
import {
  extractLibraryRevisionCitations,
  LIBRARY_CITATION_EXTRACTOR_VERSION,
  type LibraryCaseLawCitationExtractor,
  type LibraryCitationSectionInput,
} from "./extract-citations";
import { readPublicHeldLaws } from "./held-laws";
import {
  ingestDocxBook,
  type IngestDocxError,
  type IngestedLibraryBook,
  LIBRARY_DOCX_PROCESSOR_VERSION,
} from "./ingest-docx";
import {
  ingestEpubBook,
  type IngestEpubError,
  LIBRARY_EPUB_PROCESSOR_VERSION,
} from "./ingest-epub";
import {
  ingestMarkdownBook,
  type IngestMarkdownError,
  LIBRARY_MARKDOWN_PROCESSOR_VERSION,
} from "./ingest-markdown";
import {
  ingestPdfBook,
  type IngestPdfError,
  LIBRARY_PDF_PROCESSOR_VERSION,
} from "./ingest-pdf";
import { readLocalPages } from "./pdf-recovery";
import {
  countStatedLinks,
  type HeldLawReader,
  type StatedLinkCounts,
} from "./stated-citations";
import type { LawReaders } from "./stated-law-before-saving";

const LIBRARY_CITATION_EXTRACTION_FAILED_SINK = failureSink({
  event: "library.citation_extraction_failed",
  expected: [],
});
const LIBRARY_CITATION_PERSISTENCE_FAILED_SINK = failureSink({
  event: "library.citation_persistence_failed",
  expected: [],
});
const LIBRARY_CITATION_FAILED_STATUS_SINK = failureSink({
  event: "library.citation_failed_status_update_failed",
  expected: [],
});
const LIBRARY_PARSE_FAILED_STATUS_SINK = failureSink({
  event: "library.parse_failed_status_update_failed",
  expected: [],
});

export type IngestBookError =
  IngestDocxError | IngestPdfError | IngestEpubError | IngestMarkdownError;

export const libraryProcessingMode = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const settings = await tx.query.organizationSettings.findFirst({
    where: { organizationId: { eq: organizationId } },
    columns: { documentProcessingMode: true },
  });
  return settings?.documentProcessingMode ?? DEFAULT_DOCUMENT_PROCESSING_MODE;
};

export const ingestLibrarySourceFile = async (
  file: ScannedFile,
  mode: DocumentProcessingMode,
): Promise<{
  result: Result<IngestedLibraryBook, IngestBookError>;
  processorVersion: number;
  errorCode: string;
}> => {
  if (file.mimeType === PDF_MIME_TYPE) {
    return {
      result: await ingestPdfBook(file, {
        readOcr:
          mode === DOCUMENT_PROCESSING_MODE.SEARCHABLE_TEXT
            ? readLocalPages
            : undefined,
      }),
      processorVersion: LIBRARY_PDF_PROCESSOR_VERSION,
      errorCode: "pdf_parse_failed",
    };
  }
  if (file.mimeType === EPUB_MIME_TYPE) {
    return {
      result: await ingestEpubBook(file),
      processorVersion: LIBRARY_EPUB_PROCESSOR_VERSION,
      errorCode: "epub_parse_failed",
    };
  }
  if (file.mimeType === MARKDOWN_MIME_TYPE) {
    return {
      result: await ingestMarkdownBook(file),
      processorVersion: LIBRARY_MARKDOWN_PROCESSOR_VERSION,
      errorCode: "markdown_parse_failed",
    };
  }
  return {
    result: await ingestDocxBook(file),
    processorVersion: LIBRARY_DOCX_PROCESSOR_VERSION,
    errorCode: "docx_parse_failed",
  };
};

/** What became of a revision's citations, with its author's links counted. */
export type StoredCitations =
  ({ type: "stored" } & StatedLinkCounts) | { type: "not_stored" };

export const extractAndPersistCitations = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  sections,
  caseLawExtractor,
  readActProvisions = readPublicActProvisions,
  readHeldLaws = readPublicHeldLaws,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  sections: readonly LibraryCitationSectionInput[];
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
  readActProvisions?: ActProvisionsReader;
  readHeldLaws?: HeldLawReader;
  recordAuditEvent: AuditRecorder;
}): Promise<StoredCitations> => {
  const markCitationFailed = async (): Promise<StoredCitations> => {
    const failedResult = await safeDb(async (tx) => {
      await transitionLifecycle({
        tx,
        spec: LIBRARY_REVISION_CITATION_LIFECYCLE,
        id: revisionId,
        moves: {
          citationStatus: { from: ["pending", "processing"], to: "failed" },
        },
        guard: eq(libraryRevisions.organizationId, organizationId),
        set: { updatedAt: new Date() },
        recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
      });
    });
    if (Result.isError(failedResult)) {
      observeFailure(failedResult.error, {
        sink: LIBRARY_CITATION_FAILED_STATUS_SINK,
      });
    }
    return { type: "not_stored" };
  };

  const editionMeta = await safeDb(async (tx) => {
    const [row] = await tx
      .select({
        workKind: libraryWorks.workKind,
        workPrimaryActEli: libraryWorks.primaryActEli,
        jurisdiction: libraryWorks.jurisdiction,
        language: libraryWorks.language,
        primaryActEliOverride: libraryEditions.primaryActEliOverride,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
      })
      .from(libraryEditions)
      .innerJoin(libraryWorks, eq(libraryWorks.id, libraryEditions.workId))
      .where(
        and(
          eq(libraryEditions.id, editionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .limit(1);
    return row ?? null;
  });

  if (Result.isError(editionMeta)) {
    observeFailure(editionMeta.error, {
      sink: LIBRARY_CITATION_EXTRACTION_FAILED_SINK,
    });
    return await markCitationFailed();
  }
  // The edition was deleted, and its revision with it.
  if (editionMeta.value === null) {
    return { type: "not_stored" };
  }

  const meta = editionMeta.value;
  // Stored with the citations, so a reader opens the wording they were read
  // against however long the extraction took.
  const extractedAt = Temporal.Now.instant();
  const extracted = await extractLibraryRevisionCitations({
    sections,
    workKind: meta.workKind,
    workPrimaryActEli: meta.workPrimaryActEli,
    editionPrimaryActEliOverride: meta.primaryActEliOverride,
    jurisdiction: meta.jurisdiction,
    language: meta.language,
    editorialCutoffDate: meta.editorialCutoffDate,
    extractedAt,
    resolveDecisionIds: resolvePublishedDecisionIdsByKeys,
    readActProvisions,
    readHeldLaws,
    readerOrigins: getAppOrigins(),
    ...(caseLawExtractor === undefined ? {} : { caseLawExtractor }),
  });

  if (Result.isError(extracted)) {
    observeFailure(extracted.error, {
      sink: LIBRARY_CITATION_EXTRACTION_FAILED_SINK,
    });
    return await markCitationFailed();
  }

  const occurrences = extracted.value;
  const persisted = await safeDb(async (tx) => {
    const CHUNK_SIZE = 250;
    for (let i = 0; i < occurrences.length; i += CHUNK_SIZE) {
      const batch = occurrences.slice(i, i + CHUNK_SIZE);
      await tx.insert(libraryCitationOccurrences).values(
        batch.map((occ) => ({
          id: createSafeId<"libraryCitationOccurrence">(),
          organizationId,
          editionId,
          revisionId,
          sectionId: occ.sectionId,
          blockAnchorId: occ.blockAnchorId,
          noteId: occ.noteId,
          startOffset: occ.startOffset,
          endOffset: occ.endOffset,
          rawText: occ.rawText,
          relation: occ.relation,
          evidence: occ.evidence,
          resolutionStatus: occ.resolutionStatus,
          targetKind: occ.targetKind,
          targetJurisdiction: occ.targetJurisdiction,
          targetEli: occ.targetEli,
          targetProvisionAnchor: occ.targetProvisionAnchor,
          targetDecisionId: occ.targetDecisionId,
          targetReferenceLabel: occ.targetReferenceLabel,
          actContextBasis: occ.actContextBasis,
          temporalBasis: occ.temporalBasis,
          origin: occ.origin,
          resolutionReason: occ.resolutionReason,
          statedAddress: occ.statedAddress,
          appliedOn: occ.appliedOn,
          createdAt: new Date(extractedAt.epochMilliseconds),
        })),
      );
    }
    await transitionLifecycle({
      tx,
      spec: LIBRARY_REVISION_CITATION_LIFECYCLE,
      id: revisionId,
      moves: {
        citationStatus: {
          from: ["pending", "processing", "failed", "ready"],
          to: "ready",
        },
      },
      guard: eq(libraryRevisions.organizationId, organizationId),
      set: {
        extractorVersion: LIBRARY_CITATION_EXTRACTOR_VERSION,
        updatedAt: new Date(),
      },
      recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
    });
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      resourceId: editionId,
      changes: {
        citationExtraction: {
          old: null,
          new: { revisionId, occurrenceCount: occurrences.length },
        },
      },
    });
  });
  if (Result.isError(persisted)) {
    observeFailure(persisted.error, {
      sink: LIBRARY_CITATION_PERSISTENCE_FAILED_SINK,
    });
    return await markCitationFailed();
  }
  return {
    type: "stored",
    ...countStatedLinks(
      occurrences.flatMap(({ origin, resolutionReason }) =>
        origin === "stated" ? [resolutionReason] : [],
      ),
    ),
  };
};

export type ProcessedLibraryRevision = {
  revisionId: SafeId<"libraryRevision">;
  parseStatus: "ready" | "incomplete";
  sectionCount: number;
  blockCount: number;
  citations: StoredCitations;
};

export const markRevisionParseFailed = async ({
  safeDb,
  organizationId,
  revisionId,
  errorCode,
  errorMessage,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  revisionId: SafeId<"libraryRevision">;
  errorCode: string;
  errorMessage: string;
}) => {
  const failedResult = await safeDb(async (tx) => {
    await transitionLifecycle({
      tx,
      spec: LIBRARY_REVISION_PARSE_LIFECYCLE,
      id: revisionId,
      moves: {
        parseStatus: { from: ["queued", "processing"], to: "failed" },
      },
      guard: eq(libraryRevisions.organizationId, organizationId),
      set: {
        errorCode,
        errorMessage,
        updatedAt: new Date(),
      },
      recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
    });
    const jobId = await findLibraryParseJobId({
      tx,
      organizationId,
      revisionId,
    });
    if (jobId !== null) {
      await transitionLifecycle({
        tx,
        spec: LIBRARY_INGESTION_JOB_LIFECYCLE,
        id: jobId,
        moves: {
          status: { from: ["queued", "processing"], to: "failed" },
        },
        guard: eq(libraryIngestionJobs.organizationId, organizationId),
        set: {
          lastErrorCode: errorCode,
          lastErrorMessage: errorMessage,
          updatedAt: new Date(),
        },
        recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
      });
    }
  });
  if (Result.isError(failedResult)) {
    observeFailure(failedResult.error, {
      sink: LIBRARY_PARSE_FAILED_STATUS_SINK,
    });
  }
};

/**
 * Finalizes a parsed library revision inside an active transaction: transitions
 * parse status, activates the revision when ready, and completes its parse job.
 */
export const publishParsedLibraryRevision = async ({
  tx,
  organizationId,
  editionId,
  revisionId,
  processorVersion,
  parseStatus,
  completenessManifest,
  toc,
  recordAuditEvent,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  processorVersion: number;
  parseStatus: "incomplete" | "ready";
  completenessManifest: LibraryCompletenessManifest;
  toc: LibraryTocNode[];
  recordAuditEvent: AuditRecorder;
}): Promise<void> => {
  await transitionLifecycle({
    tx,
    spec: LIBRARY_REVISION_PARSE_LIFECYCLE,
    id: revisionId,
    moves: {
      parseStatus: { from: ["queued", "processing"], to: parseStatus },
    },
    guard: eq(libraryRevisions.organizationId, organizationId),
    set: {
      processorVersion,
      completenessManifest,
      toc,
      errorCode: null,
      errorMessage: null,
      updatedAt: new Date(),
    },
    recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
  });

  if (parseStatus === "ready") {
    await tx
      .update(libraryEditions)
      .set({ activeRevisionId: revisionId, updatedAt: new Date() })
      .where(
        and(
          eq(libraryEditions.id, editionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      );
  }

  const jobId = await findLibraryParseJobId({
    tx,
    organizationId,
    revisionId,
  });
  if (jobId !== null) {
    await transitionLifecycle({
      tx,
      spec: LIBRARY_INGESTION_JOB_LIFECYCLE,
      id: jobId,
      moves: {
        status: { from: ["queued", "processing"], to: "completed" },
      },
      guard: eq(libraryIngestionJobs.organizationId, organizationId),
      set: {
        lastErrorCode: null,
        lastErrorMessage: null,
        updatedAt: new Date(),
      },
      recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
    });
  }

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
    resourceId: editionId,
    changes: {
      revisionPublished: {
        old: null,
        new: {
          revisionId,
          parseStatus,
          sectionCount: completenessManifest.sectionCount,
        },
      },
    },
  });
};

export const processLibraryParseRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  file,
  lawReaders,
  caseLawExtractor,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  file: ScannedFile;
  /** What was read of the law before the revision was stored. */
  lawReaders: LawReaders;
  caseLawExtractor?: LibraryCaseLawCitationExtractor;
  recordAuditEvent: AuditRecorder;
}): Promise<
  Result<ProcessedLibraryRevision, IngestBookError | SafeDbError>
> => {
  const started = await safeDb(async (tx) => {
    await transitionLifecycle({
      tx,
      spec: LIBRARY_REVISION_PARSE_LIFECYCLE,
      id: revisionId,
      moves: {
        parseStatus: {
          from: ["queued", "incomplete", "failed"],
          to: "processing",
        },
      },
      guard: eq(libraryRevisions.organizationId, organizationId),
      set: { updatedAt: new Date() },
      recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
    });
    const jobId = await findLibraryParseJobId({
      tx,
      organizationId,
      revisionId,
    });
    if (jobId !== null) {
      await transitionLifecycle({
        tx,
        spec: LIBRARY_INGESTION_JOB_LIFECYCLE,
        id: jobId,
        moves: {
          status: { from: ["queued", "failed"], to: "processing" },
        },
        guard: eq(libraryIngestionJobs.organizationId, organizationId),
        set: {
          attemptCount: sql`${libraryIngestionJobs.attemptCount} + 1`,
          updatedAt: new Date(),
        },
        recordTransitionAuditEvent: NOOP_LIBRARY_TRANSITION_AUDIT,
      });
    }
    return file.mimeType === PDF_MIME_TYPE
      ? await libraryProcessingMode(tx, organizationId)
      : DEFAULT_DOCUMENT_PROCESSING_MODE;
  });
  if (Result.isError(started)) {
    return started;
  }

  const {
    result: ingested,
    processorVersion,
    errorCode,
  } = await ingestLibrarySourceFile(file, started.value);
  if (Result.isError(ingested)) {
    await markRevisionParseFailed({
      safeDb,
      organizationId,
      revisionId,
      errorCode,
      errorMessage: ingested.error.message,
    });
    return ingested;
  }

  const { completenessManifest } = ingested.value;
  const parseStatus = completenessManifest.truncated ? "incomplete" : "ready";

  const { rows: sectionRows, toc: boundToc } = bindBookSections(ingested.value);

  const committed = await safeDb(async (tx) => {
    if (sectionRows.length > 0) {
      await tx.insert(librarySections).values(
        sectionRows.map(({ id, section, parentSectionId }) => ({
          id,
          organizationId,
          editionId,
          revisionId,
          sectionIndex: section.sectionIndex,
          slug: section.slug,
          title: section.title,
          headingLevel: section.headingLevel,
          parentSectionId,
          blocks: section.blocks,
          notes: section.notes,
          pageProvenance: arrayOrEmpty(section.pageProvenance),
          plainText: section.plainText,
          searchVector: sql`to_tsvector('simple', ${section.plainText})`,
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
      toc: boundToc,
      recordAuditEvent,
    });
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      resourceId: editionId,
      changes: {
        sectionsPersisted: {
          old: null,
          new: { revisionId, count: sectionRows.length },
        },
      },
    });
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

  const citations = await extractAndPersistCitations({
    safeDb,
    organizationId,
    editionId,
    revisionId,
    sections: sectionRows.map(({ id, section }) => ({
      id,
      sectionIndex: section.sectionIndex,
      slug: section.slug,
      title: section.title,
      blocks: section.blocks,
      notes: section.notes,
      stated: section.stated,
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
