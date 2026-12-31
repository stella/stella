import { matchError, panic, Result } from "better-result";
import { and, desc, eq, inArray } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract";
import {
  chatFileSource,
  isChatFileMimeType,
  isRunOutputMimeType,
} from "@stll/api-contract/chat-file-types";
import { CHAT_QUEUE_LIMIT } from "@stll/api-contract/chat-queue";
import { unscannedContentReasons } from "@stll/api-contract/file-scan-warnings";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { CHAT_CONTEXT_FILE_MAX_MEGABYTES } from "@stll/chat-limits";
import { decodeDeclared } from "@stll/mojibake/declared-charset";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  chatLocalRunStepContents,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
  entityDeletionCleanupRequests,
  userFiles,
} from "@/api/db/schema";
import {
  CHAT_MAX_FILE_BYTES,
  chatUploadMimeType,
  isPlainTextChatFileMimeType,
} from "@/api/handlers/chat/attachment-validation";
import {
  createChatAttachmentPart,
  createChatTextPart,
  getChatAttachmentFilename,
  getChatAttachmentMimeType,
  getChatAttachmentUrl,
  isChatAttachmentPart,
} from "@/api/handlers/chat/chat-message-parts";
import { ChatError } from "@/api/handlers/chat/errors";
import { extractMessageUserFileIds } from "@/api/handlers/chat/messages/files-zip.logic";
import { captureError } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_WRITE_TIMEOUT_MS,
  cleanupObjectAfterWriter,
  lockObjectCleanupIntentsForWriter,
  OBJECT_INTENT_WORKSPACE_AVAILABILITY,
  reserveObjectCleanupIntents,
  retirePublishedObjectCleanupIntentsInTransaction,
  settleObjectCleanupIntentsAfterWriter,
} from "@/api/lib/buffer-intent-reconciliation";
import { headOf } from "@/api/lib/chat/text-head";
import {
  isDataUrlSizeLimitError,
  parseDataUrl,
  toDataUrl,
} from "@/api/lib/data-url";
import {
  lockChatThreadWithLegalHoldFence,
  requireChatThreadRow,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { handoffCommittedEntityDeletionCleanupBatch } from "@/api/lib/entity-deletion-cleanup-handoff";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createUserFileThumbnailKey, type FileKey } from "@/api/lib/file-key";
