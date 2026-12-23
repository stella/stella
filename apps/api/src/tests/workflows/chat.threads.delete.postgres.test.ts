import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import { entityDeletionCleanupRequests, userFiles } from "@/api/db/schema";
import remove from "@/api/handlers/chat/threads/delete";
import rename from "@/api/handlers/chat/threads/rename";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createUserFileKey } from "@/api/lib/file-key";
import { withChatThreadWorkflow } from "@/api/tests/helpers/chat-thread-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "deletion ends the share and a concurrent rename cannot report a saved title",
  async (verify, databaseUrl) => {
    await withChatThreadWorkflow(
      databaseUrl,
      async ({
        db,
        organizationId,
        readerId,
        input,
        target,
        adjacent,
        retained,
        read: readThreads,
        before: threadsBefore,
        actorUserId,
        pending,
      }) => {
        // The owner's file and one the reader sent while they co-worked.
        const files = [actorUserId, readerId].map((userId) => {
          const id = createSafeId<"userFile">();
          return {
            id,
            userId,
            threadId: target.id,
            fileName: "exhibit.pdf",
            mimeType: "application/pdf",
            sizeBytes: 10,
            sha256Hex: "e".repeat(64),
            s3Key: createUserFileKey({
              fileId: id,
              mimeType: "application/pdf",
              organizationId,
            }),
          };
        });
        await db.insert(userFiles).values(files);
        const read = async () => ({
          ...(await readThreads()),
          files: new Set(
            await db
              .select({ id: userFiles.id })
              .from(userFiles)
              .where(eq(userFiles.threadId, target.id)),
          ),
          cleanup: new Set(
            (
              await db
                .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
                .from(entityDeletionCleanupRequests)
                .where(
                  eq(
                    entityDeletionCleanupRequests.organizationId,
                    organizationId,
                  ),
                )
            ).flatMap(({ s3Keys }) => s3Keys),
          ),
        });
        const before = {
          ...threadsBefore,
          files: new Set(files.map(({ id }) => ({ id }))),
          cleanup: new Set<string>(),
        };
        const renameThread = async () =>
          await rename.handler(
            createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
              ...input("owner"),
              body: { title: "Final review" },
            }),
          );
        const deletion = (
          role: "intern" | "owner",
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>(
            input(role, compete),
          );
        const after = {
          threads: new Set([adjacent]),
          messages: new Set([retained]),
          shares: [],
          files: new Set(),
          cleanup: new Set(files.map(({ s3Key }) => s3Key)),
          events: [
            {
              action: AUDIT_ACTION.DELETE,
              resourceId: target.id,
              userId: actorUserId,
              changes: null,
            },
          ],
        };
        await verify({
          read,
          before,
          refused: deletion("intern"),
          refusal: {
            code: 403,
            response: {
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.ownerOnly,
              message: "Only the person who owns this chat can do this.",
            },
          },
          retry: deletion("owner", renameThread),
          success: {},
          after,
        });
        const [result] = await Promise.all(pending);
        deepStrictEqual(unwrapStatus(result), {
          code: 404,
          value: { message: "Chat thread not found" },
        });
        deepStrictEqual(await remove.handler(deletion("owner")), {});
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
