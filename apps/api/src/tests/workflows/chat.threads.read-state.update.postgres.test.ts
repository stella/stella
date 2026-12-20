import { CHAT_THREAD_READ_STATE } from "@stll/api-contract/chat-thread-state";

import update from "@/api/handlers/chat/threads/read-state/update";
import { withChatReaderWorkflow } from "@/api/tests/helpers/chat-thread-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "marking a shared chat unread preserves pins and the other readers’ history on replay",
  async (verify, databaseUrl) => {
    await withChatReaderWorkflow(
      databaseUrl,
      async ({ reader, peer, input, read, before, unshared, refusal }) => {
        const body = { readState: CHAT_THREAD_READ_STATE.unread };
        const change = (threadId: typeof reader.threadId) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...input(threadId),
            body,
          });
        await verify({
          read,
          before,
          refused: change(unshared),
          refusal,
          retry: () => change(reader.threadId),
          success: body,
          replay: "same-success",
          after: {
            ...before,
            readers: new Set([peer, { ...reader, lastReadAt: null }]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