import { scannedDocxToMarkdown } from "@/api/lib/file-scan/document-parsers";
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import { observeScanFailures } from "@/api/lib/file-scan/scan-upload-handler";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  detectFileEncryption,
  encryptedContentError,
} from "@/api/lib/files/detect-file-encryption";
import { generateFileThumbnail } from "@/api/lib/files/file-thumbnail";
import { THUMBNAIL_MIME_TYPE } from "@/api/lib/files/image-derivative";
import {
  OrganizationFileUsageError,
  organizationFileUsageHandlerError,
  writeOrganizationFile,
} from "@/api/lib/files/organization-file-usage";
import type { CheckedFileWrite } from "@/api/lib/files/organization-file-usage";
import { readZipNameCodePage } from "@/api/lib/files/organization-zip-name-code-page";
import { createUserFileKey } from "@/api/lib/files/utils";
import { ModelPdf } from "@/api/lib/files/visible-pdf";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { quotedPromptName } from "@/api/lib/prompt-safety";
import { putS3ObjectWithSignal, S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import {
  MAX_FILENAME_LENGTH,
  sanitizeFilename,
} from "@/api/lib/sanitize-filename";
import { extractFileTextResult } from "@/api/lib/search/extract-content";
import { isUserFileUrl, toUserFileUrl } from "@/api/lib/user-files/types";
import { withTimeout } from "@/api/lib/with-timeout";
import type { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";

import type {
  ChatAttachmentPart,
  ChatMessage,
  ChatPart,
  PersistableChatMessage,
} from "./types";

const CHAT_ATTACHMENT_DELETE_TIMEOUT_MS = 10_000;

type UploadMessageFilesProps = {
  dependencies?: UploadUserFileDependencies;
  message: PersistableChatMessage;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

export type UploadMessageFilesError =
  | HandlerError<400 | 409 | 413 | 422 | 500 | 503>
  | LegalHoldActiveError
  | SafeDbError;

type UploadMessageFilesReturn = Result<
  UploadedChatMessage,
  UploadMessageFilesError
>;

export type UploadedChatFile = {
  id: SafeId<"userFile">;
  s3Key: FileKey;
  thumbnailS3Key: string | null;
  /** What the upload was for, and so what may name the file. */
  storedFor:
    | { type: "message"; messageId: SafeId<"chatMessage"> }
    | { type: "run-step" };
};

type UploadedChatMessage = {
  message: PersistableChatMessage;
  uploadedFiles: UploadedChatFile[];
};

export const uploadMessageFiles = async ({
  dependencies,
  message,
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  userId,
  workspaceId,
}: UploadMessageFilesProps): Promise<UploadMessageFilesReturn> => {
  if (message.role !== "user") {
    return Result.ok({ message, uploadedFiles: [] });
  }

  const uploadedFiles: UploadedChatFile[] = [];
  const parts: ChatMessage["parts"] = [];
  const fail = async (
    error: UploadMessageFilesError,
  ): Promise<UploadMessageFilesReturn> => {
    if (uploadedFiles.length === 0) {
      return Result.err(error);
    }

    const rollbackResult = await deleteUploadedChatFiles({
      files: uploadedFiles,
      recordAuditEvent,
      safeDb,
      threadId,
      userId,
      workspaceId,
    });

    if (Result.isOk(rollbackResult)) {
      return Result.err(error);
    }

    captureError(error, handlerErrorContext("chat.fail", { threadId }));
    return Result.err(rollbackResult.error);
  };

  for (const part of message.parts) {
    if (
      !isChatAttachmentPart(part) ||
      isUserFileUrl(getChatAttachmentUrl(part))
    ) {
      parts.push(part);
      continue;
    }

    const parsedPart = parseMessageFileDataUrl({ part });
    if (Result.isError(parsedPart)) {
      return await fail(parsedPart.error);
    }

    // db-await-in-loop: an upload must land before the next; a failure rolls the earlier ones back
    const uploadedFile = await uploadUserFile({
      ...(dependencies === undefined ? {} : { dependencies }),
      file: parsedPart.value,
      organizationId,
      recordAuditEvent,
      safeDb,
      threadId,
      userId,
      workspaceId,
    });
    if (Result.isError(uploadedFile)) {
      return await fail(uploadedFile.error);
    }

    uploadedFiles.push({
      id: uploadedFile.value.id,
      s3Key: uploadedFile.value.s3Key,
      thumbnailS3Key: uploadedFile.value.thumbnailS3Key,
      storedFor: { type: "message", messageId: message.id },
    });
    parts.push({
      ...createChatAttachmentPart({
        filename: uploadedFile.value.fileName,
        mimeType: uploadedFile.value.mimeType,
        unscannedContent: uploadedFile.value.unscannedContent,
        url: toUserFileUrl(uploadedFile.value.id),
      }),
    });
  }

  return Result.ok({
    message: {
      ...message,
      parts,
    },
    uploadedFiles,
  });
};

type ReadNamedFileIdsOptions = {
  files: readonly UploadedChatFile[];
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/**
 * The ids of `files` something in the thread names. A write whose answer was
 * lost may have been stored, and its message accepted from the queue since,
 * so every owner is read, under the thread lock: the queue, the message each
 * file was uploaded for (and what its newest rewrite replaced), and the steps
 * of runs. Messages are read by id, never the thread's whole history.
 */
const readNamedFileIdsOnTx = async ({
  files,
  threadId,
  tx,
}: ReadNamedFileIdsOptions): Promise<ReadonlySet<string>> => {
  const queued = await readBounded(
    tx
      .select({ uploadedFileIds: chatQueuedMessages.uploadedFileIds })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId)),
    CHAT_QUEUE_LIMIT,
  );
  if (queued.type === "overflow") {
    return panic("A chat thread holds more queued messages than its limit");
  }
  const named = new Set<string>(
    queued.rows.flatMap(({ uploadedFileIds }) => uploadedFileIds),
  );
  const messageIds = new Set<SafeId<"chatMessage">>();
  const stepFileIds: SafeId<"userFile">[] = [];
  for (const { id, storedFor } of files) {
    switch (storedFor.type) {
      case "message":
        messageIds.add(storedFor.messageId);
        break;
      case "run-step":
        stepFileIds.push(id);
        break;
      default:
        storedFor satisfies never;
        return panic("Unhandled uploaded chat file owner");
    }
  }
  if (messageIds.size > 0) {
    const ids = [...messageIds];
    const stored = await tx
      .select({ content: chatMessages.content })
      .from(chatMessages)
      .where(
        and(eq(chatMessages.threadId, threadId), inArray(chatMessages.id, ids)),
      )
      .limit(ids.length);
    const rewritten = await tx
      .selectDistinctOn([chatMessageRewrites.messageId], {
        content: chatMessageRewrites.content,
      })
      .from(chatMessageRewrites)
      .where(
        and(
          eq(chatMessageRewrites.threadId, threadId),
          inArray(chatMessageRewrites.messageId, ids),
        ),
      )
      .orderBy(
        chatMessageRewrites.messageId,
        desc(chatMessageRewrites.createdAt),
      )
      .limit(ids.length);
    for (const { content } of [...stored, ...rewritten]) {
      for (const id of extractMessageUserFileIds(content.data)) {
        named.add(id);
      }
    }
  }
  if (stepFileIds.length > 0) {
    const steps = await tx
      .select({ userFileId: chatLocalRunStepContents.userFileId })
      .from(chatLocalRunStepContents)
      .where(
        and(
          eq(chatLocalRunStepContents.threadId, threadId),
          inArray(chatLocalRunStepContents.userFileId, stepFileIds),
        ),
      )
      .limit(stepFileIds.length);
    for (const { userFileId } of steps) {
      if (userFileId !== null) {
        named.add(userFileId);
      }
    }
  }
  return named;
};

/** Delete those of `files` nothing in the thread names. */
export const deleteUploadedChatFiles = async ({
  files,
  recordAuditEvent,
  safeDb,
  threadId,
  userId,
  workspaceId,
}: {
  files: readonly UploadedChatFile[];
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<
  Result<void, HandlerError<500> | LegalHoldActiveError | SafeDbError>
> => {
  if (files.length === 0) {
    return Result.ok();
  }

  const deleteDbResult = await safeDb(async (tx) => {
    // The uploader's own files of a thread they may read (their own, or one
    // they co-work in); row security keeps the delete to their rows.
    const thread = await tx.query.chatThreads.findFirst({
      where: { id: { eq: threadId } },
      columns: { organizationId: true },
    });
    if (!thread) {
      return Result.ok({ requestIds: [] });
    }
    // A write whose answer was lost holds this lock until it commits, so
    // what it stored is read after it.
    await lockChatThreadWithLegalHoldFence({
      organizationId: thread.organizationId,
      threadId,
      tx,
    });
    const hold = await requireNoHold({
      tx,
      organizationId: thread.organizationId,
      target: { type: "thread", threadId },
    });
    if (hold.isErr()) {
      return Result.err(hold.error);
    }
    const kept = await readNamedFileIdsOnTx({ files, threadId, tx });
    const unused = files.filter(({ id }) => !kept.has(id));
    if (unused.length === 0) {
      return Result.ok({ requestIds: [] });
    }
    const requestId = createSafeId<"entityDeletionCleanupRequest">();
    await tx.insert(entityDeletionCleanupRequests).values({
      id: requestId,
      organizationId: thread.organizationId,
      workspaceId,
      s3Keys: unused.flatMap((file) =>
        file.thumbnailS3Key ? [file.s3Key, file.thumbnailS3Key] : [file.s3Key],
      ),
    });
    await tx.delete(userFiles).where(
      and(
        eq(userFiles.threadId, threadId),
        eq(userFiles.userId, userId),
        inArray(
          userFiles.id,
          unused.map((file) => file.id),
        ),
      ),
    );
    await recordAuditEvent(
      tx,
      unused.map((file) => ({
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_FILE,
        resourceId: file.id,
        workspaceId,
        metadata: { threadId, s3Key: file.s3Key },
      })),
    );
    return Result.ok({ requestIds: [requestId] });
  });
  const checked = deleteDbResult.andThen((outcome) => outcome);
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  await handoffCommittedEntityDeletionCleanupBatch({
    captureDeliveryError: captureError,
    enqueueCleanup: enqueueEntityDeletionCleanup,
    requestIds: checked.value.requestIds,
  });
  return Result.ok();
};

/**
 * What `deleteChatFilesOnTx` did: deleted the files, with the cleanup to hand
 * to its worker after commit (`handOffChatFileCleanup`), or nothing, because
 * a legal hold keeps the thread's files.
 */
type ChatFilesDeletion =
  | {
      type: "deleted";
      cleanup: SafeId<"entityDeletionCleanupRequest">[];
    }
  | { type: "held" };

/**
 * Delete chat files `fileIds` of the member's thread in `tx`: their rows, and
 * a durable instruction to remove their stored objects. Under a legal hold on
 * the thread the files stay with it. The caller holds the thread's row.
 */
export const deleteChatFilesOnTx = async ({
  fileIds,
  organizationId,
  recordAuditEvent,
  threadId,
  tx,
  userId,
  workspaceId,
}: {
  fileIds: readonly SafeId<"userFile">[];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<ChatFilesDeletion> => {
  if (fileIds.length === 0) {
    return { type: "deleted", cleanup: [] };
  }
  requireChatThreadRow(tx, threadId);
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "thread", threadId },
  });
  if (hold.isErr()) {
    return { type: "held" };
  }
  const files = await tx
    .select({
      id: userFiles.id,
      s3Key: userFiles.s3Key,
      thumbnailFileId: userFiles.thumbnailFileId,
    })
    .from(userFiles)
    .where(
      and(
        inArray(userFiles.id, [...fileIds]),
        eq(userFiles.threadId, threadId),
        eq(userFiles.userId, userId),
      ),
    );
  if (files.length === 0) {
    return { type: "deleted", cleanup: [] };
  }
  const requestId = createSafeId<"entityDeletionCleanupRequest">();
  await tx.insert(entityDeletionCleanupRequests).values({
    id: requestId,
    organizationId,
    workspaceId,
    s3Keys: files
      .flatMap((file) =>
        file.thumbnailFileId
          ? [
              file.s3Key,
              createUserFileThumbnailKey({
                sourceKey: file.s3Key,
                thumbnailFileId: file.thumbnailFileId,
                organizationId,
                uploaderUserId: userId,
              }),
            ]
          : [file.s3Key],
      )
      .filter((key) => key !== null),
  });
  await tx.delete(userFiles).where(
    inArray(
      userFiles.id,
      files.map((file) => file.id),
    ),
  );
  await recordAuditEvent(
    tx,
    files.map((file) => ({
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_FILE,
      resourceId: file.id,
      workspaceId,
      metadata: { threadId, s3Key: file.s3Key },
    })),
  );
  return { type: "deleted", cleanup: [requestId] };
};

/** Hand the committed cleanup of `deleteChatFilesOnTx` to its worker. */
export const handOffChatFileCleanup = async (
  requestIds: readonly SafeId<"entityDeletionCleanupRequest">[],
): Promise<void> => {
  await handoffCommittedEntityDeletionCleanupBatch({
    captureDeliveryError: captureError,
    enqueueCleanup: enqueueEntityDeletionCleanup,
    requestIds: [...requestIds],
  });
};

type HydrateFilePartProps = {
  extractedText: string | null;
  fileName: string;
  mimeType: string;
  sendMode: ChatSendMode;
  s3Key: FileKey;
  /** The organization's, for an archive among the attachments. */
  zipNameCodePage: ZipNameCodePage;
};

export type HydratedFilePart =
  | {
      // A text-extractable attachment hydrated to a `text`
      // content part, or any part that carries anonymizable text. Text is
      // universal across provider adapters, so this is never modality-gated.
      cache: { status: "unchanged" } | { status: "write"; text: string };
      part: ChatPart;
      type: "anonymizable";
    }
  /** Nothing stella can anonymize; the caller refuses the send. */
  | { type: "blocked" }
  | {
      part: ChatAttachmentPart;
      type: "rawOverride";
    };

export const canHydrateFilePartAsPlainText = (mimeType: string): boolean =>
  isPlainTextChatFileMimeType(mimeType);

/** A PDF for the model, or the refusal the person sees. */
export const readChatModelPdf = async (bytes: Uint8Array) =>
  (await ModelPdf.read(bytes)).mapError((error) =>
    matchError(error, {
      PdfNotCheckedError: (cause) =>
        new HandlerError({
          status: 422,
          code: CHAT_INPUT_REFUSAL_CODE.pdfNotChecked,
          message: cause.message,
          cause,
        }),
      HiddenTextNotRemovedError: (cause) =>
        new HandlerError({
          status: 422,
          code: CHAT_INPUT_REFUSAL_CODE.pdfHiddenText,
          message: cause.message,
          cause,
        }),
      // Never a refusal of the file: this read takes no signal to cancel it.
      ModelPdfCancelledError: () =>
        panic("A PDF read without a signal was cancelled"),
    }),
  );

const REFUSED_PDF_CODES: ReadonlySet<unknown> = new Set([
  CHAT_INPUT_REFUSAL_CODE.pdfHiddenText,
  CHAT_INPUT_REFUSAL_CODE.pdfNotChecked,
]);

/** Whether `error` is `readChatModelPdf`'s refusal of the file itself. */
export const isRefusedChatPdf = (error: unknown): boolean =>
  error instanceof HandlerError && REFUSED_PDF_CODES.has(error.code);

/** Stands for a file the model does not get, so that it can say so. */
export const leftOutFileText = (fileName: string): string =>
  `Attached file ${quotedPromptName({ maxLength: MAX_FILENAME_LENGTH, text: fileName })} is not included, because it could not be checked. You do not have its contents: say so when it matters.`;

export type RawChatFile =
  | { type: "image"; bytes: Uint8Array; mimeType: string }
  | { type: "pdf"; pdf: ModelPdf };

export const createRawChatFilePart = (
  file: RawChatFile,
  fileName: string,
): ChatAttachmentPart => {
  const metadata = { filename: fileName };
  switch (file.type) {
    case "image":
      return {
        type: "image",
        source: {
          type: "url",
          value: toDataUrl(file.bytes, file.mimeType),
          mimeType: file.mimeType,
        },
        metadata,
      };
    case "pdf":
      return {
        type: "document",
        source: {
          type: "data",
          value: file.pdf.toBase64(),
          mimeType: PDF_MIME_TYPE,
        },
        metadata,
      };
    default:
      file satisfies never;
      return panic("Unhandled raw chat file");
  }
};

/**
 * Wraps extracted attachment text with a filename header so the model has the
 * same context a `document` part's filename metadata used to carry. The header
 * is provider-bound context, not user-facing UI; the user still sees the
 * attachment chip from the persisted reference part.
 */
export const attachmentText = ({
  fileName,
  content,
}: {
  fileName: string;
  content: string;
}): string =>
  `Attached file ${quotedPromptName({ maxLength: MAX_FILENAME_LENGTH, text: fileName })}:\n\n${content}`;

// A chat attachment is read whole and then cut to the chat context limit; it
// is not a windowed document read.
const extractChatAttachmentText = async (
  file: ScannedFile,
  zipNameCodePage: ZipNameCodePage,
) =>
  (
    await extractFileTextResult(file, {
      includeContainerAttachments: true,
      zipNameCodePage,
    })
  ).map((extracted) => {
    const text = extracted?.trim();
    return text ? headOf(text, LIMITS.chatContextFileMaxChars) : null;
  });

export const hydrateFilePart = async ({
  extractedText,
  fileName,
  mimeType: storedMimeType,
  sendMode,
  s3Key,
  zipNameCodePage,
}: HydrateFilePartProps) =>
  await Result.gen(async function* () {
    const mimeType = chatUploadMimeType({ fileName, mimeType: storedMimeType });
    const requiresPlainText = sendMode === CHAT_SEND_MODE.anonymized;
    if (requiresPlainText && !canHydrateFilePartAsPlainText(mimeType)) {
      return Result.ok<HydratedFilePart>({ type: "blocked" });
    }

    const source = chatFileSource(mimeType);
    if (extractedText !== null) {
      if (source !== "extracted-text") {
        return panic(
          "Only worker-extracted chat attachments may carry cached text",
        );
      }
      const text = extractedText.trim();
      if (!text) {
        return panic("Cached chat attachment text must not be empty");
      }

      return Result.ok<HydratedFilePart>({
        cache: { status: "unchanged" },
        part: createChatTextPart(attachmentText({ fileName, content: text })),
        type: "anonymizable",
      });
    }

    const stored = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await readStoredFile({ key: s3Key, mimeType, fileName }),
        catch: (cause) =>
          new ChatError({
            message: "Failed to read chat attachment",
            cause,
          }),
      }),
    );
    const buffer = stored.bytes;
    const bytes = new Uint8Array(buffer);

    // Text-extractable formats are ALWAYS reduced to a `text` content part
    // before dispatch. Text is universal across provider adapters, so it is
    // never modality-gated and never crashes a stream (unlike a `document`
    // part, which the Mistral adapter rejects unless it is a PDF). rawOverride
    // ("anonymization off") means "skip anonymization", NOT "ship raw bytes":
    // providers need the readable content. Only genuine binary formats (image,
    // PDF) are sent raw, in the fallthrough below. Ordering is load-bearing —
    // a rawOverride short-circuit placed before these branches (the previous
    // shape) made the extraction dead code whenever anonymization was off (the
    // default), shipping raw docx that every adapter rejects. The persisted
    // `userfile://` reference part (see `uploadMessageFiles`) still renders the
    // attachment chip; only the provider-bound copy becomes text.
    if (source === "plain-text") {
      return Result.ok<HydratedFilePart>({
        cache: { status: "unchanged" },
        part: createChatTextPart(
          attachmentText({
            fileName,
            // Cap like the DOCX branch: a text/csv/md attachment can be up to
            // the full upload size, and the model context budget is bounded.
            content: headOf(
              decodeDeclared(bytes, { contentType: storedMimeType }).text,
              LIMITS.chatContextFileMaxChars,
            ),
          }),
        ),
        type: "anonymizable",
      });
    }

    if (source === "docx-markdown") {
      // Use folio's structure-preserving Markdown extraction (headings,
      // tables, lists, content controls) rather than a flat paragraph join:
      // document structure is high-signal context for the model reading a
      // legal document.
      const markdown = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            headOf(
              await scannedDocxToMarkdown(stored, undefined, "interactive"),
              LIMITS.chatContextFileMaxChars,
            ),
          catch: (cause) =>
            docxParserRefusalHandlerError(cause) ??
            new ChatError({
              message: "Failed to extract text from chat DOCX attachment",
              cause,
            }),
        }),
      );

      const text = markdown.trim();
      if (!text) {
        if (requiresPlainText) {
          return Result.ok<HydratedFilePart>({ type: "blocked" });
        }
        return Result.err(
          new HandlerError({
            code: CHAT_INPUT_REFUSAL_CODE.attachmentNoText,
            status: 422,
            message: "Chat DOCX attachment did not contain extractable text",
          }),
        );
      }

      return Result.ok<HydratedFilePart>({
        cache: { status: "unchanged" },
        part: createChatTextPart(attachmentText({ fileName, content: text })),
        type: "anonymizable",
      });
    }

    if (source === "extracted-text") {
      const extracted = yield* Result.await(
        extractChatAttachmentText(stored, zipNameCodePage).then((result) =>
          Result.mapError(
            result,
            (cause) =>
              new ChatError({
                message: "Failed to extract text from chat attachment",
                cause,
              }),
          ),
        ),
      );
      const text = extracted?.trim();
      if (!text) {
        if (requiresPlainText) {
          return Result.ok<HydratedFilePart>({ type: "blocked" });
        }
        return Result.err(
          new HandlerError({
            code: CHAT_INPUT_REFUSAL_CODE.attachmentNoText,
            status: 422,
            message: "Chat attachment did not contain extractable text",
          }),
        );
      }

      return Result.ok<HydratedFilePart>({
        cache: { status: "write", text },
        part: createChatTextPart(
          attachmentText({
            fileName,
            content: text,
          }),
        ),
        type: "anonymizable",
      });
    }

    source satisfies "native" | undefined;
    // Remaining formats are genuine binary (image, PDF). Anonymized mode
    // blocked them above (they cannot be reduced to plain text), so only
    // rawOverride reaches here; send them raw for the model to ingest natively.
    if (sendMode === CHAT_SEND_MODE.rawOverride) {
      const file: RawChatFile = mimeType.startsWith("image/")
        ? { type: "image", bytes, mimeType }
        : { type: "pdf", pdf: yield* Result.await(readChatModelPdf(bytes)) };
      return Result.ok<HydratedFilePart>({
        part: createRawChatFilePart(file, fileName),
        type: "rawOverride",
      });
    }

    return Result.ok<HydratedFilePart>({ type: "blocked" });
  });

