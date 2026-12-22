import { deepStrictEqual } from "node:assert";

import { CHAT_TITLE_SOURCE } from "@/api/db/schema";
import rename from "@/api/handlers/chat/threads/rename";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withChatThreadWorkflow } from "@/api/tests/helpers/chat-thread-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  rename,
  "a second rename replaces a user title even when it started before the first committed",
  async (verify, databaseUrl) => {
    await withChatThreadWorkflow(
      databaseUrl,
      async ({
        input,
        target,
        adjacent,
        read,
        before,
        actorUserId,
        pending,
      }) => {
        const change = (
          role: "intern" | "owner",
          title: string,
          compete?: () => Promise<unknown>,
        ) =>
          createTestHandlerContext<Parameters<typeof rename.handler>[0]>({
            ...input(role, compete),
            body: { title },
          });
        const title = "Renewal";
        const renameAgain = async () =>
          await rename.handler(change("owner", title));
        const event = (
          old: typeof CHAT_TITLE_SOURCE.DEFAULT | typeof CHAT_TITLE_SOURCE.USER,
        ) => ({
          action: AUDIT_ACTION.UPDATE,
          resourceId: target.id,
          userId: actorUserId,
          changes: {
            titleChanged: { old: false, new: true },
            titleSource: { old, new: CHAT_TITLE_SOURCE.USER },
          },
        });
        await verify({
          read,
          before,
          refused: change("intern", "Terms"),
          refusal: {
            code: 404,
            response: { message: "Chat thread not found" },
          },
          retry: change("owner", "Terms", renameAgain),
          success: { title: "Terms" },
          after: {
            ...before,
            threads: new Set([
              adjacent,
              { ...target, title, titleSource: CHAT_TITLE_SOURCE.USER },
            ]),
            events: [
              event(CHAT_TITLE_SOURCE.DEFAULT),
              event(CHAT_TITLE_SOURCE.USER),
            ],
          },
        });
        deepStrictEqual(await Promise.all(pending), [{ title }]);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
