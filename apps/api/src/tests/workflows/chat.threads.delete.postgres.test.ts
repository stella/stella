import { deepStrictEqual } from "node:assert";

import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";

import remove from "@/api/handlers/chat/threads/delete";
import rename from "@/api/handlers/chat/threads/rename";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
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
        input,
        target,
        adjacent,
        retained,
        read,
        before,
        actorUserId,
        pending,
      }) => {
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