/**
 * Reserves cleanup intents for every object of one chat file (the file and
 * its thumbnail) at once, so one upload reserves in one transaction.
 */
type ReserveChatObjectCleanupIntents = (options: {
  objectKeys: readonly [string, ...string[]];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}) => Promise<
  Result<
    ReadonlyMap<string, SafeId<"pendingUpload">[]>,
    SafeDbError | HandlerError<400>
  >
>;

export type UploadUserFileDependencies = {
  generateFileThumbnail?: typeof generateFileThumbnail;
  organizationFileUsageDb?: Parameters<typeof writeOrganizationFile>[0]["db"];
  putS3ObjectWithSignal?: typeof putS3ObjectWithSignal;
  reserveChatObjectCleanupIntents?: ReserveChatObjectCleanupIntents;
  settleObjectCleanupIntentsAfterWriter?: typeof settleObjectCleanupIntentsAfterWriter;
};

export const chatObjectCleanupWorkspaceIds = ({
  dataWorkspaceIds,
  workspaceId,
}: {
  dataWorkspaceIds: SafeId<"workspace">[];
  workspaceId: SafeId<"workspace"> | null;
}): SafeId<"workspace">[] =>
  [
    ...new Set(
      [workspaceId, ...dataWorkspaceIds].filter(
        (candidate): candidate is SafeId<"workspace"> => candidate !== null,
      ),
    ),
  ].toSorted();

