import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { isDownloadOnlyFileMimeType } from "@stll/api-contract/chat-file-types";
import {
  generatedVisualInputSchema,
  generatedVisualPageSchema,
} from "@stll/api-contract/generated-visual";

import { chatThreads, userFiles } from "@/api/db/schema";
import { TEXT_PLAIN_MIME_TYPE } from "@/api/handlers/chat/attachment-validation";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { prepareGeneratedVisual } from "@/api/handlers/visual-sandbox/prepare";
import { CACHE_CONTROL_HEADER, PRIVATE_CACHE_CONTROL } from "@/api/http/cache";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { storedUserFileKey } from "@/api/lib/file-key";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { projectionPayload } from "@/api/lib/projection-totality";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

// JSON string escaping can expand the bounded page and data in storage.
const STORED_VISUAL_BYTES = 4 * 1024 * 1024;

export const createReadUserFileVisual = (readObject = readStoredFile) =>
  createSafeRootHandler(
    {
      effect: "write",
      contract: "patch",
      contentDelivery: { type: "audited" },
      permissions: { chat: ["create"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "upload_mechanics" },
      params: v.object({ fileId: resourceIdSchema("userFile") }),
    },
    async function* ({
      params: { fileId },
      safeDb,
      session: { activeOrganizationId },
      user,
      recordAuditEvent,
      request,
    }) {
      const file = yield* Result.await(
        safeDb(async (tx) => {
          const row = (
            await tx
              .select({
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
          // Never rendered, even when its bytes read as a generated view.
          if (!row || isDownloadOnlyFileMimeType(row.mimeType)) {
            return null;
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.ACCESS,
            resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
            resourceId: fileId,
            workspaceId: row.workspaceId,
          });
          return row;
        }),
      );
      if (!file) {
        return Result.err(
          new HandlerError({ status: 404, message: "User file not found" }),
        );
      }
      const s3Key = storedUserFileKey({
        key: file.s3Key,
        organizationId: activeOrganizationId,
        uploaderUserId: brandPersistedUserId(file.userId),
      });
      if (s3Key === null) {
        return Result.err(
          new HandlerError({ status: 404, message: "User file not found" }),
        );
      }
      const read = await Result.tryPromise({
        try: async () =>
          await readObject({
            key: s3Key,
            mimeType: TEXT_PLAIN_MIME_TYPE,
            maxBytes: STORED_VISUAL_BYTES,
            signal: request.signal,
          }),
        catch: (cause) => cause,
      });
      if (read.isErr()) {
        captureError(
          read.error,
          handlerErrorContext("userfiles.createReadUserFileVisual.read_error", {
            source: "read-user-file-visual",
          }),
        );
        return Result.err(
          new HandlerError({
            status: 503,
            code: "internal_error",
            message: "The generated view could not be read",
          }),
        );
      }
      const decoded = Result.try((): unknown =>
        JSON.parse(new TextDecoder().decode(read.value.bytes)),
      );
      if (decoded.isErr()) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: "The attachment is not a generated view",
          }),
        );
      }
      const parsed = v.safeParse(generatedVisualInputSchema, decoded.value);
      if (!parsed.success) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: "The attachment is not a generated view",
          }),
        );
      }
      const prepared = prepareGeneratedVisual(parsed.output);
      if (prepared.isErr()) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: "The attachment is not a generated view",
          }),
        );
      }
      const { title, html, data, links, literalLinks } = prepared.value;
      return Result.ok(
        Response.json(
          projectionPayload(generatedVisualPageSchema, {
            title,
            html,
            data,
            links,
            literalLinks,
          }),
          {
            headers: { [CACHE_CONTROL_HEADER]: PRIVATE_CACHE_CONTROL },
          },
        ),
      );
    },
  );

export default createReadUserFileVisual();
