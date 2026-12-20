import remove from "@/api/handlers/saved-time-narratives/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withNarratives } from "@/api/tests/helpers/saved-narrative-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "deleting a personal narrative preserves a colleague’s copy and the owner's other entry across retries",
  async (verify, databaseUrl) => {
    await withNarratives(
      databaseUrl,
      async ({ context, target, other, peerId, copy, read, userId }) => {
        const input = (id: typeof target.id) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context("DELETE", "owner", { personalId: id }),
            params: { id },
          });
        const missing = { message: "Saved time narrative not found" };
        const after = {
          own: new Set([other]),
          peer: new Set([copy]),
          events: [
            { action: AUDIT_ACTION.DELETE, resourceId: target.id, userId },
          ],
        };
        await verify({
          read,
          before: {
            own: new Set([target, other]),
            peer: new Set([copy]),
            events: [],
          },
          refused: input(peerId),
          refusal: { code: 404, response: missing },
          retry: () => input(target.id),
          replay: { code: 404, response: missing },
          success: { id: target.id },
          after,
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