const reserveChatObjectCleanupIntents: ReserveChatObjectCleanupIntents = async (
  options,
) => {
  const { objectKeys, safeDb, threadId } = options;
  const threadScopeResult = await safeDb(
    async (tx) =>
      await tx
        .select({
          dataWorkspaceIds: chatThreads.dataWorkspaceIds,
          organizationId: chatThreads.organizationId,
          workspaceId: chatThreads.workspaceId,
        })
        .from(chatThreads)
        .where(eq(chatThreads.id, threadId))
        .limit(1)
        .then((rows) => rows.at(0) ?? null),
  );
  if (Result.isError(threadScopeResult)) {
    return Result.err(threadScopeResult.error);
  }
  if (threadScopeResult.value === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
        message: "Chat thread no longer exists",
      }),
    );
  }
  const cleanupWorkspaceIds = chatObjectCleanupWorkspaceIds(
    threadScopeResult.value,
  );
  return await reserveObjectCleanupIntents({
    chatThreadId: threadId,
    objectKeys,
    organizationId: threadScopeResult.value.organizationId,
    safeDb,
    workspaceAvailability: OBJECT_INTENT_WORKSPACE_AVAILABILITY.NOT_DELETING,
    workspaceIds: cleanupWorkspaceIds,
  });
};

