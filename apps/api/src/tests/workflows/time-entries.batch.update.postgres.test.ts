import batchUpdate from "@/api/handlers/time-entries/batch/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  batchUpdate,
  "reverting approved time clears only the selected approval and skips a selected draft",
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
        const sibling = await addApproved();
        const unchanged = {
          [entryId]: draft,
          [neighborId]: draft,
          [sibling.approvedId]: sibling.approved,
        };
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<Parameters<typeof batchUpdate.handler>[0]>({
            ...context("POST", role, "/batch"),
            body: { ids: [entryId, approvedId], action: "revert_to_draft" },
          });
        await verify({
          read,
          before: {
            entries: { ...unchanged, [approvedId]: approved },
            events: [],
          },
          refused: input("member"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { updated: 1 },
          after: {
            entries: { ...unchanged, [approvedId]: draft },
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: approvedId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
