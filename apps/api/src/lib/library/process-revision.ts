import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  libraryCitationOccurrences,
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
  type LibraryTocNode,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resolvePublishedDecisionIdsByKeys } from "@/api/lib/case-law/resolve-decision-ids-by-keys";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import {
  extractLibraryRevisionCitations,
  LIBRARY_CITATION_EXTRACTOR_VERSION,
  type LibraryCitationSectionInput,
} from "./extract-citations";
import {
  ingestDocxBook,
  type IngestDocxError,
  LIBRARY_DOCX_PROCESSOR_VERSION,
} from "./ingest-docx";

const bindTocSectionIds = (
  nodes: readonly LibraryTocNode[],
  idBySlug: ReadonlyMap<string, SafeId<"librarySection">>,
): LibraryTocNode[] =>
  nodes.map((node) => ({
    ...node,
    sectionId: idBySlug.get(node.slug) ?? node.sectionId,
    children: bindTocSectionIds(node.children, idBySlug),
  }));

const extractAndPersistCitations = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  sections,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  sections: readonly LibraryCitationSectionInput[];
}): Promise<void> => {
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

  if (Result.isError(editionMeta) || editionMeta.value === null) {
    return;
  }

  const meta = editionMeta.value;
  const extracted = await Result.tryPromise(
    async () =>
      await extractLibraryRevisionCitations({
        sections,
        workKind: meta.workKind,
        workPrimaryActEli: meta.workPrimaryActEli,
        editionPrimaryActEliOverride: meta.primaryActEliOverride,
        jurisdiction: meta.jurisdiction,
        language: meta.language,
        editorialCutoffDate: meta.editorialCutoffDate,
        resolveDecisionIds: resolvePublishedDecisionIdsByKeys,
      }),
  );

  if (Result.isError(extracted)) {
    await safeDb(async (tx) => {
      // audit: skip - background citation extraction failure state; user upload already audited
      await tx
        .update(libraryRevisions)
        .set({ citationStatus: "failed", updatedAt: new Date() })
        .where(
          and(
            eq(libraryRevisions.id, revisionId),
            eq(libraryRevisions.organizationId, organizationId),
          ),
        );
    });
    return;
  }

  const occurrences = extracted.value;
  await safeDb(async (tx) => {
    // audit: skip - background citation extraction publication; user upload already audited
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
        })),
      );
    }
    await tx
      .update(libraryRevisions)
      .set({
        extractorVersion: LIBRARY_CITATION_EXTRACTOR_VERSION,
        citationStatus: "ready",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(libraryRevisions.id, revisionId),
          eq(libraryRevisions.organizationId, organizationId),
        ),
      );
  });
};

export type ProcessedLibraryRevision = {
  revisionId: SafeId<"libraryRevision">;
  parseStatus: "ready" | "incomplete";
  sectionCount: number;
  blockCount: number;
};

export const processLibraryParseRevision = async ({
  safeDb,
  organizationId,
  editionId,
  revisionId,
  file,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  file: ScannedFile;
}): Promise<
  Result<ProcessedLibraryRevision, IngestDocxError | SafeDbError>
> => {
  const started = await safeDb(async (tx) => {
    // audit: skip - background ingestion worker bookkeeping; user upload already audited
    await tx
      .update(libraryRevisions)
      .set({ parseStatus: "processing", updatedAt: new Date() })
      .where(
        and(
          eq(libraryRevisions.id, revisionId),
          eq(libraryRevisions.organizationId, organizationId),
        ),
      );
    await tx
      .update(libraryIngestionJobs)
      .set({
        status: "processing",
        attemptCount: sql`${libraryIngestionJobs.attemptCount} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(libraryIngestionJobs.revisionId, revisionId),
          eq(libraryIngestionJobs.stage, "parse"),
          eq(libraryIngestionJobs.organizationId, organizationId),
        ),
      );
  });
  if (Result.isError(started)) {
    return started;
  }

  const ingested = await ingestDocxBook(file);
  if (Result.isError(ingested)) {
    await safeDb(async (tx) => {
      // audit: skip - background ingestion worker failure state; user upload already audited
      await tx
        .update(libraryRevisions)
        .set({
          parseStatus: "failed",
          errorCode: "docx_parse_failed",
          errorMessage: ingested.error.message,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(libraryRevisions.id, revisionId),
            eq(libraryRevisions.organizationId, organizationId),
          ),
        );
      await tx
        .update(libraryIngestionJobs)
        .set({
          status: "failed",
          lastErrorCode: "docx_parse_failed",
          lastErrorMessage: ingested.error.message,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(libraryIngestionJobs.revisionId, revisionId),
            eq(libraryIngestionJobs.stage, "parse"),
            eq(libraryIngestionJobs.organizationId, organizationId),
          ),
        );
    });
    return ingested;
  }

  const { sections, toc, completenessManifest } = ingested.value;
  const parseStatus = completenessManifest.truncated ? "incomplete" : "ready";

  const idBySlug = new Map<string, SafeId<"librarySection">>();
  const sectionRows = sections.map((section) => {
    const id = createSafeId<"librarySection">();
    idBySlug.set(section.slug, id);
    return { id, section };
  });

  const boundToc = bindTocSectionIds(toc, idBySlug);

  const committed = await safeDb(async (tx) => {
    // audit: skip - background ingestion worker publication; user upload already audited
    if (sectionRows.length > 0) {
      await tx.insert(librarySections).values(
        sectionRows.map(({ id, section }) => ({
          id,
          organizationId,
          editionId,
          revisionId,
          sectionIndex: section.sectionIndex,
          slug: section.slug,
          title: section.title,
          headingLevel: section.headingLevel,
          parentSectionId: null,
          blocks: section.blocks,
          notes: section.notes,
          pageProvenance: [],
          plainText: section.plainText,
          searchVector: sql`to_tsvector('simple', ${section.plainText})`,
        })),
      );
    }

    await tx
      .update(libraryRevisions)
      .set({
        processorVersion: LIBRARY_DOCX_PROCESSOR_VERSION,
        parseStatus,
        completenessManifest,
        toc: boundToc,
        errorCode: null,
        errorMessage: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(libraryRevisions.id, revisionId),
          eq(libraryRevisions.organizationId, organizationId),
        ),
      );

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

    await tx
      .update(libraryIngestionJobs)
      .set({
        status: "completed",
        lastErrorCode: null,
        lastErrorMessage: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(libraryIngestionJobs.revisionId, revisionId),
          eq(libraryIngestionJobs.stage, "parse"),
          eq(libraryIngestionJobs.organizationId, organizationId),
        ),
      );
  });

  if (Result.isError(committed)) {
    return committed;
  }

  await extractAndPersistCitations({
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
      scopeActEli: null,
    })),
  });

  return Result.ok({
    revisionId,
    parseStatus,
    sectionCount: completenessManifest.sectionCount,
    blockCount: completenessManifest.blockCount,
  });
};