type ReserveUploadCleanupIntentsOptions = {
  reserve: ReserveChatObjectCleanupIntents;
  safeDb: SafeDb;
  sourceKey: string;
  /** `null` for a file stored without a thumbnail. */
  thumbnailKey: string | null;
  threadId: SafeId<"chatThread">;
};

/**
 * One upload's cleanup intents, the file's and its thumbnail's, reserved
 * together: a thumbnail is never written without recovery ownership, and
 * one upload reserves once.
 */
const reserveUploadCleanupIntents = async ({
  reserve,
  safeDb,
  sourceKey,
  thumbnailKey,
  threadId,
}: ReserveUploadCleanupIntentsOptions) => {
  const reserved = await reserve({
    objectKeys: thumbnailKey === null ? [sourceKey] : [sourceKey, thumbnailKey],
    safeDb,
    threadId,
  });
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  const idsOf = (objectKey: string) =>
    reserved.value.get(objectKey) ??
    panic("An upload's object was not reserved");
  return Result.ok({
    source: idsOf(sourceKey),
    thumbnail: thumbnailKey === null ? [] : idsOf(thumbnailKey),
  });
};

type OrganizationFileUsageDb = NonNullable<
  UploadUserFileDependencies["organizationFileUsageDb"]
>;

type ChatLedgerOptions = {
  ledgerDeleteOptions: { fileUsageDb?: OrganizationFileUsageDb };
  ledgerWriteOptions: { db?: OrganizationFileUsageDb };
};

const chatLedgerOptions = (
  db: OrganizationFileUsageDb | undefined,
): ChatLedgerOptions =>
  db === undefined
    ? { ledgerDeleteOptions: {}, ledgerWriteOptions: {} }
    : { ledgerDeleteOptions: { fileUsageDb: db }, ledgerWriteOptions: { db } };

type DiscardUnsavedChatObjectOptions = {
  intentIds: SafeId<"pendingUpload">[];
  ledgerDeleteOptions: ChatLedgerOptions["ledgerDeleteOptions"];
  objectKey: string;
  safeDb: SafeDb;
};

/**
 * Deletes a stored object whose save did not answer. The save retires every
 * intent of the object in its own transaction, so claiming one of them proves
 * that no file row committed; the others then settle with it.
 */
