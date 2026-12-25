/**
 * The one place a chat's file becomes a document of a matter, whoever asks:
 * a member from the file's card, or a run on their computer through
 * `save_document`.
 *
 * The caller must be able to read the file, which is reading its chat, and to
 * add documents to the matter. The document gets the bytes a download of the
 * file gives, also when the chat was anonymized since: what a chat hides from
 * a model it never hides from someone who can read the chat.
 *
 * A file is saved to a matter once. The link to its document is written with
 * the document, so a second click, a retry after a lost answer and two saves
 * at once all end with the first document. A matter that already holds the
 * same bytes keeps its document, and the file is linked to that one.
 */
import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { classifyFailure } from "@stll/errors";

import { toSafeDbError } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import {
  chatFileDocuments,
  chatThreads,
  entities,
  userFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { readableChatThreadPredicate } from "@/api/lib/chat/thread-access";
import {
  authorizeDocumentWriteAccess,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import {
  createEntityFromBufferOnce,
  SameBytesFiledError,
} from "@/api/lib/entities/create-from-buffer";
import { documentCreateHandlerError } from "@/api/lib/entities/document-create-handler-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedUserFileKey } from "@/api/lib/file-key";
import { scanFilePartForSave } from "@/api/lib/file-scan/scan-file-for-save";
import {
  detectFileEncryption,
  uploadFileEncryption,
} from "@/api/lib/files/detect-file-encryption";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { isPgError } from "@/api/lib/pg-error";
import { readS3BytesBounded } from "@/api/lib/s3";
import { storageFailureReason } from "@/api/lib/s3-presign";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withTimeout } from "@/api/lib/with-timeout";

const FILE_READ_TIMEOUT_MS = 30_000;

const PG_FOREIGN_KEY_VIOLATION = "23503";

type SavedChatFile = {
  entityId: SafeId<"entity">;
  name: string;
  /** Whether this call made the document or found it already there. */
  outcome: "created" | "already-saved";
};

type SaveChatFileToMatterOptions = {
  member: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    role: AuthorizedMemberRole;
  };
  file: {
    id: SafeId<"userFile">;
    /** The chat the file must belong to. */
    threadId: SafeId<"chatThread">;
    /** Reads the chat as the member does. */
    safeDb: SafeDb;
  };
  destination: {
    workspaceId: SafeId<"workspace">;
    /** The matter as the member may reach it now; null when they cannot. */
    workspace: AccessibleWorkspace | null;
    parentId: SafeId<"entity"> | null;
    /** The document's name; the file's own when absent. */
    name?: string | undefined;
    scopedDb: ScopedDb;
    safeDb: SafeDb;
    /** Bound to the destination matter. */
    recordAuditEvent: AuditRecorder;
  };
  signal: AbortSignal;
  createEntity?: typeof createEntityFromBufferOnce | undefined;
};

type LinkKey = {
  userFileId: SafeId<"userFile">;
  workspaceId: SafeId<"workspace">;
};

/** The document the file was saved to in the matter, if the caller sees it. */
const readSavedDocumentOnTx = async (
  tx: Transaction,
  { userFileId, workspaceId }: LinkKey,
) =>
  (
    await tx
      .select({ entityId: entities.id, name: entities.name })
      .from(chatFileDocuments)
      .innerJoin(
        entities,
        and(
          eq(entities.id, chatFileDocuments.entityId),
          eq(entities.workspaceId, chatFileDocuments.workspaceId),
        ),
      )
      .where(
        and(
          eq(chatFileDocuments.userFileId, userFileId),
          eq(chatFileDocuments.workspaceId, workspaceId),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

type LinkExistingDocumentOptions = {
  link: LinkKey & { entityId: SafeId<"entity"> };
  safeDb: SafeDb;
};

/**
 * Remembers which existing document holds the file, and answers the document
 * the file is linked to: an earlier link stays. Null when the document was
 * deleted since it was found.
 */
const linkExistingDocument = async ({
  link,
  safeDb,
}: LinkExistingDocumentOptions) => {
  const linked = await safeDb(async (tx) => {
    // audit: skip — where a chat's file was saved; neither the file nor the
    // document changes.
    await tx.insert(chatFileDocuments).values(link).onConflictDoNothing();
    return await readSavedDocumentOnTx(tx, link);
  });
  return Result.isError(linked) &&
    isPgError(linked.error, PG_FOREIGN_KEY_VIOLATION)
    ? Result.ok(null)
    : linked;
};

const fileNotFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "User file not found",
  });

/** One file of a chat the member can read, with its stored bytes. */
export const readChatFile = async ({
  file: { id, safeDb, threadId },
  member: { organizationId, userId },
  signal,
}: Pick<SaveChatFileToMatterOptions, "file" | "signal"> & {
  member: Pick<
    SaveChatFileToMatterOptions["member"],
    "organizationId" | "userId"
  >;
}): Promise<
  Result<
    { bytes: Uint8Array; fileName: string; mimeType: string },
    HandlerError | SafeDbError
  >
> =>
  await Result.gen(async function* () {
    const row = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select({
              fileName: userFiles.fileName,
              mimeType: userFiles.mimeType,
              s3Key: userFiles.s3Key,
              userId: userFiles.userId,
            })
            .from(userFiles)
            .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
            .where(
              and(
                eq(userFiles.id, id),
                eq(userFiles.threadId, threadId),
                readableChatThreadPredicate({ organizationId, userId }),
              ),
            )
            .limit(1)
            .then((rows) => rows.at(0)),
      ),
    );
    if (row === undefined) {
      return Result.err(fileNotFound());
    }
    const key = storedUserFileKey({
      key: row.s3Key,
      organizationId,
      uploaderUserId: brandPersistedUserId(row.userId),
    });
    if (key === null) {
      return Result.err(fileNotFound());
    }
    const bytes = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await withTimeout(
            async (readSignal) =>
              await readS3BytesBounded({
                key,
                maxBytes: FILE_SIZE_LIMIT_BYTES.document,
                signal: readSignal,
              }),
            {
              label: "Chat file storage read",
              timeoutMs: FILE_READ_TIMEOUT_MS,
              signal,
            },
          ),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 503,
              code: "internal_error",
              message: "The file could not be read from storage",
              retryable: true,
              cause,
            }),
            storageFailureReason(cause),
          ),
      }),
    );
    return Result.ok({
      bytes,
      fileName: row.fileName,
      mimeType: row.mimeType,
    });
  });

