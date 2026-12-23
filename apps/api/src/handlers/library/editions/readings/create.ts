import { Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
  LIBRARY_EDITION_NOT_FOUND_CODE,
} from "@stll/api-contract/library";
import { Temporal } from "@stll/time";

import { libraryEditions, libraryRevisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { libraryCaseLawExtractor } from "@/api/handlers/library/case-law-citations";
import { libraryEditionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { lockLibraryEdition } from "@/api/lib/db/aggregate-lock";
import { OCR_TIMEOUT_MS } from "@/api/lib/document-processing-ocr-result";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  assembleMultiPartLibraryRevision,
  LibraryRevisionSupersededError,
} from "@/api/lib/library/assemble-revision";
import { loadListedFiles } from "@/api/lib/library/listed-files";
import { libraryProcessingMode } from "@/api/lib/library/process-revision";
import {
  readEditionFiles,
  recordLibraryRevision,
} from "@/api/lib/library/revision-files";
import {
  readMarkdownBooks,
  readStatedLawBeforeSaving,
} from "@/api/lib/library/stated-law-before-saving";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

/**
 * After this a reading that never ended no longer holds the edition. One that
 * still runs is replaced, not mixed: only one can take the active revision.
 */
const READING_HOLDS_EDITION_MS = 2 * OCR_TIMEOUT_MS;

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason: "Reads the stored files of a single library edition again.",
  },
  contentDelivery: {
    type: "none",
    reason:
      "Reads the stored files of a library edition again and returns edition and revision metadata.",
  },
  description:
    "Read the stored files of a library edition again into a new revision. The text people read stays until the new one is ready, and stays for good when the reading fails. What was entered about the book is not changed.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryEditionParamsSchema,
} satisfies HandlerConfig;

type EditionScope = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
};

const isBeingRead = async ({
  tx,
  organizationId,
  editionId,
}: EditionScope): Promise<boolean> => {
  // Files added meanwhile make a newer revision, so any may be the one read.
  const [running] = await tx
    .select({ id: libraryRevisions.id })
    .from(libraryRevisions)
    .where(
      and(
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.organizationId, organizationId),
        inArray(libraryRevisions.parseStatus, ["queued", "processing"]),
        sql`${libraryRevisions.updatedAt} > now() - make_interval(secs => ${READING_HOLDS_EDITION_MS / 1000})`,
      ),
    )
    .limit(1);
  return running !== undefined;
};

/** Units of its files a revision is without; null where it has no text. */
const readUnitsMissing = async ({
  tx,
  organizationId,
  editionId,
  revisionId,
}: EditionScope & {
  revisionId: SafeId<"libraryRevision"> | null;
}): Promise<number | null> => {
  if (revisionId === null) {
    return null;
  }
  const [active] = await tx
    .select({ manifest: libraryRevisions.completenessManifest })
    .from(libraryRevisions)
    .where(
      and(
        eq(libraryRevisions.id, revisionId),
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.organizationId, organizationId),
      ),
    )
    .limit(1);
  return active?.manifest
    ? active.manifest.expectedUnits - active.manifest.extractedUnits
    : null;
};

const readLibraryEditionAgain = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const { editionId } = params;

    const target = yield* Result.await(
      safeDb(async (tx) => {
        const scope = { tx, organizationId, editionId };
        const files = await readEditionFiles({ ...scope, recordAuditEvent });
        const [edition] = await tx
          .select({
            workId: libraryEditions.workId,
            editorialCutoffDate: libraryEditions.editorialCutoffDate,
          })
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.id, editionId),
              eq(libraryEditions.organizationId, organizationId),
            ),
          )
          .limit(1);
        if (!files || !edition) {
          return null;
        }
        if (files.type === "incomplete") {
          return { edition, files, unitsMissing: null };
        }
        const { activeRevisionId, restoredFromRevisionId } = files;
        const missingNow = await readUnitsMissing({
          ...scope,
          revisionId: activeRevisionId,
        });
        // What the files that come back lacked was never counted in the text
        // people read, so it is no loss now.
        const missingInRestored = await readUnitsMissing({
          ...scope,
          revisionId: restoredFromRevisionId,
        });
        return {
          edition,
          files,
          unitsMissing:
            missingNow === null ? null : missingNow + (missingInRestored ?? 0),
        };
      }),
    );
    if (!target) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }
    const { edition, files, unitsMissing } = target;
    if (files.type === "incomplete" || files.files.length === 0) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
          message:
            "The files this edition was read from cannot all be listed, so reading it again would lose text. Import the book with all its files as a new edition.",
        }),
      );
    }

    const parts = yield* Result.await(
      loadListedFiles({ organizationId, files: files.files }),
    );
    const lawReaders = yield* Result.await(
      readStatedLawBeforeSaving({
        books: await readMarkdownBooks(parts.map(({ file }) => file)),
        editorialCutoffDate: edition.editorialCutoffDate,
        now: Temporal.Now.instant(),
      }),
    );

    const revisionId = createSafeId<"libraryRevision">();
    const processingMode = yield* Result.await(
      safeDb(async (tx) => {
        const scope = { tx, organizationId, editionId };
        await lockLibraryEdition(tx, { organizationId, editionId });
        if (await isBeingRead(scope)) {
          return null;
        }
        await recordLibraryRevision({
          ...scope,
          revisionId,
          recordAuditEvent,
          keptParts: files.files,
          addedParts: [],
        });
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
          resourceId: editionId,
          changes: {
            readAgain: {
              old: { revisionId: files.activeRevisionId },
              new: { revisionId, partCount: parts.length },
            },
          },
        });
        return await libraryProcessingMode(tx, organizationId);
      }),
    );
    if (processingMode === null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: LIBRARY_EDITION_BEING_READ_CODE,
          message: "This edition is being read. Try again when it is done.",
        }),
      );
    }

    const assembled = await assembleMultiPartLibraryRevision({
      safeDb,
      organizationId,
      editionId,
      revisionId,
      replacesRevisionId: files.activeRevisionId,
      unitsMissingBefore: unitsMissing,
      parts,
      processingMode,
      lawReaders,
      caseLawExtractor: libraryCaseLawExtractor,
      recordAuditEvent,
    });
    if (
      Result.isError(assembled) &&
      LibraryRevisionSupersededError.is(assembled.error)
    ) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: LIBRARY_EDITION_CHANGED_CODE,
          message: `${assembled.error.message} Try again.`,
          cause: assembled.error,
        }),
      );
    }

    return Result.ok({
      workId: edition.workId,
      editionId,
      revisionId,
      parseStatus: Result.isOk(assembled)
        ? assembled.value.parseStatus
        : ("failed" as const),
      parseError: Result.isError(assembled) ? assembled.error.message : null,
      sectionCount: Result.isOk(assembled) ? assembled.value.sectionCount : 0,
      /** What was stored of the links to the law the edition's files state. */
      statedLinks: Result.isOk(assembled)
        ? assembled.value.citations
        : ({ type: "not_stored" } as const),
    });
  },
);

export default readLibraryEditionAgain;
