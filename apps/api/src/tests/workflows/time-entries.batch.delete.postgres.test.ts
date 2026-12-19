import { BILLING_STATUS } from "@/api/db/schema";
import batchDelete from "@/api/handlers/time-entries/batch/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  batchDelete,
  "only an approver can delete a draft and write off approved time in one batch",
  async (verify, databaseUrl) => {
    await withTimeEntryWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        entryId,
        neighborId,
        userId,
        draft,
        addApproved,
      }) => {
        const { approvedId, approved } = await addApproved();
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<Parameters<typeof batchDelete.handler>[0]>({
            ...context("DELETE", role, "/batch"),
            body: { ids: [entryId, approvedId] },
          });
        await verify({
          read: async () => {
            const { entries, events } = await read();
            return { entries, events: new Set(events) };
          },
          before: {
            entries: {
              [entryId]: draft,
              [neighborId]: draft,
              [approvedId]: approved,
            },
            events: new Set(),
          },
          refused: input("member"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { updated: 2 },
          after: {
            entries: {
              [neighborId]: draft,
              [approvedId]: { ...approved, status: BILLING_STATUS.WRITTEN_OFF },
            },
            events: new Set([
              { action: AUDIT_ACTION.DELETE, resourceId: entryId, userId },
              { action: AUDIT_ACTION.UPDATE, resourceId: approvedId, userId },
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