/** Saves one file of a chat to a matter: see the module's comment. */
export const saveChatFileToMatter = async ({
  createEntity = createEntityFromBufferOnce,
  destination,
  file,
  member,
  signal,
}: SaveChatFileToMatterOptions): Promise<
  Result<SavedChatFile, HandlerError | SafeDbError>
> =>
  await Result.gen(async function* () {
    const { workspaceId } = destination;
    const access = authorizeDocumentWriteAccess({
      authority: member.role,
      workspace: destination.workspace,
      operation: { type: "create", workspaceId },
    });
    if (Result.isError(access)) {
      return Result.err(documentWriteRefusalHandlerError(access.error));
    }
    const link: LinkKey = { userFileId: file.id, workspaceId };
    const readSaved = async () =>
      await destination.safeDb(
        async (tx) => await readSavedDocumentOnTx(tx, link),
      );

    // The file is read first: whoever cannot read it learns nothing of where
    // it was saved.
    const { bytes, fileName, mimeType } = yield* Result.await(
      readChatFile({ file, member, signal }),
    );
    const saved = yield* Result.await(readSaved());
    if (saved !== null) {
      return Result.ok({ ...saved, outcome: "already-saved" as const });
    }

    const { scanned, scanWarnings } = yield* Result.await(
      scanFilePartForSave({ bytes, fileName, mimeType }),
    );
    const encryption = uploadFileEncryption(
      await detectFileEncryption({ mimeType, scanned }),
      handlerErrorContext("chatFile.detectEncryption", {
        mimeType,
        sizeBytes: String(scanned.bytes.byteLength),
      }),
    );
    if (encryption === null) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: "file_corrupted",
          message: "Failed to open PDF: file appears corrupted",
        }),
      );
    }

    const written = await Result.tryPromise({
      try: async () =>
        await createEntity({
          authority: CALLER_AUTHORIZED,
          scopedDb: destination.scopedDb,
          organizationId: member.organizationId,
          workspaceId,
          userId: member.userId,
          recordAuditEvent: destination.recordAuditEvent,
          buffer: scanned.bytes,
          fileName: destination.name ?? fileName,
          mimeType,
          encryption,
          parentId: destination.parentId,
          provenance: { type: "chat_file", sourceFileId: file.id },
          scanWarnings,
          afterCreate: async (tx, { entityId }) => {
            // audit: skip — the document's own creation entry, in this
            // transaction, names the chat file it came from.
            await tx.insert(chatFileDocuments).values({ ...link, entityId });
          },
        }),
      catch: toSafeDbError,
    });
    if (Result.isError(written)) {
      // A lost commit answer, or another save of this file that won.
      const winner = yield* Result.await(readSaved());
      return winner === null
        ? Result.err(written.error)
        : Result.ok({ ...winner, outcome: "already-saved" as const });
    }
    const created = written.value;
    if (Result.isOk(created)) {
      return Result.ok({
        entityId: created.value.entityId,
        name: created.value.fileName,
        outcome: "created" as const,
      });
    }
    if (!SameBytesFiledError.is(created.error)) {
      return Result.err(documentCreateHandlerError(created.error));
    }
    // The creating transaction read this document under the caller's own row
    // security, so it is one they can open.
    const existing = yield* Result.await(
      linkExistingDocument({
        link: { ...link, entityId: created.error.entityId },
        safeDb: destination.safeDb,
      }),
    );
    if (existing !== null) {
      return Result.ok({ ...existing, outcome: "already-saved" as const });
    }
    return Result.err(
      new HandlerError({
        status: 409,
        code: "conflict",
        message:
          "The matter's documents changed while the file was saved. Try again.",
        retryable: true,
      }),
    );
  });