const discardUnsavedChatObject = async ({
  intentIds: [claimedIntentId, ...otherIntentIds],
  ledgerDeleteOptions,
  objectKey,
  safeDb,
}: DiscardUnsavedChatObjectOptions): Promise<Result<void, unknown>> => {
  if (claimedIntentId === undefined) {
    return Result.ok();
  }
  const attempt: { deletion: Result<void, unknown> | null } = {
    deletion: null,
  };
  const claimed = await cleanupObjectAfterWriter({
    deleteObject: async () => {
      const deletion = Result.flatten(
        await Result.tryPromise({
          try: async () =>
            await deleteOrganizationFileWithSignal(
              objectKey,
              AbortSignal.timeout(CHAT_ATTACHMENT_DELETE_TIMEOUT_MS),
              ledgerDeleteOptions,
            ),
          catch: (cause) => cause,
        }),
      );
      attempt.deletion = deletion;
      return Result.isOk(deletion);
    },
    intentId: claimedIntentId,
    safeDb,
    writeState: S3_OBJECT_WRITE_CERTAINTY.CONFIRMED,
  });
  if (attempt.deletion === null) {
    return claimed;
  }
  const settled = await settleObjectCleanupIntentsAfterWriter({
    intentIds: otherIntentIds,
    objectState: Result.isOk(attempt.deletion)
      ? "object-deleted"
      : "cleanup-required",
    safeDb,
  });
  if (Result.isError(attempt.deletion)) {
    return attempt.deletion;
  }
  return Result.isError(claimed) ? claimed : settled;
};

// A ledger refusal keeps its client status; only an unmetered write failure is
// an internal error.
const chatAttachmentStoreError = (
  error: unknown,
): HandlerError<409 | 413 | 500 | 503> =>
  error instanceof OrganizationFileUsageError
    ? organizationFileUsageHandlerError(error)
    : new HandlerError({
        status: 500,
        message: "Failed to store chat attachment",
        cause: error,
      });

/**
 * No send mode can hand an encrypted attachment's content to the model: its
 * text cannot be extracted and providers refuse the encrypted bytes. PDF and
 * Office attachments share the detector's answer.
 */
const refuseEncryptedAttachment = async (
  scanned: ScannedFile,
): Promise<Result<void, HandlerError<422>>> => {
  const detection = await detectFileEncryption({
    mimeType: scanned.mimeType,
    scanned,
  });
  return detection.encryption.encrypted
    ? Result.err(encryptedContentError())
    : Result.ok();
};

