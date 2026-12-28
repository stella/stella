import { BILLING_STATUS } from "@/api/db/schema";
import deleteTimeEntry from "@/api/handlers/time-entries/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { refusesStaleWrite } from "@/api/tests/helpers/stale-write";
import { withTimeEntryWorkflow } from "@/api/tests/helpers/time-entry-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteTimeEntry,
  "a fellow matter member cannot delete another timekeeper's draft and its owner deletes only that entry",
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
        setStatus,
        versionOf,
      }) => {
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

        const removeSeen = async (expectedUpdatedAt: string | null) =>
          await deleteTimeEntry.handler(
            createTestHandlerContext<
              Parameters<typeof deleteTimeEntry.handler>[0]
            >({
              ...context("DELETE", "owner"),
              body: {
                id: neighborId,
                expectedUpdatedAt,
                expectedStatus: BILLING_STATUS.DRAFT,
              },
            }),
          );
        await refusesStaleWrite({
          read,
          write: async () => await removeSeen("2026-01-01T00:00:00.000Z"),
        });
        // An entry handed in or approved meanwhile is never written off by
        // someone who meant to delete a draft.
        for (const status of [
          BILLING_STATUS.SUBMITTED,
          BILLING_STATUS.APPROVED,
        ]) {
          await setStatus(neighborId, status);
          await refusesStaleWrite({
            read,
            write: async () => await removeSeen(await versionOf(neighborId)),
          });
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
