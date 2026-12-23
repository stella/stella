import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { LIBRARY_WORK_NOT_FOUND_CODE } from "@stll/api-contract/library";
import { Temporal } from "@stll/time";

import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import {
  extractCitations,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  libraryWorkParamsSchema,
  uploadEditionMetadataFields,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { retirePublishedObjectCleanupIntentsInTransaction } from "@/api/lib/buffer-intent-reconciliation";
import { fileSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIBRARY_EDITION_COLUMNS } from "@/api/lib/library/library-columns";
import { processLibraryParseRevision } from "@/api/lib/library/process-revision";
import {
  cleanupLibrarySourceObject,
  lockLibrarySourcePublication,
  scanLibrarySourceFile,
  storeLibraryEditionSource,
} from "@/api/lib/library/source-upload";
import {
  readMarkdownBooks,
  readStatedLawBeforeSaving,
} from "@/api/lib/library/stated-law-before-saving";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const uploadLibraryEditionBodySchema = v.strictObject({
  ...uploadEditionMetadataFields,
  source: fileSchema({
    maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument,
  }),
});

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason: "Creates a new library edition and revision under a single work.",
  },
  contentDelivery: {
    type: "none",
    reason:
      "Stores a scanned library edition source file and returns edition and revision metadata.",
  },
  description:
    "Upload a scanned DOCX source file as a new edition of an internal library work and enqueue durable parse ingestion.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: {
      field: "source",
      required: true,
      mediaTypes: [],
    },
    alternative: {
      type: "none",
      reason: "A library edition requires an uploaded source file.",
    },
  },
  params: libraryWorkParamsSchema,
  body: uploadLibraryEditionBodySchema,
} satisfies HandlerConfig;

const uploadLibraryEdition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, params, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { workId } = params;

    const existingWork = yield* Result.await(
      safeDb(async (tx) => {
        const [work] = await tx
          .select({ id: libraryWorks.id })
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);
        return work ?? null;
      }),
    );

    if (!existingWork) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }

    const scannedSource = yield* Result.await(
      scanLibrarySourceFile(body.source),
    );

    const lawReaders = yield* Result.await(
      readStatedLawBeforeSaving({
        books: await readMarkdownBooks([scannedSource.file]),
        editorialCutoffDate: body.editorialCutoffDate ?? null,
        now: Temporal.Now.instant(),
      }),
    );

    const editionId = createSafeId<"libraryEdition">();
    const revisionId = createSafeId<"libraryRevision">();
    const jobId = createSafeId<"libraryIngestionJob">();

    const stored = yield* Result.await(
      storeLibraryEditionSource({
        safeDb,
        organizationId,
        editionId,
        source: scannedSource,
      }),
    );

    const publicationYear =
      body.publicationYear !== undefined
        ? parseIntegerToken(body.publicationYear, {
            sign: "unsigned",
          }).unwrapOr(null)
        : null;

    const persisted = await safeDb(async (tx) => {
      await lockLibrarySourcePublication(tx, organizationId, stored.intentIds);

      const [edition] = await tx
        .insert(libraryEditions)
        .values({
          id: editionId,
          organizationId,
          workId,
          editionLabel: body.editionLabel,
          publicationYear,
          isbn: body.isbn ?? null,
          primaryActEliOverride: body.primaryActEliOverride ?? null,
          editorialCutoffDate: body.editorialCutoffDate ?? null,
          sourceObjectKey: stored.objectKey,
          scanState: stored.scanState,
          sourceSha256Hex: scannedSource.sha256Hex,
          sourceMime: scannedSource.mimeType,
          sourceFilename: scannedSource.fileName,
          sourceByteSize: scannedSource.byteSize,
          createdBy: user.id,
          updatedBy: user.id,
        })
        .returning(LIBRARY_EDITION_COLUMNS);

      if (!edition) {
        return panic("Library edition insert returned no row");
      }

      const [revision] = await tx
        .insert(libraryRevisions)
        .values({
          id: revisionId,
          organizationId,
          editionId,
          revisionNumber: 1,
          processorVersion: 1,
          parseStatus: "queued",
          citationStatus: "pending",
          toc: [],
        })
        .returning();

      if (!revision) {
        return panic("Library revision insert returned no row");
      }

      const [job] = await tx
        .insert(libraryIngestionJobs)
        .values({
          id: jobId,
          organizationId,
          editionId,
          revisionId,
          stage: "parse",
          status: "queued",
        })
        .returning();

      if (!job) {
        return panic("Library ingestion job insert returned no row");
      }

      await retirePublishedObjectCleanupIntentsInTransaction({
        tx,
        intentIds: stored.intentIds,
      });

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
        resourceId: edition.id,
        changes: {
          created: {
            old: null,
            new: {
              workId,
              editionLabel: edition.editionLabel,
              sourceFilename: edition.sourceFilename,
              sourceByteSize: edition.sourceByteSize,
              revisionId: revision.id,
            },
          },
        },
      });

      return { edition, revision, job };
    });

    if (Result.isError(persisted)) {
      await cleanupLibrarySourceObject({
        safeDb,
        organizationId,
        objectKey: stored.objectKey,
        intentIds: stored.intentIds,
        writeState: stored.writeState,
      });
      return persisted;
    }

    const processed = await processLibraryParseRevision({
      safeDb,
      organizationId,
      editionId,
      revisionId,
      file: scannedSource.file,
      lawReaders,
      caseLawExtractor: {
        extractCitations,
        normalizeDecisionIdentifierValueIn,
      },
      recordAuditEvent,
    });

    if (Result.isOk(processed)) {
      return Result.ok({
        edition: {
          ...persisted.value.edition,
          activeRevisionId:
            processed.value.parseStatus === "ready" ? revisionId : null,
        },
        revision: {
          ...persisted.value.revision,
          parseStatus: processed.value.parseStatus,
        },
        job: {
          ...persisted.value.job,
          status: "completed" as const,
        },
        statedLinks: processed.value.citations,
      });
    }

    return Result.ok({
      edition: persisted.value.edition,
      revision: {
        ...persisted.value.revision,
        parseStatus: "failed" as const,
        errorMessage: processed.error.message,
      },
      job: {
        ...persisted.value.job,
        status: "failed" as const,
        lastErrorMessage: processed.error.message,
      },
      statedLinks: { type: "not_stored" } as const,
    });
  },
);

export default uploadLibraryEdition;
