import { deepStrictEqual } from "node:assert";

import update from "@/api/handlers/chat/threads/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withChatThreadWorkflow } from "@/api/tests/helpers/chat-thread-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "overlapping search settings record the committed value each edit replaces",
  async (verify, databaseUrl) => {
    await withChatThreadWorkflow(
      databaseUrl,
      async ({ input, target, read, before, actorUserId, pending }) => {
        const change = (
          role: "intern" | "owner",
          webSearchEnabled: boolean,
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...input(role, compete),
            body: { webSearchEnabled },
          });
        const disable = async () =>
          await update.handler(change("owner", false));
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: target.id,
          userId: actorUserId,
        };
        await verify({
          read,
          before,
          refused: change("intern", true),
          refusal: {
            code: 404,
            response: {
              code: "chat_thread_not_found",
              message: "Chat thread not found",
            },
          },
          retry: change("owner", true, disable),
          success: { webSearchEnabled: true },
          after: {
            ...before,
            events: [
              {
                ...event,
                changes: { webSearchEnabled: { old: false, new: true } },
              },
              {
                ...event,
                changes: { webSearchEnabled: { old: true, new: false } },
              },
            ],
          },
        });
        deepStrictEqual(await Promise.all(pending), [
          { webSearchEnabled: false },
        ]);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
