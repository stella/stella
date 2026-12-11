import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { isDownloadOnlyFileMimeType } from "@stll/api-contract/chat-file-types";
import { userFileDeliveryQuerySchema } from "@stll/api-contract/user-file-url";

import { chatThreads, userFiles } from "@/api/db/schema";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import {
  deliverUserFile,
  userFileLinkExpiry,
} from "@/api/handlers/user-files/delivery";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { auditedPresignDownload } from "@/api/lib/audited-download";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedUserFileKey } from "@/api/lib/file-key";
import {
  callerDownloadSource,
  MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS,
} from "@/api/lib/s3-presign";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

const readUserFileContent = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    contentDelivery: { type: "audited" },
    permissions: { chat: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "upload_mechanics" },
    params: v.object({ fileId: resourceIdSchema("userFile") }),
    query: userFileDeliveryQuerySchema,
  },
  async function* ({
    params: { fileId },
    query: { delivery },
    safeDb,
    session: { activeOrganizationId, id: sourceSessionId },
    user,
    recordAuditEvent,
  }) {
    const expiresAt = userFileLinkExpiry();
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const file = (
          await tx
            .select({
              fileName: userFiles.fileName,
              mimeType: userFiles.mimeType,
              s3Key: userFiles.s3Key,
              userId: userFiles.userId,
              workspaceId: chatThreads.workspaceId,
            })
            .from(userFiles)
            .innerJoin(
              chatThreads,
              and(
                eq(chatThreads.id, userFiles.threadId),
                eq(chatThreads.userId, userFiles.userId),
              ),
            )
            .where(
              and(
                eq(userFiles.id, fileId),
                // Read with its thread: by the thread's owner, who uploaded it, and
                // by whoever a share of the thread covers.
                readableChatThreadPredicate({
                  organizationId: activeOrganizationId,
                  userId: user.id,
                }),
              ),
            )
            .limit(1)
        ).at(0);

        if (!file) {
          return null;
        }
        const s3Key = storedUserFileKey({
          key: file.s3Key,
          organizationId: activeOrganizationId,
          uploaderUserId: brandPersistedUserId(file.userId),
        });
        if (s3Key === null) {
          return null;
        }

        const presignedUrl = await auditedPresignDownload({
          readSessionAuthority: ownerSyntheticSessionAuthorityReader,
          tx,
          recordAuditEvent,
          resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
          resourceId: fileId,
          userId: user.id,
          source: callerDownloadSource({ id: sourceSessionId }),
          s3Key,
          expiresInSeconds: MAX_PRESIGNED_DOWNLOAD_URL_TTL_SECONDS,
          workspaceId: file.workspaceId,
          // A name forces a download; every other file reads in the browser.
          ...(isDownloadOnlyFileMimeType(file.mimeType)
            ? { fileName: sanitizeFilename(file.fileName) }
            : {}),
        });

        return presignedUrl;
      }),
    );

    if (!result) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "User file not found",
        }),
      );
    }

    return Result.ok(deliverUserFile({ delivery, expiresAt, url: result }));
  },
);

export default readUserFileContent;
