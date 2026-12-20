import { CHAT_THREAD_PIN_STATE } from "@stll/api-contract/chat-thread-state";

import update from "@/api/handlers/chat/threads/pin-state/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withChatReaderWorkflow } from "@/api/tests/helpers/chat-thread-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "unpinning a shared chat once preserves read markers and the other readers’ pins on replay",
  async (verify, databaseUrl) => {
    await withChatReaderWorkflow(
      databaseUrl,
      async ({ reader, peer, input, read, before, unshared, refusal }) => {
        const body = { pinState: CHAT_THREAD_PIN_STATE.unpinned };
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
            readers: new Set([peer, { ...reader, pinnedAt: null }]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
                resourceId: reader.threadId,
                userId: reader.userId,
                changes: {
                  pinState: {
                    old: CHAT_THREAD_PIN_STATE.pinned,
                    new: CHAT_THREAD_PIN_STATE.unpinned,
                  },
                },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