type UploadUserFileInput = {
  dependencies?: UploadUserFileDependencies;
  file: {
    bytes: Uint8Array;
    fileName: string;
    mimeType: string;
  };
  /**
   * A file a local run handed back rather than one a member attached. It may
   * also be of a type a chat never accepts, which its readers only ever deliver
   * as a forced download (`isDownloadOnlyFileMimeType`).
   */
  isRunOutput?: boolean;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

const prepareChatAttachmentText = async (
  file: ScannedFile,
  zipNameCodePage: ZipNameCodePage,
) => {
  const extracted = await extractChatAttachmentText(file, zipNameCodePage);
  if (extracted.isErr()) {
    const cause = extracted.error;
    return Result.err(
      cause.workerErrorClass === FileScanRejectedError.name
        ? new HandlerError({
            code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
            status: 422,
            message:
              "An embedded chat attachment was rejected by the security scan",
          })
        : new HandlerError({
            status: 500,
            message: "Failed to extract text from chat attachment",
            cause,
          }),
    );
  }
  if (extracted.value === null) {
    return Result.err(
      new HandlerError({
        code: CHAT_INPUT_REFUSAL_CODE.attachmentNoText,
        status: 422,
        message: "Chat attachment did not contain extractable text",
      }),
    );
  }
  return Result.ok(extracted.value);
};

export const uploadUserFile = async ({
  dependencies,
  file: incomingFile,
  isRunOutput = false,
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  userId,
  workspaceId,
}: UploadUserFileInput) =>
  await Result.gen(async function* () {
    const file = isRunOutput
      ? incomingFile
      : { ...incomingFile, mimeType: chatUploadMimeType(incomingFile) };
    const reserveCleanupIntents =
      dependencies?.reserveChatObjectCleanupIntents ??
      reserveChatObjectCleanupIntents;
    const settleCleanupIntents =
      dependencies?.settleObjectCleanupIntentsAfterWriter ??
      settleObjectCleanupIntentsAfterWriter;
    const generateThumbnail =
      dependencies?.generateFileThumbnail ?? generateFileThumbnail;
    const putS3Object =
      dependencies?.putS3ObjectWithSignal ?? putS3ObjectWithSignal;
    const { ledgerDeleteOptions, ledgerWriteOptions } = chatLedgerOptions(
      dependencies?.organizationFileUsageDb,
    );
    // Enforce the MIME allowlist at the storage boundary, not only in
    // validateChatFileParts at message-send: user files are later served
    // inline (Content-Disposition without a filename), so a stored
    // text/html or image/svg+xml would render in the bucket origin. Any
    // caller reaching this function must be held to the same allowlist; a
    // run's output adds only the types every reader forces to a download.
    if (
      !(isRunOutput
        ? isRunOutputMimeType(file.mimeType)
        : isChatFileMimeType(file.mimeType))
    ) {
      return Result.err(
        new HandlerError({
          code: CHAT_INPUT_REFUSAL_CODE.attachmentUnsupported,
          status: 422,
          message: "Unsupported file type",
        }),
      );
    }

    const sanitizedFileName = sanitizeFilename(file.fileName);
    const sha256Hex = hashSha256Hex(file.bytes);
    const id = createSafeId<"userFile">();

    const s3Key = createUserFileKey({
      fileId: id,
      mimeType: file.mimeType,
      organizationId,
    });

    const scanResult = await scanUpload({
      bytes: file.bytes,
      declaredMimeType: file.mimeType,
      fileName: sanitizedFileName,
    });

    if (Result.isError(scanResult)) {
      observeScanFailures(scanResult.error);
      return Result.err(
        FileScanRejectedError.is(scanResult.error)
          ? new HandlerError({
              code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
              status: 422,
              message: "Chat attachment was rejected by the security scan",
            })
          : new HandlerError({
              status: 500,
              message: "Failed to scan chat attachment",
              cause: scanResult.error,
            }),
      );
    }

    const scanned = scanResult.value;
    const scanWarnings = scanned.scanWarnings;
    yield* Result.await(refuseEncryptedAttachment(scanned));

    // The organization's code page is read only for a file whose text is
    // extracted, before it reaches the worker.
    const extractsText = chatFileSource(scanned.mimeType) === "extracted-text";
    const zipNameCodePage = extractsText
      ? yield* Result.await(
          safeDb(async (tx) => await readZipNameCodePage(tx, organizationId)),
        )
      : null;
    const extractedText =
      zipNameCodePage === null
        ? null
        : yield* Result.await(
            prepareChatAttachmentText(scanned, zipNameCodePage),
          );

    // Best-effort thumbnail + blur placeholder of an image or of a PDF's
    // first page. A failure here never blocks the upload: the original still
    // serves; the row just carries no derivative. An encrypted PDF was
    // refused above, and image types carry no encryption.
    let preparedThumbnail: {
      bytes: Uint8Array;
      fileId: string;
      key: string;
      placeholder: string;
    } | null = null;
    const thumbnailResult = await generateThumbnail({
      bytes: new Uint8Array(scanned.bytes),
      mimeType: scanned.mimeType,
    });
    if (Result.isError(thumbnailResult)) {
      captureError(
        thumbnailResult.error,
        handlerErrorContext("chat.uploadUserFile.thumbnailResult_error", {
          stage: "chat-thumbnail-generate",
          userFileId: id,
        }),
      );
    } else if (thumbnailResult.value !== null) {
      const generatedThumbnailId = Bun.randomUUIDv7();
      const key =
        createUserFileThumbnailKey({
          sourceKey: s3Key,
          thumbnailFileId: generatedThumbnailId,
          organizationId,
          uploaderUserId: userId,
        }) ??
        panic("The freshly created attachment key must have a valid owner");
      preparedThumbnail = {
        bytes: thumbnailResult.value.webp,
        fileId: generatedThumbnailId,
        key,
        placeholder: thumbnailResult.value.placeholder,
      };
    }

    const reserved = await reserveUploadCleanupIntents({
      reserve: reserveCleanupIntents,
      safeDb,
      sourceKey: s3Key,
      thumbnailKey: preparedThumbnail?.key ?? null,
      threadId,
    });
    if (Result.isError(reserved)) {
      return Result.err(reserved.error);
    }
    const sourceCleanupIntentIds = reserved.value.source;
    let thumbnailCleanupIntentIds = reserved.value.thumbnail;
    let cleanupIntentIds = [
      ...sourceCleanupIntentIds,
      ...thumbnailCleanupIntentIds,
    ];

    let thumbnailFileId: string | null = null;
    let placeholder: string | null = null;
    let thumbnailKey: string | null = null;
    const writeSource = async ({
      content,
      objectKey,
    }: CheckedFileWrite<Uint8Array>) =>
      await withTimeout(
        async (signal) =>
          await putS3Object(objectKey, content, file.mimeType, signal),
        {
          label: "chat-attachment-put",
          timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
        },
      );
    const writeSourceResult = isDeploymentFeatureEnabled(
      "FEATURE_FILE_USAGE_LIMITS",
    )
      ? await writeOrganizationFile({
          organizationId,
          objectKey: s3Key,
          sizeBytes: file.bytes.byteLength,
          content: file.bytes,
          write: writeSource,
          ...ledgerWriteOptions,
        })
      : await Result.tryPromise({
          try: async () =>
            await writeSource({
              objectKey: s3Key,
              sizeBytes: file.bytes.byteLength,
              content: file.bytes,
            }),
          catch: (cause) => cause,
        });
    if (Result.isError(writeSourceResult)) {
      if (
        OrganizationFileUsageError.is(writeSourceResult.error) &&
        writeSourceResult.error.reason !== "storage_unavailable"
      ) {
        return Result.err(
          organizationFileUsageHandlerError(writeSourceResult.error),
        );
      }
      const cleanupResult = Result.flatten(
        await Result.tryPromise({
          try: async () =>
            await deleteOrganizationFileWithSignal(
              s3Key,
              AbortSignal.timeout(CHAT_ATTACHMENT_DELETE_TIMEOUT_MS),
              ledgerDeleteOptions,
            ),
          catch: (cause) => cause,
        }),
      );
      if (Result.isError(cleanupResult)) {
        captureError(
          cleanupResult.error,
          handlerErrorContext("chat.upload.cleanupAttachment", {
            s3Key,
            stage: "chat-attachment-write-cleanup",
            userFileId: id,
          }),
        );
      }
      const sourceSettlement = await settleCleanupIntents({
        intentIds: sourceCleanupIntentIds,
        objectState: "write-uncertain",
        safeDb,
      });
      if (Result.isError(sourceSettlement)) {
        captureError(
          sourceSettlement.error,
          handlerErrorContext("chat.upload.settleAttachmentWrite", {
            s3Key,
            stage: "chat-attachment-write-settle",
            userFileId: id,
          }),
        );
      }
      const thumbnailSettlement = await settleCleanupIntents({
        intentIds: thumbnailCleanupIntentIds,
        objectState: "object-deleted",
        safeDb,
      });
      if (Result.isError(thumbnailSettlement)) {
        captureError(
          thumbnailSettlement.error,
          handlerErrorContext("chat.uploadUserFile.thumbnailSettlement_error", {
            stage: "chat-thumbnail-unwritten-settle",
            userFileId: id,
          }),
        );
      }
      return Result.err(chatAttachmentStoreError(writeSourceResult.error));
    }

    if (preparedThumbnail !== null) {
      const writeThumbnail = async ({
        content,
        objectKey,
      }: CheckedFileWrite<Uint8Array>) =>
        await withTimeout(
          async (signal) =>
            await putS3Object(objectKey, content, THUMBNAIL_MIME_TYPE, signal),
          {
            label: "chat-thumbnail-put",
            timeoutMs: BUFFER_INTENT_WRITE_TIMEOUT_MS,
          },
        );
      const writeThumbnailResult = isDeploymentFeatureEnabled(
        "FEATURE_FILE_USAGE_LIMITS",
      )
        ? await writeOrganizationFile({
            organizationId,
            objectKey: preparedThumbnail.key,
            sizeBytes: preparedThumbnail.bytes.byteLength,
            content: preparedThumbnail.bytes,
            write: writeThumbnail,
            ...ledgerWriteOptions,
          })
        : await Result.tryPromise({
            try: async () =>
              await writeThumbnail({
                objectKey: preparedThumbnail.key,
                sizeBytes: preparedThumbnail.bytes.byteLength,
                content: preparedThumbnail.bytes,
              }),
            catch: (cause) => cause,
          });
      if (Result.isError(writeThumbnailResult)) {
        captureError(
          writeThumbnailResult.error,
          handlerErrorContext(
            "chat.uploadUserFile.writeThumbnailResult_error",
            {
              stage: "chat-thumbnail-write",
              userFileId: id,
            },
          ),
        );
        const cleanupResult = Result.flatten(
          await Result.tryPromise({
            try: async () =>
              await deleteOrganizationFileWithSignal(
                preparedThumbnail.key,
                AbortSignal.timeout(CHAT_ATTACHMENT_DELETE_TIMEOUT_MS),
                ledgerDeleteOptions,
              ),
            catch: (cause) => cause,
          }),
        );
        if (Result.isError(cleanupResult)) {
          captureError(
            cleanupResult.error,
            handlerErrorContext("chat.upload.cleanupThumbnail", {
              stage: "chat-thumbnail-write-cleanup",
              userFileId: id,
            }),
          );
        }
        const settlement = await settleCleanupIntents({
          intentIds: thumbnailCleanupIntentIds,
          objectState: "write-uncertain",
          safeDb,
        });
        if (Result.isError(settlement)) {
          const sourceCleanup = Result.flatten(
            await Result.tryPromise({
              try: async () =>
                await deleteOrganizationFileWithSignal(
                  s3Key,
                  AbortSignal.timeout(CHAT_ATTACHMENT_DELETE_TIMEOUT_MS),
                  ledgerDeleteOptions,
                ),
              catch: (cause) => cause,
            }),
          );
          const sourceSettlement = await settleCleanupIntents({
            intentIds: sourceCleanupIntentIds,
            objectState: Result.isOk(sourceCleanup)
              ? "object-deleted"
              : "cleanup-required",
            safeDb,
          });
          if (Result.isError(sourceCleanup)) {
            captureError(
              sourceCleanup.error,
              handlerErrorContext("chat.uploadUserFile.sourceCleanup_error", {
                s3Key,
                stage: "chat-attachment-thumbnail-settle-cleanup",
                userFileId: id,
              }),
            );
          }
          if (Result.isError(sourceSettlement)) {
            captureError(
              sourceSettlement.error,
              handlerErrorContext("chat.upload.settleThumbnailAttachment", {
                s3Key,
                stage: "chat-attachment-thumbnail-settle",
                userFileId: id,
              }),
            );
          }
          return Result.err(settlement.error);
        }
        const settledThumbnailIds = new Set(thumbnailCleanupIntentIds);
        cleanupIntentIds = cleanupIntentIds.filter(
          (intentId) => !settledThumbnailIds.has(intentId),
        );
        thumbnailCleanupIntentIds = [];
      } else {
        thumbnailFileId = preparedThumbnail.fileId;
        placeholder = preparedThumbnail.placeholder;
        thumbnailKey = preparedThumbnail.key;
      }
    }

    const saveResult = await safeDb(async (tx) => {
      await lockObjectCleanupIntentsForWriter(tx, cleanupIntentIds);

      await tx.insert(userFiles).values({
        id,
        userId,
        extractedText,
        fileName: sanitizedFileName,
        mimeType: file.mimeType,
        scanWarnings,
        s3Key,
        sha256Hex,
        sizeBytes: file.bytes.byteLength,
        threadId,
        thumbnailFileId,
        placeholder,
      });

      const publishedIntentIds = cleanupIntentIds.filter(
        (intentId) =>
          !thumbnailCleanupIntentIds.includes(intentId) ||
          thumbnailKey !== null,
      );
      if (publishedIntentIds.length > 0) {
        // The row now owns the objects. Retire crash-recovery ownership in the
        // same transaction so a save rollback leaves the tombstones durable.
        // audit: skip; storage recovery bookkeeping for the CREATE below.
        await retirePublishedObjectCleanupIntentsInTransaction({
          intentIds: publishedIntentIds,
          tx,
        });
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_FILE,
        resourceId: id,
        workspaceId,
        metadata: {
          threadId,
          fileName: sanitizedFileName,
          mimeType: file.mimeType,
          sizeBytes: file.bytes.byteLength,
          s3Key,
        },
      });
    });

    if (Result.isOk(saveResult)) {
      return Result.ok({
        id,
        mimeType: file.mimeType,
        fileName: sanitizedFileName,
        s3Key,
        thumbnailS3Key: thumbnailKey,
        unscannedContent: unscannedContentReasons(scanWarnings),
      });
    }

    const sourceDiscard = await discardUnsavedChatObject({
      intentIds: sourceCleanupIntentIds,
      ledgerDeleteOptions,
      objectKey: s3Key,
      safeDb,
    });
    const thumbnailDiscard =
      thumbnailKey === null
        ? Result.ok()
        : await discardUnsavedChatObject({
            intentIds: thumbnailCleanupIntentIds,
            ledgerDeleteOptions,
            objectKey: thumbnailKey,
            safeDb,
          });
    const discarded = Result.isError(sourceDiscard)
      ? sourceDiscard
      : thumbnailDiscard;
    if (!Result.isError(discarded)) {
      return Result.err(saveResult.error);
    }

    captureError(
      saveResult.error,
      handlerErrorContext("chat.uploadUserFile.saveResult_error", {
        s3Key,
        threadId,
        userFileId: id,
      }),
    );
    return Result.err(
      new HandlerError({
        status: 500,
        message: "Failed to clean up chat attachment after a save failure",
        cause: discarded.error,
      }),
    );
  });

type ParseMessageFileDataUrlProps = {
  part: ChatAttachmentPart;
};

const parseMessageFileDataUrl = ({ part }: ParseMessageFileDataUrlProps) => {
  const mimeType = getChatAttachmentMimeType(part);
  const parseResult = parseDataUrl({
    expectedMimeType: mimeType,
    maxBytes: CHAT_MAX_FILE_BYTES,
    url: getChatAttachmentUrl(part),
  });

  if (Result.isError(parseResult)) {
    if (isDataUrlSizeLimitError(parseResult.error)) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: `Chat attachment exceeds the ${String(CHAT_CONTEXT_FILE_MAX_MEGABYTES)} MB size limit`,
          cause: parseResult.error,
        }),
      );
    }

    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid chat attachment data URL",
        cause: parseResult.error,
      }),
    );
  }

  return Result.ok({
    bytes: parseResult.value.bytes,
    fileName: sanitizeFilename(getChatAttachmentFilename(part) ?? "attachment"),
    mimeType: parseResult.value.mimeType,
  });
};
