import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  librarySections,
  type LibraryTocNode,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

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

  return Result.ok({
    revisionId,
    parseStatus,
    sectionCount: completenessManifest.sectionCount,
    blockCount: completenessManifest.blockCount,
  });
};
