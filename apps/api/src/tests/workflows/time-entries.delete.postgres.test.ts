import deleteTimeEntry from "@/api/handlers/time-entries/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteTimeEntry,
  "a fellow matter member cannot delete another timekeeper's draft and its owner deletes only that entry",
  async (verify, databaseUrl) => {
    await withTimeEntryWorkflow(
      databaseUrl,
      async ({ context, read, entryId, neighborId, userId, draft }) => {
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof deleteTimeEntry.handler>[0]
          >({
            ...context("DELETE", role),
            body: { id: entryId },
          });
        await verify({
          read,
          before: {
            entries: { [entryId]: draft, [neighborId]: draft },
            events: [],
          },
          refused: input("member"),
          refusal: {
            code: 404,
            response: {
              code: "time_entry_not_found",
              message: "Time entry not found",
            },
          },
          retry: input("owner"),
          success: { deleted: true },
          after: {
            entries: { [neighborId]: draft },
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: entryId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
