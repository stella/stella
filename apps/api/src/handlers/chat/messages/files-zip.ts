import { Result, TaggedError } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { streamWithConcurrency } from "@stll/concurrency";
import { createZipStream } from "@stll/docx-core/zip/stream";
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";

import type { SafeDb } from "@/api/db/safe-db-types";
import { chatMessages, chatThreads, userFiles } from "@/api/db/schema";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  buildMessageFilesZipName,
  extractMessageUserFileIds,
  uniqueZipEntryName,
} from "@/api/handlers/chat/messages/files-zip.logic";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { buildErrorManifest } from "@/api/handlers/entities/zip-archive";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedUserFileKey } from "@/api/lib/file-key";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { getS3 } from "@/api/lib/s3";
import {
  brandPersistedUserFileId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import { secureDocumentResponse } from "@/api/lib/secure-document-response";
import { withTimeout } from "@/api/lib/with-timeout";

const messageFilesZipParamsSchema = v.object({
  threadId: resourceIdSchema("chatThread"),
  messageId: resourceIdSchema("chatMessage"),
});

// At most this many files are fetched from S3 at once. Bounds the
// archive's memory footprint and the load on storage.
const FETCH_CONCURRENCY = 6;
const PRESIGN_TTL_SECONDS = 900;
const FETCH_TIMEOUT_MS = 30_000;
const ERROR_MANIFEST_NAME = "_DOWNLOAD ERRORS.txt";
const ZIP_FETCH_KEY = "chat.messageFilesZipEntries";

class MessageFilesZipFetchError extends TaggedError(
  "MessageFilesZipFetchError",
)<{
  message: string;
}> {}

type ArchiveFile = {
  entryName: string;
  fileId: string;
  s3Key: string;
};

type FetchedFile =
  | { type: "file"; entryName: string; data: Uint8Array }
  | { type: "error"; entryName: string; fileId: string };

type FetchArchiveFileOptions = {
  file: ArchiveFile;
  signal: AbortSignal;
};

const fetchArchiveFile = async ({
  file,
  signal: requestSignal,
}: FetchArchiveFileOptions): Promise<FetchedFile> => {
  const presignedUrl = getS3().presign(file.s3Key, {
    expiresIn: PRESIGN_TTL_SECONDS,
  });
  const failed: FetchedFile = {
    type: "error",
    entryName: file.entryName,
    fileId: file.fileId,
  };
  const fetched = await Result.tryPromise(
    async () =>
      await withTimeout(
        async (signal): Promise<FetchedFile> => {
          const response = await fetchWithTimeout(presignedUrl, {
            timeout: { type: "headers", ms: FETCH_TIMEOUT_MS },
            signal,
          });
          if (!response.ok) {
            await response.body?.cancel();
            return failed;
          }
          const data = await readBodyWithIdleDeadline(response, {
            idleMs: FETCH_TIMEOUT_MS,
            maxBytes: FILE_SIZE_LIMIT_BYTES.document,
            signal,
          });
          return { type: "file", entryName: file.entryName, data };
        },
        {
          label: "Chat message ZIP entry storage read",
          timeoutMs: FETCH_TIMEOUT_MS,
          signal: requestSignal,
        },
      ),
  );
  return fetched.unwrapOr(failed);
};

export type DownloadMessageFilesZipProps = {
  signal: AbortSignal;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  messageId: SafeId<"chatMessage">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  now?: () => Date;
};

export const downloadMessageFilesZipHandler = async function* ({
  signal: requestSignal,
  safeDb,
  threadId,
  messageId,
  organizationId,
  userId,
  recordAuditEvent,
  now = () => new Date(),
}: DownloadMessageFilesZipProps) {
  const loaded = yield* Result.await(
    safeDb(async (tx) => {
      const reader = { organizationId, userId };
      const messageRow = (
        await tx
          .select({
            content: chatMessages.content,
            threadTitle: chatThreads.title,
            workspaceId: chatThreads.workspaceId,
          })
          .from(chatMessages)
          .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
          .where(
            and(
              eq(chatMessages.id, messageId),
              eq(chatMessages.threadId, threadId),
              eq(chatMessages.role, "assistant"),
              readableChatThreadPredicate(reader),
            ),
          )
          .limit(1)
      ).at(0);

      if (!messageRow) {
        return null;
      }

      const rawFileIds = extractMessageUserFileIds(messageRow.content.data);
      if (rawFileIds.length === 0) {
        return null;
      }

      const brandedFileIds = rawFileIds.map(brandPersistedUserFileId);
      const storedRows = await tx
        .select({
          id: userFiles.id,
          fileName: userFiles.fileName,
          s3Key: userFiles.s3Key,
          userId: userFiles.userId,
        })
        .from(userFiles)
        .innerJoin(chatThreads, eq(chatThreads.id, userFiles.threadId))
        .where(
          and(
            inArray(userFiles.id, brandedFileIds),
            eq(userFiles.threadId, threadId),
            readableChatThreadPredicate(reader),
          ),
        );

      const storedById = new Map(
        storedRows.map((row) => [String(row.id), row]),
      );

      const resolvedFiles: {
        fileId: string;
        fileName: string;
        s3Key: string;
      }[] = [];
      for (const fileId of rawFileIds) {
        const stored = storedById.get(fileId);
        if (!stored) {
          continue;
        }
        const validatedKey = storedUserFileKey({
          key: stored.s3Key,
          organizationId,
          uploaderUserId: brandPersistedUserId(stored.userId),
        });
        if (validatedKey === null) {
          continue;
        }
        resolvedFiles.push({
          fileId,
          fileName: stored.fileName,
          s3Key: validatedKey,
        });
      }

      if (resolvedFiles.length === 0) {
        return null;
      }

      // Audit the download grant in the same tx as the lookup so the
      // record exists whether or not streaming later succeeds.
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DOWNLOAD,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: messageId,
        workspaceId: messageRow.workspaceId,
        metadata: {
          archiveType: "zip",
          threadId,
          fileCount: resolvedFiles.length,
        },
      });

      return {
        threadTitle: messageRow.threadTitle,
        files: resolvedFiles,
      };
    }),
  );

  if (!loaded) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "No downloadable files found for this message",
      }),
    );
  }

  const seenNames = new Set<string>();
  const archiveFiles: ArchiveFile[] = loaded.files.map((file) => ({
    entryName: uniqueZipEntryName(seenNames, file.fileName),
    fileId: file.fileId,
    s3Key: file.s3Key,
  }));
  const zipFileName = buildMessageFilesZipName(loaded.threadTitle, now());

  const archiveEntries = async function* () {
    const failedPaths: string[] = [];
    const failedFileIds: string[] = [];
    for await (const result of streamWithConcurrency({
      items: archiveFiles,
      limit: FETCH_CONCURRENCY,
      operation: async (file) =>
        await fetchArchiveFile({ file, signal: requestSignal }),
    })) {
      if (result.type === "error") {
        failedPaths.push(result.entryName);
        failedFileIds.push(result.fileId);
        continue;
      }
      yield { path: result.entryName, data: result.data };
    }

    if (failedPaths.length > 0) {
      const message = `${String(failedPaths.length)} file(s) failed to fetch from S3`;
      const error = new MessageFilesZipFetchError({ message });
      const context = {
        threadId,
        messageId,
        fileIds: failedFileIds.join(","),
      };
      captureError(error, handlerErrorContext(ZIP_FETCH_KEY, context));
      yield {
        path: uniqueZipEntryName(seenNames, ERROR_MANIFEST_NAME),
        data: buildErrorManifest(failedPaths),
      };
    }
  };

  return Result.ok(
    secureDocumentResponse({
      body: createZipStream(archiveEntries()),
      contentType: "application/zip",
      disposition: "attachment",
      fileName: zipFileName,
    }),
  );
};

const config = {
  effect: "write",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: { type: "audited" },
  description:
    "Stream all generated files attached to an assistant chat message as a " +
    "ZIP archive. File ownership is derived strictly server-side from the " +
    "persisted message parts and tenant-checked against the thread.",
  permissions: CHAT_TURN_PERMISSIONS,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: messageFilesZipParamsSchema,
} satisfies HandlerConfig;

const downloadMessageFilesZip = createSafeRootHandler(
  config,
  async function* ({
    safeDb,
    session,
    user,
    params: { threadId, messageId },
    recordAuditEvent,
    request,
  }) {
    return yield* downloadMessageFilesZipHandler({
      signal: request.signal,
      safeDb,
      threadId,
      messageId,
      organizationId: session.activeOrganizationId,
      userId: user.id,
      recordAuditEvent,
    });
  },
);

export default downloadMessageFilesZip;
